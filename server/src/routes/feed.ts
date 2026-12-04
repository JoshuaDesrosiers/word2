import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer } from '../ctx.js';
import { withTx } from '../db/tx.js';
import { E } from '../plugins/errors.js';
import { parse, uuid } from '../lib/http.js';
import { makeFeed } from '../services/feed.js';
import { applySignals } from '../services/signals.js';

export default function feedRoutes(app: FastifyInstance, c: Ctx): void {
  const feed = makeFeed(c);

  app.get('/v1/feed', { preHandler: [c.guards.optional] }, async (req) => {
    const q = parse(z.object({
      mode: z.enum(['grain', 'jolt']).default('grain'),
      n: z.coerce.number().int().min(1).max(20).default(6),
      session: uuid.optional(),
      seen: z.string().max(4000).optional(),
    }), req.query);
    const seen = (q.seen ?? '').split(',').map((x) => x.trim()).filter((x) => /^[A-Za-z0-9_-]{4,16}$/.test(x)).slice(0, 200);
    return feed.page(req.viewer, { mode: q.mode, n: q.n, session: q.session, seen });
  });

  app.post('/v1/signals', { preHandler: [c.guards.required] }, async (req) => {
    const v = needViewer(req);
    const items = parse(z.array(z.object({
      slug: z.string().regex(/^[A-Za-z0-9_-]{4,16}$/),
      kind: z.enum(['finish', 'turn', 'linger', 'skip', 'stitch_follow', 'jolt']),
      amount: z.number().min(-2).max(2).optional(),
    })).min(1).max(20), req.body);
    const r = await c.db.query<{ id: string; slug: string; tags: string[] }>(
      'SELECT p.id, p.slug, p.tags::text[] AS tags FROM posts p WHERE p.slug = ANY($2::text[]) AND can_see_post($1::uuid, p)',
      [v.id, [...new Set(items.map((i) => i.slug))]]);
    const by = new Map(r.rows.map((x) => [x.slug, x]));
    const known = items.filter((i) => by.has(i.slug));
    if (!known.length && items.length) throw E.notFound('Those pieces are not here.');
    await withTx(c.db, (q) => applySignals(q, v.id, known.map((i) => ({ postId: by.get(i.slug)!.id, tags: by.get(i.slug)!.tags, kind: i.kind, amount: i.amount }))));
    return { applied: known.length };
  });
}
