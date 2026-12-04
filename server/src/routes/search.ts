import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { viewerId } from '../ctx.js';
import { authorVisible, selectPosts, userLiteJson } from '../db/queries/posts.js';
import { selectUsers } from '../db/queries/users.js';
import { toPost, toUser } from '../dto.js';
import { normTag } from '../domain/text.js';
import { E } from '../plugins/errors.js';
import { encodeCursor, escapeLike, offsetCursor, pageQuery, parse } from '../lib/http.js';

export default function searchRoutes(app: FastifyInstance, c: Ctx): void {
  const { optional } = c.guards;

  app.get('/v1/search', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const { q } = parse(z.object({ q: z.string().trim().min(1).max(60) }), req.query);
    const like = escapeLike(q.toLowerCase());
    const tag = normTag(q);
    const [users, tags, posts, works] = await Promise.all([
      selectUsers(c.db, vid, {
        where: `(u.handle::text ILIKE $2 || '%' OR u.name ILIKE '%' || $2 || '%' OR similarity(u.name, $3) > 0.3)`,
        params: [like, q], order: 'u.follower_count DESC, u.id', limit: 8,
      }),
      c.db.query<{ tag: string; count: number }>(
        `SELECT tag::text AS tag, posts AS count FROM tag_stats WHERE tag::text ILIKE $1 || '%' ORDER BY posts DESC, tag LIMIT 8`, [escapeLike(tag || q.toLowerCase())]),
      selectPosts(c.db, vid, {
        where: `p.status = 'published' AND (p.title ILIKE '%' || $2 || '%' OR ($3 <> '' AND p.tags @> ARRAY[$3]::citext[]))`,
        params: [like, tag], order: 'p.like_count DESC, p.id', limit: 10,
      }),
      c.db.query(
        `SELECT w.slug, w.title, w.kind::text AS kind, ${userLiteJson('u')} AS author,
                (SELECT count(*)::int FROM work_items wi WHERE wi.work_id = w.id) AS count
           FROM works w JOIN users u ON u.id = w.author_id
          WHERE w.title ILIKE '%' || $2 || '%' AND ${authorVisible('u')} ORDER BY w.created_at DESC LIMIT 6`, [vid, like]),
    ]);
    return { users: users.map((u) => toUser(u, vid)), tags: tags.rows, posts: posts.map(toPost), works: works.rows };
  });

  app.get('/v1/explore', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const [tags, series, writers, posts] = await Promise.all([
      c.db.query(`SELECT tag::text AS tag, posts AS count FROM tag_stats ORDER BY posts DESC, tag LIMIT 14`),
      c.db.query(
        `SELECT w.slug, w.title, w.kind::text AS kind, ${userLiteJson('u')} AS author,
                (SELECT count(*)::int FROM work_items wi WHERE wi.work_id = w.id) AS count
           FROM works w JOIN users u ON u.id = w.author_id
          WHERE w.kind = 'series' AND ${authorVisible('u')} AND EXISTS (SELECT 1 FROM work_items wi WHERE wi.work_id = w.id)
          ORDER BY w.created_at DESC LIMIT 8`, [vid]),
      selectUsers(c.db, vid, { where: `u.id IS DISTINCT FROM $1::uuid AND NOT u.is_private AND u.post_count > 0`, order: 'u.follower_count DESC, u.id', limit: 8 }),
      selectPosts(c.db, vid, { where: `p.status = 'published' AND p.parent_id IS NULL AND p.created_at > now() - interval '14 days'`, order: 'p.like_count DESC, p.id', limit: 12 }),
    ]);
    return { tags: tags.rows, series: series.rows, writers: writers.map((u) => toUser(u, vid)), posts: posts.map(toPost) };
  });

  app.get('/v1/tags/:tag', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const tag = normTag(parse(z.object({ tag: z.string().min(1).max(60) }), req.params).tag);
    if (!tag) throw E.invalid('That is not a tag.');
    const { cursor, limit } = parse(pageQuery, req.query);
    const off = offsetCursor(cursor);
    const [rows, count, writers] = await Promise.all([
      selectPosts(c.db, vid, { where: `p.status = 'published' AND p.tags @> ARRAY[$2]::citext[]`, params: [tag], order: 'p.like_count DESC, p.created_at DESC, p.id', limit: limit + 1, offset: off }),
      c.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM posts p WHERE p.status = 'published' AND p.tags @> ARRAY[$2]::citext[] AND can_see_post($1::uuid, p)`, [vid, tag]),
      selectUsers(c.db, vid, {
        where: `EXISTS (SELECT 1 FROM posts p WHERE p.author_id = u.id AND p.status = 'published' AND p.tags @> ARRAY[$2]::citext[] AND can_see_post($1::uuid, p))`,
        params: [tag], order: 'u.follower_count DESC, u.id', limit: 8,
      }),
    ]);
    return {
      tag, count: count.rows[0].n, posts: rows.slice(0, limit).map(toPost), writers: writers.map((u) => toUser(u, vid)),
      nextCursor: rows.length > limit ? encodeCursor(off + limit) : null,
    };
  });
}
