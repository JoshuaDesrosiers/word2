import type { Queryable } from '../types.js';
import { type PostRow } from '../../dto.js';
import { E } from '../../plugins/errors.js';

export const userLiteJson = (a: string): string =>
  `jsonb_build_object('id', ${a}.id, 'handle', ${a}.handle::text, 'name', ${a}.name, 'avatar', ${a}.avatar_url, 'patron', COALESCE(${a}.patron_until > now(), false), 'private', ${a}.is_private)`;

/** Author is readable by $viewer: not deleted/banned, not blocking the viewer, and public / own / actively followed. */
export const authorVisible = (u: string, viewer = '$1'): string =>
  `(${u}.deleted_at IS NULL AND ${u}.status NOT IN ('banned','deleted')
    AND NOT EXISTS (SELECT 1 FROM blocks bk WHERE bk.blocker_id = ${u}.id AND bk.blocked_id = ${viewer}::uuid)
    AND (NOT ${u}.is_private OR ${u}.id = ${viewer}::uuid
         OR EXISTS (SELECT 1 FROM follows fv WHERE fv.follower_id = ${viewer}::uuid AND fv.followee_id = ${u}.id AND fv.status = 'active')))`;

export interface PostQuery {
  /** SQL condition on p / a (author) / pp / rp / wi / w / extra joins. Built from constants; values go in params ($2...). */
  where: string;
  params?: unknown[];
  order?: string;
  limit?: number;
  offset?: number;
  join?: string;
  /** include the viewer's own hidden or removed posts (author views) */
  anyStatus?: boolean;
}

/**
 * The one way to read posts. $1 is always the viewer (uuid or null) and can_see_post($1, p) is always applied,
 * so privacy, blocks and moderation hold on every read path. Never put user input in `where`; use params.
 */
export async function selectPosts(q: Queryable, viewerId: string | null, o: PostQuery): Promise<PostRow[]> {
  const params = [viewerId, ...(o.params ?? [])];
  const sql = `
    SELECT p.id, p.slug, p.title, p.pages, p.tags::text[] AS tags, p.color, p.image_url AS image, p.caption, p.music,
           p.stitch_open, pp.slug AS parent, rp.slug AS root, p.depth, p.daily_kind::text AS daily_kind, p.daily_day,
           g.line_count AS game_lines, p.replay,
           EXISTS (SELECT 1 FROM post_hands h WHERE h.post_id = p.id) AS has_hand,
           p.like_count AS likes, p.stitch_count AS stitches, p.created_at, p.created_at::text AS created_key,
           p.status::text AS status, p.author_id, boost_weight(p.id)::float AS boost,
           ${userLiteJson('a')} AS author,
           COALESCE((SELECT jsonb_agg(${userLiteJson('c')} ORDER BY ca.position) FROM post_coauthors ca JOIN users c ON c.id = ca.user_id
                      WHERE ca.post_id = p.id AND ca.user_id <> p.author_id), '[]'::jsonb) AS coauthors,
           EXISTS (SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = $1::uuid) AS liked,
           EXISTS (SELECT 1 FROM collection_items ci JOIN collections cc ON cc.id = ci.collection_id WHERE ci.post_id = p.id AND cc.user_id = $1::uuid) AS saved,
           w.slug AS work_slug, w.title AS work_title, w.kind::text AS work_kind, wi.position AS work_index
      FROM posts p
      JOIN users a ON a.id = p.author_id
      LEFT JOIN posts pp ON pp.id = p.parent_id
      LEFT JOIN posts rp ON rp.id = p.root_id
      LEFT JOIN games g ON g.id = p.game_id
      LEFT JOIN work_items wi ON wi.post_id = p.id
      LEFT JOIN works w ON w.id = wi.work_id
      ${o.join ?? ''}
     WHERE ${o.where} AND can_see_post($1::uuid, p)
     ORDER BY ${o.order ?? 'p.created_at DESC, p.id DESC'}
     LIMIT ${Math.max(1, Math.min(o.limit ?? 20, 600))} OFFSET ${Math.max(0, o.offset ?? 0)}`;
  const r = await q.query<PostRow>(sql, params);
  return r.rows;
}

export async function loadPostBySlug(q: Queryable, viewerId: string | null, slug: string): Promise<PostRow | null> {
  return (await selectPosts(q, viewerId, { where: 'p.slug = $2', params: [slug], limit: 1 }))[0] ?? null;
}

/** Like loadPostBySlug but explains a miss: 403 private (public piece of a private account), otherwise 404. */
export async function getPostOr404(q: Queryable, viewerId: string | null, slug: string): Promise<PostRow> {
  const p = await loadPostBySlug(q, viewerId, slug);
  if (p) return p;
  const r = await q.query<{ priv: boolean }>(
    `SELECT (p.deleted_at IS NULL AND p.status = 'published' AND u.is_private AND u.status NOT IN ('banned','deleted')
             AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = p.author_id AND b.blocked_id = $2::uuid)) AS priv
       FROM posts p JOIN users u ON u.id = p.author_id WHERE p.slug = $1`,
    [slug, viewerId],
  );
  if (r.rows[0]?.priv) throw E.private('This piece is private. Follow the writer to read it.');
  throw E.notFound('That piece is not here.');
}

/** Internal ids of posts the viewer may see, for joining other tables. */
export async function visiblePostIds(q: Queryable, viewerId: string | null, slugs: string[]): Promise<Map<string, string>> {
  if (!slugs.length) return new Map();
  const r = await q.query<{ id: string; slug: string }>(
    'SELECT p.id, p.slug FROM posts p WHERE p.slug = ANY($2::text[]) AND can_see_post($1::uuid, p)',
    [viewerId, slugs],
  );
  return new Map(r.rows.map((x) => [x.slug, x.id]));
}
