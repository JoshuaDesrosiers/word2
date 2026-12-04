import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { Ctx, Deps } from './ctx.js';
import { makeAuth } from './plugins/auth.js';
import { registerErrors, type Metrics } from './plugins/errors.js';
import { maintenanceHook } from './plugins/maintenance.js';
import { makeRateLimiter } from './plugins/ratelimit.js';
import { makeFlags } from './services/flags.js';
import { verifyCronToken } from './services/cron-auth.js';
import healthRoutes from './routes/health.js';
import meRoutes from './routes/me.js';
import userRoutes from './routes/users.js';
import postRoutes from './routes/posts.js';
import feedRoutes from './routes/feed.js';
import searchRoutes from './routes/search.js';
import dailyRoutes from './routes/dailies.js';
import gameRoutes from './routes/games.js';
import libraryRoutes from './routes/library.js';
import paymentRoutes from './routes/payments.js';
import stripeWebhook from './routes/stripe-webhook.js';
import adRoutes from './routes/ads.js';
import adminRoutes from './routes/admin/index.js';
import shareRoutes from './routes/share.js';
import cronRoutes from './routes/internal/cron.js';
import pushRoutes from './routes/push.js';

const ORIGINS = ['https://word2-social.web.app', 'https://word2-social.firebaseapp.com', 'https://localhost', 'capacitor://localhost'];

/** Assemble the API. All IO comes in through `deps`, so tests can pass fakes. */
export async function buildApp(deps: Deps, opts: { logger?: boolean; onRoute?: (r: { method: string | string[]; url: string; preHandler?: unknown }) => void } = {}): Promise<FastifyInstance> {
  const { config } = deps;
  const now = deps.now ?? (() => new Date());
  const metrics: Metrics = { errors: [] };
  const flags = makeFlags(deps.db, now);
  const auth = makeAuth({ db: deps.db, firebase: deps.firebase, now });
  const c: Ctx = {
    db: deps.db, config, firebase: deps.firebase, realtime: deps.realtime, stripe: deps.stripe,
    now, rand: deps.rand ?? Math.random,
    cronVerifier: deps.cronVerifier ?? ((t) => verifyCronToken(config, t)),
    fetchText: deps.fetchText ?? (async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(`fetch ${u}: ${r.status}`); return r.text(); }),
    messaging: deps.messaging, metrics, guards: auth.guards, flags,
  };

  const logging = opts.logger ?? config.NODE_ENV !== 'test';
  const app = Fastify({
    trustProxy: true,
    bodyLimit: 4 * 1024 * 1024,
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: (req) => (req.headers['x-request-id'] as string | undefined)?.slice(0, 64) || randomUUID(),
    logger: logging
      ? { level: config.LOG_LEVEL, messageKey: 'message', formatters: { level: (label: string) => ({ severity: label.toUpperCase() }) } }
      : false,
  });

  if (opts.onRoute) {
    const cb = opts.onRoute;
    app.addHook('onRoute', (r) => cb({ method: r.method, url: r.url, preHandler: r.preHandler }));
  }
  const dev = config.NODE_ENV !== 'production';
  await app.register(cors, {
    origin: (origin, cb) => cb(null, !origin || ORIGINS.includes(origin) || (dev && /^http:\/\/localhost:\d+$/.test(origin))),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
    maxAge: 600,
  });

  const limiter = makeRateLimiter(() => now().getTime());
  app.decorateRequest('viewer', null);
  app.decorateRequest('fbToken', null);
  app.decorateRequest('authError', null);
  app.addHook('onRequest', auth.hook);
  app.addHook('onRequest', maintenanceHook(c));
  app.addHook('onRequest', limiter.hook);
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? 'unmatched';
    if (route === '/healthz' || route === '/readyz') return;
    req.log.info({ userId: req.viewer?.id ?? null, route, method: req.method, status: reply.statusCode, latencyMs: Math.round(reply.elapsedTime) }, 'request');
  });
  registerErrors(app, metrics);

  const routes = [healthRoutes, meRoutes, userRoutes, postRoutes, feedRoutes, searchRoutes, dailyRoutes, gameRoutes, libraryRoutes,
    paymentRoutes, adRoutes, shareRoutes, cronRoutes, pushRoutes];
  for (const r of routes) await r(app, c);
  await app.register(async (s) => stripeWebhook(s, c));
  await app.register(async (s) => adminRoutes(s, c), { prefix: '/v1/admin' });
  return app;
}

