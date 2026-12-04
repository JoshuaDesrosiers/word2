import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../ctx.js';

export default function healthRoutes(app: FastifyInstance, c: Ctx): void {
  // Cloud Run's front end reserves paths ending in 'z' (/healthz, /readyz), so the /v1 aliases are the ones to monitor.
  const live = async () => ({ ok: true, version: c.config.APP_VERSION });
  app.get('/healthz', live);
  app.get('/v1/health', live);

  const ready = async (_req: unknown, reply: import('fastify').FastifyReply) => {
    try {
      await Promise.race([c.db.query('SELECT 1'), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1000))]);
      return { ok: true };
    } catch {
      return reply.code(503).send({ error: 'unavailable', message: 'The database is not answering.' });
    }
  };
  app.get('/readyz', ready);
  app.get('/v1/ready', ready);

  app.get('/v1/status', async () => {
    const f = await c.flags.get();
    return { maintenance: f.maintenance, features: f.features, now: c.now().toISOString(), version: c.config.APP_VERSION };
  });
}


