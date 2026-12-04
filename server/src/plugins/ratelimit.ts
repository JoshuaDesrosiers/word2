import type { FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

interface Rule { limit: number; windowMs: number }
const H = 3_600_000, M = 60_000;
const RULES: Record<string, Rule> = {
  posts: { limit: 12, windowMs: H },
  likes: { limit: 400, windowMs: H },
  follows: { limit: 120, windowMs: H },
  sends: { limit: 60, windowMs: H },
  lines: { limit: 90, windowMs: H },
  reports: { limit: 20, windowMs: 24 * H },
  checkout: { limit: 20, windowMs: H },
  admin: { limit: 120, windowMs: M },
  general: { limit: 600, windowMs: M },
};

export function groupOf(method: string, route: string): string | null {
  if (['/healthz', '/readyz', '/v1/status', '/stripe/webhook'].includes(route) || route.startsWith('/v1/internal')) return null;
  if (route.startsWith('/v1/admin')) return 'admin';
  if (method === 'POST' && route === '/v1/posts') return 'posts';
  if (route === '/v1/posts/:slug/like') return 'likes';
  if (route === '/v1/users/:id/follow') return 'follows';
  if (method === 'POST' && route === '/v1/posts/:slug/send') return 'sends';
  if (method === 'POST' && route === '/v1/games/:id/lines') return 'lines';
  if (method === 'POST' && route === '/v1/posts/:slug/report') return 'reports';
  if (method === 'POST' && (route.endsWith('/checkout') || route === '/v1/billing/portal')) return 'checkout';
  return 'general';
}

/** In-memory token buckets per instance. At larger scale swap for a shared store (see RUNBOOK). */
export function makeRateLimiter(nowMs: () => number = Date.now) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  function take(group: string, who: string): number {
    const r = RULES[group];
    const t = nowMs();
    const key = `${group}:${who}`;
    const b = buckets.get(key) ?? { tokens: r.limit, at: t };
    b.tokens = Math.min(r.limit, b.tokens + ((t - b.at) / r.windowMs) * r.limit);
    b.at = t;
    let wait = 0;
    if (b.tokens >= 1) b.tokens -= 1;
    else wait = Math.ceil(((1 - b.tokens) / r.limit) * (r.windowMs / 1000));
    buckets.set(key, b);
    if (buckets.size > 50_000) for (const k of [...buckets.keys()].slice(0, 10_000)) buckets.delete(k);
    return wait;
  }
  const hook = async (req: FastifyRequest): Promise<void> => {
    const route = req.routeOptions?.url;
    if (!route) return; // unknown route: let the 404 handler answer
    const g = groupOf(req.method, route);
    if (!g || req.method === 'OPTIONS') return;
    const wait = take(g, req.viewer?.id ?? req.ip);
    if (wait > 0) throw new AppError('rate_limited', 429, 'Slow down a little. Try again shortly.', { retryAfter: wait });
  };
  return { hook, take };
}

