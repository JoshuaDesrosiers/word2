import type { NotifyCounts } from '../ctx.js';
import type { Queryable } from '../db/types.js';

export interface NewNotification {
  userId: string;
  kind: 'follow' | 'follow_request' | 'follow_approved' | 'like' | 'send' | 'stitch' | 'game_invite' | 'game_turn' | 'game_finished' | 'moderation' | 'ad_review' | 'system';
  actorId?: string | null;
  postId?: string | null;
  gameId?: string | null;
  /** never piece text or game lines */
  data?: Record<string, unknown>;
}

/** Insert a notification. Skips notifying yourself. Returns false when skipped. */
export async function addNotification(q: Queryable, n: NewNotification): Promise<boolean> {
  if (n.actorId && n.actorId === n.userId) return false;
  await q.query(
    `INSERT INTO notifications (user_id, kind, actor_id, post_id, game_id, data) VALUES ($1, $2::notify_kind, $3, $4, $5, $6::jsonb)`,
    [n.userId, n.kind, n.actorId ?? null, n.postId ?? null, n.gameId ?? null, JSON.stringify(n.data ?? {})],
  );
  return true;
}

export async function countsFor(q: Queryable, userId: string): Promise<NotifyCounts> {
  const r = await q.query<NotifyCounts>(
    `SELECT
       (SELECT count(*)::int FROM sends s JOIN posts p ON p.id = s.post_id WHERE s.to_id = $1 AND s.read_at IS NULL AND p.deleted_at IS NULL) AS inbox,
       (SELECT count(*)::int FROM games g WHERE g.turn_user_id = $1 AND g.status = 'active') AS games,
       (SELECT count(*)::int FROM follows f WHERE f.followee_id = $1 AND f.status = 'pending') AS requests,
       (SELECT count(*)::int FROM notifications n WHERE n.user_id = $1 AND n.read_at IS NULL) AS notifications`,
    [userId],
  );
  return r.rows[0];
}


