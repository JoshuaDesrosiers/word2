import type { Queryable } from '../db/types.js';
import { SIGNAL_AMOUNT, learn } from '../domain/rank.js';

export interface SignalInput {
  postId: string | null;
  tags: string[];
  kind: 'like' | 'unlike' | 'finish' | 'turn' | 'linger' | 'skip' | 'stitch_follow' | 'jolt';
  amount?: number;
}

/** Log signals and move the reader's tag weights with the prototype learn() rule. Call inside a transaction when you have one. */
export async function applySignals(q: Queryable, userId: string, items: SignalInput[]): Promise<Record<string, number>> {
  if (!items.length) return {};
  const tags = [...new Set(items.flatMap((i) => i.tags))];
  const cur = await q.query<{ tag: string; weight: number }>(
    'SELECT tag::text AS tag, weight FROM user_tag_weights WHERE user_id = $1 AND tag = ANY($2::citext[])', [userId, tags]);
  let w: Record<string, number> = Object.fromEntries(cur.rows.map((r) => [r.tag, r.weight]));
  const before = { ...w };
  for (const i of items) {
    const amount = i.amount ?? SIGNAL_AMOUNT[i.kind] ?? 0;
    if (amount !== 0 && i.tags.length) w = learn(w, i.tags, amount);
    await q.query('INSERT INTO signals (user_id, post_id, kind, amount, tags) VALUES ($1, $2, $3::signal_kind, $4, $5::text[])', [userId, i.postId, i.kind, amount, i.tags]);
  }
  const changed = Object.keys(w).filter((t) => w[t] !== before[t]);
  if (changed.length) {
    await q.query(
      `INSERT INTO user_tag_weights (user_id, tag, weight) SELECT $1, t, x FROM unnest($2::citext[], $3::real[]) AS u(t, x)
       ON CONFLICT (user_id, tag) DO UPDATE SET weight = EXCLUDED.weight, updated_at = now()`,
      [userId, changed, changed.map((t) => w[t])],
    );
  }
  const finished = items.filter((i) => i.kind === 'finish').length;
  if (finished) await q.query('UPDATE user_settings SET finished = finished + $2 WHERE user_id = $1', [userId, finished]);
  return w;
}
