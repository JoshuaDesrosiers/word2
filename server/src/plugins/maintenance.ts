import type { FastifyRequest } from 'fastify';
import type { Ctx } from '../ctx.js';
import { E } from './errors.js';

const OPEN = ['/healthz', '/readyz', '/v1/status', '/stripe/webhook'];
const isOpen = (path: string) => OPEN.includes(path) || path.startsWith('/v1/admin') || path.startsWith('/v1/internal');

/** onRequest gate. read_only blocks writes for non-admins; full blocks everything except health, status, admin, cron and Stripe. */
export function maintenanceHook(c: Pick<Ctx, 'flags'>) {
  return async (req: FastifyRequest): Promise<void> => {
    const path = req.url.split('?')[0];
    if (isOpen(path)) return;
    const { maintenance: m } = await c.flags.get();
    if (m.mode === 'off') return;
    const msg = m.message || 'word² is resting for a moment. Reading will be back shortly.';
    if (m.mode === 'full') throw E.maintenance(msg, m.until);
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    // signing in only touches last_seen for existing readers, so it stays open in read-only mode
    if (write && req.viewer?.role !== 'admin' && !(req.method === 'POST' && path === '/v1/me/session')) throw E.maintenance(msg, m.until);
  };
}
