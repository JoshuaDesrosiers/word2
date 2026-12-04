import type { Queryable } from '../db/types.js';
import { toUser, type User } from '../dto.js';
import { selectUsers } from '../db/queries/users.js';
import { countsFor } from './notify.js';
import { E } from '../plugins/errors.js';
import { HANDLE_COOLDOWN_DAYS } from '../domain/handles.js';
import type { NotifyCounts } from '../ctx.js';

export interface MeResponse {
  me: User & { role: string; status: string; patronUntil: string | null; isPatron: boolean; handleChosen: boolean; handleChangeAt: string | null };
  settings: { prefs: Record<string, unknown>; coached: boolean; colorSeed: string; finished: number };
  followingIds: string[];
  pendingIds: string[];
  unread: NotifyCounts;
}

/** The payload the client boots with: profile, settings, who you follow, unread counters. */
export async function meResponse(q: Queryable, userId: string): Promise<MeResponse> {
  const rows = await selectUsers(q, userId, { where: 'u.id = $2', params: [userId], limit: 1 });
  if (!rows[0]) throw E.notFound('Account not found.');
  const [extra, settings, follows, unread] = await Promise.all([
    q.query<{ role: string; status: string; patron_until: Date | null; handle_chosen: boolean; next_change: Date | null }>(
      `SELECT role::text, status::text, patron_until, handle_chosen,
              CASE WHEN handle_changed_at IS NOT NULL AND role <> 'admin' AND handle_changed_at + make_interval(days => ${HANDLE_COOLDOWN_DAYS}) > now()
                   THEN handle_changed_at + make_interval(days => ${HANDLE_COOLDOWN_DAYS}) END AS next_change
         FROM users WHERE id = $1`, [userId]),
    q.query<{ prefs: Record<string, unknown>; coached: boolean; color_seed: string; finished: number }>(
      'SELECT prefs, coached, color_seed, finished FROM user_settings WHERE user_id = $1', [userId]),
    q.query<{ followee_id: string; status: string }>('SELECT followee_id, status::text FROM follows WHERE follower_id = $1', [userId]),
    countsFor(q, userId),
  ]);
  const x = extra.rows[0];
  const s = settings.rows[0] ?? { prefs: {}, coached: false, color_seed: '', finished: 0 };
  return {
    me: {
      ...toUser(rows[0], userId),
      role: x.role,
      status: x.status,
      patronUntil: x.patron_until ? new Date(x.patron_until).toISOString() : null,
      isPatron: !!x.patron_until && new Date(x.patron_until).getTime() > Date.now(),
      handleChosen: x.handle_chosen,
      handleChangeAt: x.next_change ? new Date(x.next_change).toISOString() : null,
    },
    settings: { prefs: s.prefs, coached: s.coached, colorSeed: s.color_seed, finished: s.finished },
    followingIds: follows.rows.filter((f) => f.status === 'active').map((f) => f.followee_id),
    pendingIds: follows.rows.filter((f) => f.status === 'pending').map((f) => f.followee_id),
    unread,
  };
}
