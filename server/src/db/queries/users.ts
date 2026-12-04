import type { Queryable } from '../types.js';
import { toUser, type User, type UserRow } from '../../dto.js';
import { E } from '../../plugins/errors.js';
import { UUID_RE } from '../../lib/http.js';

export interface UserQuery {
  where: string;
  params?: unknown[];
  order?: string;
  limit?: number;
  offset?: number;
  join?: string;
}

/** Users as the viewer sees them ($1 = viewer). Hides deleted, banned and users who blocked the viewer. */
export async function selectUsers(q: Queryable, viewerId: string | null, o: UserQuery): Promise<(UserRow & { id: string; created_key: string })[]> {
  const r = await q.query(
    `SELECT u.id, u.handle::text AS handle, u.name, u.avatar_url AS avatar, COALESCE(u.patron_until > now(), false) AS patron,
            u.is_private AS private, u.bio, u.follower_count AS followers, u.following_count AS following, u.post_count AS posts,
            u.created_at::text AS created_key,
            EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = u.id AND f.followee_id = $1::uuid AND f.status = 'active') AS follows_you,
            COALESCE((SELECT f.status::text FROM follows f WHERE f.follower_id = $1::uuid AND f.followee_id = u.id), 'none') AS you_follow
       FROM users u ${o.join ?? ''}
      WHERE ${o.where} AND u.deleted_at IS NULL AND u.status NOT IN ('banned','deleted')
        AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = u.id AND b.blocked_id = $1::uuid)
      ORDER BY ${o.order ?? 'u.created_at DESC, u.id DESC'}
      LIMIT ${Math.max(1, Math.min(o.limit ?? 20, 100))} OFFSET ${Math.max(0, o.offset ?? 0)}`,
    [viewerId, ...(o.params ?? [])],
  );
  return r.rows;
}

/** A user by uuid or handle, as the viewer sees them. 404 when hidden. */
export async function getUser(q: Queryable, viewerId: string | null, ref: string): Promise<User> {
  const byId = UUID_RE.test(ref);
  const rows = await selectUsers(q, viewerId, { where: byId ? 'u.id = $2::uuid' : 'u.handle = $2::citext', params: [ref], limit: 1 });
  if (!rows[0]) throw E.notFound('No one by that name here.');
  return toUser(rows[0], viewerId);
}
