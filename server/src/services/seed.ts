// Demo (seed) content: count it, and purge it in one transaction.
// The purge walks every foreign key that points at users or posts, so tables added later are covered without edits here.
import type { Queryable } from '../db/types.js';

export interface SeedCounts { users: number; posts: number; works: number; adCampaigns: number; dailies: number; likesOnRealPosts: number; realStitchesOnSeed: number }

export async function seedCounts(q: Queryable): Promise<SeedCounts> {
  const r = await q.query<SeedCounts>(`
    SELECT (SELECT count(*)::int FROM users WHERE is_seed) AS users,
           (SELECT count(*)::int FROM posts WHERE is_seed) AS posts,
           (SELECT count(*)::int FROM works w JOIN users u ON u.id = w.author_id WHERE u.is_seed) AS works,
           (SELECT count(*)::int FROM ad_campaigns a JOIN advertisers v ON v.id = a.advertiser_id JOIN users u ON u.id = v.owner_id WHERE u.is_seed) AS "adCampaigns",
           (SELECT count(*)::int FROM daily_bank WHERE is_seed) AS dailies,
           (SELECT count(*)::int FROM likes l JOIN users u ON u.id = l.user_id JOIN posts p ON p.id = l.post_id WHERE u.is_seed AND NOT p.is_seed) AS "likesOnRealPosts",
           (SELECT count(*)::int FROM posts p JOIN posts pp ON pp.id = p.parent_id WHERE pp.is_seed AND NOT p.is_seed) AS "realStitchesOnSeed"`);
  return r.rows[0];
}

interface Fk { tbl: string; col: string; nullable: boolean; cascade: boolean }

async function fksTo(q: Queryable, table: 'users' | 'posts'): Promise<Fk[]> {
  const r = await q.query<Fk>(
    `SELECT c.conrelid::regclass::text AS tbl, a.attname AS col, NOT a.attnotnull AS nullable, c.confdeltype IN ('c', 'n', 'd') AS cascade
       FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.conparentid = 0 AND c.confrelid = $1::regclass AND array_length(c.conkey, 1) = 1`, [table]);
  return r.rows;
}
const ident = (s: string) => s.split('.').map((p) => '"' + p.replace(/^"|"$/g, '').replace(/"/g, '""') + '"').join('.');

/**
 * Delete all seed users and their posts, works, ads, likes, follows and games. Real users' pieces that continued a seed piece
 * are detached (they become top-level). Optionally also removes seed dailies not yet used by a real piece.
 * Returns what changed per table. Run inside a transaction.
 */
export async function purgeSeed(q: Queryable, o: { includeDailies?: boolean } = {}): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const note = (k: string, n: number | null) => { if (n) out[k] = (out[k] ?? 0) + n; };
  await q.query(`CREATE TEMP TABLE _seed_users ON COMMIT DROP AS SELECT id FROM users WHERE is_seed`);
  await q.query(`CREATE TEMP TABLE _seed_posts ON COMMIT DROP AS SELECT id FROM posts WHERE is_seed OR author_id IN (SELECT id FROM _seed_users)`);

  // real threads under a seed piece: the first real piece becomes the new root, the ones below it re-root onto it
  note('posts.rerooted', (await q.query(
    `WITH RECURSIVE up AS (
        SELECT p.id, p.id AS cur, p.parent_id FROM posts p
         WHERE p.root_id IN (SELECT id FROM _seed_posts) AND p.parent_id NOT IN (SELECT id FROM _seed_posts) AND p.id NOT IN (SELECT id FROM _seed_posts)
        UNION ALL
        SELECT up.id, pp.id, pp.parent_id FROM up JOIN posts pp ON pp.id = up.parent_id WHERE up.parent_id NOT IN (SELECT id FROM _seed_posts))
     UPDATE posts p SET root_id = nr.cur, depth = GREATEST(1, p.depth - r.depth)
       FROM up nr JOIN posts r ON r.id = nr.cur
      WHERE nr.id = p.id AND nr.parent_id IN (SELECT id FROM _seed_posts)`)).rowCount);
  // real pieces that continued a seed piece directly become top-level
  note('posts.detached', (await q.query(
    `UPDATE posts SET parent_id = NULL, root_id = NULL, depth = 0
      WHERE (parent_id IN (SELECT id FROM _seed_posts) OR root_id IN (SELECT id FROM _seed_posts)) AND id NOT IN (SELECT id FROM _seed_posts)`)).rowCount);

  for (const [target, set] of [['posts', '_seed_posts'], ['users', '_seed_users']] as const) {
    for (const fk of await fksTo(q, target)) {
      if (fk.cascade) continue;
      // seed-to-seed thread links resolve inside the single DELETE below; real ones were re-rooted above
      if (fk.tbl === 'posts' && (fk.col === 'parent_id' || fk.col === 'root_id')) continue;
      if (target === 'users' && fk.tbl === 'posts' && fk.col === 'author_id') continue; // already deleted with the posts
      const sql = fk.nullable
        ? `UPDATE ${ident(fk.tbl)} SET ${ident(fk.col)} = NULL WHERE ${ident(fk.col)} IN (SELECT id FROM ${set})`
        : `DELETE FROM ${ident(fk.tbl)} WHERE ${ident(fk.col)} IN (SELECT id FROM ${set})`;
      note(`${fk.tbl}.${fk.nullable ? 'unlinked' : 'deleted'}`, (await q.query(sql)).rowCount);
    }
    if (target === 'posts') note('posts.deleted', (await q.query(`DELETE FROM posts WHERE id IN (SELECT id FROM _seed_posts)`)).rowCount);
  }
  note('users.deleted', (await q.query(`DELETE FROM users WHERE id IN (SELECT id FROM _seed_users)`)).rowCount);

  if (o.includeDailies) {
    await q.query(`DELETE FROM daily_schedule WHERE bank_id IN (SELECT id FROM daily_bank WHERE is_seed)`);
    note('daily_bank.deleted', (await q.query(
      `DELETE FROM daily_bank b WHERE b.is_seed AND NOT EXISTS (SELECT 1 FROM daily_schedule s WHERE s.bank_id = b.id)`)).rowCount);
  }

  // counters on what is left
  await q.query(`UPDATE posts p SET like_count = x.n FROM (SELECT p2.id, count(l.post_id)::int AS n FROM posts p2 LEFT JOIN likes l ON l.post_id = p2.id GROUP BY p2.id) x
                  WHERE x.id = p.id AND p.like_count <> x.n`);
  await q.query(`UPDATE posts p SET stitch_count = x.n FROM (SELECT p2.id, count(c.id)::int AS n FROM posts p2 LEFT JOIN posts c ON c.parent_id = p2.id AND c.deleted_at IS NULL GROUP BY p2.id) x
                  WHERE x.id = p.id AND p.stitch_count <> x.n`);
  await q.query(`UPDATE users u SET follower_count = (SELECT count(*)::int FROM follows f WHERE f.followee_id = u.id AND f.status = 'active'),
                                    following_count = (SELECT count(*)::int FROM follows f WHERE f.follower_id = u.id AND f.status = 'active'),
                                    post_count = (SELECT count(*)::int FROM posts p WHERE p.author_id = u.id AND p.status = 'published' AND p.deleted_at IS NULL)`);
  return out;
}
