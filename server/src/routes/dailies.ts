import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { viewerId } from '../ctx.js';
import { DAILY_KINDS, resolveDaily } from '../db/queries/dailies.js';
import { selectPosts } from '../db/queries/posts.js';
import { toPost } from '../dto.js';
import { dailyRule, dayIso, dayNo, type DailyKind } from '../domain/rules.js';
import { E } from '../plugins/errors.js';
import { encodeCursor, offsetCursor, pageQuery, parse } from '../lib/http.js';

const DAY_MS = 86_400_000;

export default function dailyRoutes(app: FastifyInstance, c: Ctx): void {
  const { optional } = c.guards;
  const kinds = z.enum(['prompt', 'word', 'letter', 'number']);

  async function requireOn() {
    if (!(await c.flags.get()).features.dailies) throw E.forbidden('The dailies are resting for now.');
  }

  app.get('/v1/dailies/today', { preHandler: [optional] }, async (req) => {
    await requireOn();
    const vid = viewerId(req);
    const { tz } = parse(z.object({ tz: z.coerce.number().int().min(-840).max(840).default(0) }), req.query);
    const n = dayNo(c.now().getTime(), tz);
    const day = dayIso(n);
    const items = [];
    for (const kind of DAILY_KINDS) {
      const d = await resolveDaily(c.db, day, n, kind);
      if (!d) continue;
      const base = `p.daily_day = $2::date AND p.daily_kind = $3::daily_kind AND p.status = 'published'`;
      const [count, mine, top] = await Promise.all([
        c.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM posts p WHERE ${base} AND can_see_post($1::uuid, p)`, [vid, day, kind]),
        vid ? c.db.query<{ slug: string }>(`SELECT p.slug FROM posts p WHERE p.author_id = $1 AND ${base} AND p.deleted_at IS NULL ORDER BY p.created_at DESC LIMIT 1`, [vid, day, kind]) : { rows: [] as { slug: string }[] },
        selectPosts(c.db, vid, { where: base, params: [day, kind], order: 'p.like_count DESC, p.id', limit: 8 }),
      ]);
      items.push({ kind, value: d.value, meta: d.meta, rule: dailyRule(d), count: count.rows[0].n, mine: mine.rows[0]?.slug ?? null, top: top.map(toPost) });
    }
    return { day, endsAt: new Date((n + 1) * DAY_MS + tz * 60_000).toISOString(), items };
  });

  app.get('/v1/dailies/:day/:kind', { preHandler: [optional] }, async (req) => {
    await requireOn();
    const vid = viewerId(req);
    const { day, kind } = parse(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), kind: kinds }), req.params);
    if (Number.isNaN(Date.parse(day))) throw E.invalid('That is not a date.');
    const { cursor, limit } = parse(pageQuery, req.query);
    const off = offsetCursor(cursor);
    const n = Math.floor(Date.parse(day) / DAY_MS);
    const [item, rows] = await Promise.all([
      resolveDaily(c.db, day, n, kind as DailyKind),
      selectPosts(c.db, vid, {
        where: `p.daily_day = $2::date AND p.daily_kind = $3::daily_kind AND p.status = 'published'`, params: [day, kind],
        order: 'p.like_count DESC, p.id', limit: limit + 1, offset: off,
      }),
    ]);
    return {
      day, kind, item: item ? { kind, value: item.value, meta: item.meta, rule: dailyRule(item) } : null,
      items: rows.slice(0, limit).map(toPost), nextCursor: rows.length > limit ? encodeCursor(off + limit) : null,
    };
  });
}

