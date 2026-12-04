import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer, viewerId } from '../ctx.js';
import { withTx } from '../db/tx.js';
import { selectPosts } from '../db/queries/posts.js';
import { getUser, selectUsers } from '../db/queries/users.js';
import { toPost, toUser } from '../dto.js';
import { E } from '../plugins/errors.js';
import { keyCursor, offsetCursor, pageOf, pageQuery, parse, encodeCursor, userRef, UUID_RE } from '../lib/http.js';
import { keyset } from '../lib/sql.js';
import { addNotification } from '../services/notify.js';
import { pushCounts } from '../services/firestore.js';

const refParam = z.object({ id: userRef });

export default function userRoutes(app: FastifyInstance, c: Ctx): void {
  const { optional, required, restrict } = c.guards;

  const readable = (req: FastifyRequest, ref: string) => getUser(c.db, viewerId(req), ref);

  app.get('/v1/users/by-handle/:handle', { preHandler: [optional] }, async (req) => {
    const { handle } = parse(z.object({ handle: z.string().regex(/^[A-Za-z0-9._]{2,30}$/) }), req.params);
    const live = await c.db.query('SELECT 1 FROM users WHERE handle = $1::citext', [handle]);
    if (!live.rowCount) {
      const moved = await c.db.query<{ handle: string }>(
        `SELECT u.handle::text AS handle FROM handle_history h JOIN users u ON u.id = h.user_id WHERE h.handle = $1::citext AND h.held_until > now()`, [handle]);
      if (moved.rows[0]) return getUser(c.db, viewerId(req), moved.rows[0].handle);
    }
    return getUser(c.db, viewerId(req), handle);
  });

  app.get('/v1/users/:id', { preHandler: [optional] }, async (req) => getUser(c.db, viewerId(req), parse(refParam, req.params).id));

  app.get('/v1/users/:id/posts', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const u = await readable(req, parse(refParam, req.params).id);
    if (u.locked) throw E.private('This account is private. Follow to read their pieces.');
    const { cursor, limit } = parse(pageQuery, req.query);
    const params: unknown[] = [u.id];
    const ks = keyset(keyCursor(cursor), params);
    const rows = await selectPosts(c.db, vid, {
      where: `(p.author_id = $2 OR EXISTS (SELECT 1 FROM post_coauthors pc WHERE pc.post_id = p.id AND pc.user_id = $2)) AND p.status = 'published' AND ${ks}`,
      params, limit: limit + 1,
    });
    const pg = pageOf(rows, limit, (r) => [r.created_key, r.id]);
    return { items: pg.items.map(toPost), nextCursor: pg.nextCursor };
  });

  app.get('/v1/users/:id/works', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const u = await readable(req, parse(refParam, req.params).id);
    if (u.locked) return { items: [] };
    const r = await c.db.query(
      `SELECT w.slug, w.title, w.kind::text AS kind, w.descr, w.created_at,
              (SELECT count(*)::int FROM work_items wi JOIN posts p ON p.id = wi.post_id WHERE wi.work_id = w.id AND p.status = 'published' AND can_see_post($1::uuid, p)) AS count,
              COALESCE((SELECT jsonb_agg(t.title ORDER BY t.position) FROM (
                 SELECT p.title, wi.position FROM work_items wi JOIN posts p ON p.id = wi.post_id
                  WHERE wi.work_id = w.id AND p.status = 'published' AND can_see_post($1::uuid, p) ORDER BY wi.position LIMIT 3) t), '[]'::jsonb) AS titles
         FROM works w WHERE w.author_id = $2 ORDER BY w.created_at DESC LIMIT 100`,
      [vid, u.id],
    );
    return { items: r.rows.map((w) => ({ slug: w.slug, title: w.title, kind: w.kind, descr: w.descr, count: w.count, titles: w.titles, createdAt: new Date(w.created_at).toISOString() })) };
  });

  app.get('/v1/users/:id/highlights', { preHandler: [optional] }, async (req) => {
    const u = await readable(req, parse(refParam, req.params).id);
    if (u.locked) return { items: [] };
    const r = await c.db.query(
      `SELECT h.id, h.title, COALESCE(jsonb_agg(jsonb_build_object('text', s.body, 'tone', s.tone::text) ORDER BY s.created_at) FILTER (WHERE s.id IS NOT NULL), '[]'::jsonb) AS items
         FROM highlights h LEFT JOIN highlight_items hi ON hi.highlight_id = h.id LEFT JOIN stories s ON s.id = hi.story_id
        WHERE h.user_id = $1 GROUP BY h.id ORDER BY h.created_at`,
      [u.id],
    );
    return { items: r.rows };
  });

  for (const dir of ['followers', 'following'] as const) {
    app.get(`/v1/users/:id/${dir}`, { preHandler: [optional] }, async (req) => {
      const u = await readable(req, parse(refParam, req.params).id);
      if (u.locked) throw E.private('This account is private.');
      const { cursor, limit } = parse(pageQuery, req.query);
      const off = offsetCursor(cursor);
      const followers = dir === 'followers';
      const rows = await selectUsers(c.db, viewerId(req), {
        where: `${followers ? 'f.followee_id' : 'f.follower_id'} = $2 AND f.status = 'active'`,
        params: [u.id],
        join: `JOIN follows f ON ${followers ? 'f.follower_id' : 'f.followee_id'} = u.id`,
        order: 'f.created_at DESC, u.id', limit: limit + 1, offset: off,
      });
      const more = rows.length > limit;
      return { items: rows.slice(0, limit).map((r) => toUser(r, viewerId(req))), nextCursor: more ? encodeCursor(off + limit) : null };
    });
  }

  app.put('/v1/users/:id/follow', { preHandler: [restrict('follow')] }, async (req) => {
    const v = needViewer(req);
    const target = await getUser(c.db, v.id, parse(refParam, req.params).id);
    if (target.id === v.id) throw E.invalid('You cannot follow yourself.');
    const blocked = await c.db.query('SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [v.id, target.id]);
    if (blocked.rowCount) throw E.forbidden('Unblock this writer first.');
    const status = await withTx(c.db, async (q) => {
      const r = await q.query<{ status: 'active' | 'pending' }>(
        `INSERT INTO follows (follower_id, followee_id, status, approved_at) VALUES ($1, $2, $3::follow_status, CASE WHEN $3 = 'active' THEN now() END)
         ON CONFLICT (follower_id, followee_id) DO NOTHING RETURNING status`,
        [v.id, target.id, target.private ? 'pending' : 'active'],
      );
      if (r.rows[0]) {
        await addNotification(q, { userId: target.id, kind: r.rows[0].status === 'pending' ? 'follow_request' : 'follow', actorId: v.id });
        return r.rows[0].status;
      }
      const cur = await q.query<{ status: 'active' | 'pending' }>('SELECT status FROM follows WHERE follower_id = $1 AND followee_id = $2', [v.id, target.id]);
      return cur.rows[0].status;
    });
    await pushCounts(c, [target.id]);
    return { status };
  });

  app.delete('/v1/users/:id/follow', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const target = await getUser(c.db, v.id, parse(refParam, req.params).id);
    await c.db.query('DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2', [v.id, target.id]);
    await pushCounts(c, [target.id]);
    return { status: 'none' };
  });

  app.put('/v1/users/:id/block', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const ref = parse(refParam, req.params).id;
    const t = await c.db.query<{ id: string }>(`SELECT id FROM users WHERE ${UUID_RE.test(ref) ? 'id = $1::uuid' : 'handle = $1::citext'} AND deleted_at IS NULL`, [ref]);
    if (!t.rows[0]) throw E.notFound('No one by that name here.');
    if (t.rows[0].id === v.id) throw E.invalid('You cannot block yourself.');
    await withTx(c.db, async (q) => {
      await q.query('INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [v.id, t.rows[0].id]);
      await q.query('DELETE FROM follows WHERE (follower_id = $1 AND followee_id = $2) OR (follower_id = $2 AND followee_id = $1)', [v.id, t.rows[0].id]);
    });
    return { blocked: true };
  });

  app.delete('/v1/users/:id/block', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const ref = parse(refParam, req.params).id;
    await c.db.query(
      `DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = (SELECT id FROM users WHERE ${UUID_RE.test(ref) ? 'id = $2::uuid' : 'handle = $2::citext'})`, [v.id, ref]);
    return { blocked: false };
  });

  /** Writers to follow: popular, not followed, public (a private account would show as locked). */
  app.get('/v1/suggestions', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(20).default(8) }), req.query);
    const rows = await selectUsers(c.db, vid, {
      where: `u.id IS DISTINCT FROM $1::uuid AND NOT u.is_private AND u.post_count > 0
              AND NOT EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1::uuid AND f.followee_id = u.id)
              AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = $1::uuid AND b.blocked_id = u.id)`,
      order: 'u.follower_count DESC, u.id', limit,
    });
    return { items: rows.map((r) => toUser(r, vid)) };
  });
}
