import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer } from '../ctx.js';
import { parse } from '../lib/http.js';

const tokenBody = z.object({ token: z.string().min(20).max(4096) });

export default function pushRoutes(app: FastifyInstance, c: Ctx): void {
  const { required } = c.guards;

  /** Upsert; a token that was on another account moves to this one. */
  app.post('/v1/me/push-tokens', { preHandler: [required] }, async (req) => {
    const b = parse(tokenBody.extend({ platform: z.literal('android').default('android') }), req.body);
    await c.db.query(
      `INSERT INTO push_tokens (token, user_id, platform) VALUES ($1, $2, $3)
       ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, last_seen_at = now()`,
      [b.token, needViewer(req).id, b.platform],
    );
    return { ok: true };
  });

  app.delete('/v1/me/push-tokens', { preHandler: [required] }, async (req) => {
    const b = parse(tokenBody, req.body);
    await c.db.query('DELETE FROM push_tokens WHERE token = $1 AND user_id = $2', [b.token, needViewer(req).id]);
    return { ok: true };
  });
}
