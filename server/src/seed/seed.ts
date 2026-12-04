import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDatabaseConfig, parseConfig } from '../config.js';
import { createPool } from '../db/pool.js';
import { withTx } from '../db/tx.js';
import type { Db, Queryable } from '../db/types.js';
import { paginate } from '../domain/paginate.js';
import { normTag } from '../domain/text.js';
import { dayIso } from '../domain/rules.js';

/* ── shape of db/seed/seed.json (exported from the prototype) ── */
interface SeedUser { key: string; name: string; handle: string; bio: string; avatar: string; patron: boolean; private: boolean; followers: number; following: number; highlights: { title: string; items: { text: string; tone: 'ink' | 'ash' | 'paper' }[] }[] }
interface SeedPost {
  key: string; author: string; title: string; tags: string[]; likes: number; ageH: number; pages: string[]; image?: string | null; caption?: string | null;
  music?: Record<string, unknown> | null; stitchOpen: boolean; parent?: string | null; root?: string | null; replay: boolean; color?: unknown;
  daily?: { kind: string; value: string; backDays: number };
}
interface SeedWork { key: string; author: string; kind: 'series' | 'collection'; title: string; descr: string; posts: string[] }
interface SeedAd { kind: 'text' | 'video'; sponsor: string; title: string; body: string; cta: string; tags: string[]; videoUrl?: string }
export interface SeedData { users: SeedUser[]; posts: SeedPost[]; works: SeedWork[]; dailyBank: { kind: string; value: string; meta: Record<string, unknown>; order: number }[]; ads: SeedAd[]; videoAds: SeedAd[] }

/** the public slug of a prototype post: its key, lowercased and padded to 8 with "_" (so /p/s1______ works as a share link) */
export const seedSlug = (key: string): string => key.toLowerCase().padEnd(8, '_');

/** a plausible "watch it written" recording: the text typed in small bursts */
export function synthHand(body: string): { ops: unknown[]; typed: number; pasted: number } {
  const step = Math.max(6, Math.ceil(body.length / 260));
  const ops: unknown[] = [];
  for (let at = 0; at < body.length; at += step) ops.push([at === 0 ? 400 : 140 + ((at * 7) % 220), at, 0, body.slice(at, at + step)]);
  return { ops, typed: body.length, pasted: 0 };
}

export async function seed(db: Db, data: SeedData, opts: { origin: string; now?: Date; log?: (m: string) => void }): Promise<Record<string, number>> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? new Date();
  const today = Math.floor(now.getTime() / 86_400_000);
  const n = { users: 0, posts: 0, works: 0, ads: 0, bank: 0 };

  await withTx(db, async (q: Queryable) => {
    /* users */
    const uid = new Map<string, string>();
    for (const u of data.users) {
      const r = await q.query<{ id: string; fresh: boolean }>(
        `INSERT INTO users (handle, name, bio, avatar_url, is_private, is_seed, patron_until, follower_count, following_count)
         VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8)
         ON CONFLICT (handle) DO UPDATE SET name = EXCLUDED.name, bio = EXCLUDED.bio, avatar_url = EXCLUDED.avatar_url, is_private = EXCLUDED.is_private,
                patron_until = EXCLUDED.patron_until, follower_count = EXCLUDED.follower_count, following_count = EXCLUDED.following_count
          WHERE users.is_seed
         RETURNING id, (xmax = 0) AS fresh`,
        [u.handle, u.name, u.bio, u.avatar, u.private, u.patron ? new Date(now.getTime() + 3650 * 86_400_000).toISOString() : null, u.followers, u.following]);
      if (!r.rows[0]) throw new Error(`handle "${u.handle}" belongs to a real account; seed refused`);
      uid.set(u.key, r.rows[0].id);
      if (r.rows[0].fresh) n.users++;
      await q.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [r.rows[0].id]);
      for (const h of u.highlights) {
        const ex = await q.query('SELECT 1 FROM highlights WHERE user_id = $1 AND title = $2', [r.rows[0].id, h.title.slice(0, 24)]);
        if (ex.rowCount) continue;
        const hl = await q.query<{ id: string }>('INSERT INTO highlights (user_id, title) VALUES ($1, $2) RETURNING id', [r.rows[0].id, h.title.slice(0, 24)]);
        for (const it of h.items) {
          const s = await q.query<{ id: string }>(`INSERT INTO stories (user_id, body, tone, created_at, expires_at) VALUES ($1, $2, $3::story_tone, now(), now()) RETURNING id`, [r.rows[0].id, it.text, it.tone]);
          await q.query('INSERT INTO highlight_items (highlight_id, story_id) VALUES ($1, $2)', [hl.rows[0].id, s.rows[0].id]);
        }
      }
    }

    /* daily bank */
    const bank = new Map<string, number>();
    for (const b of [...data.dailyBank].sort((a, c) => a.order - c.order)) {
      const r = await q.query<{ id: number; fresh: boolean }>(
        `INSERT INTO daily_bank (kind, value, meta) VALUES ($1::daily_kind, $2, $3::jsonb) ON CONFLICT (kind, value) DO UPDATE SET meta = EXCLUDED.meta RETURNING id, (xmax = 0) AS fresh`,
        [b.kind, b.value, JSON.stringify(b.meta ?? {})]);
      bank.set(`${b.kind}|${b.value}`, r.rows[0].id);
      if (r.rows[0].fresh) n.bank++;
    }

    /* posts, parents first */
    const pid = new Map<string, { id: string; depth: number; root: string }>();
    const pending = [...data.posts];
    for (let pass = 0; pending.length && pass < 12; pass++) {
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i];
        const parent = p.parent ? pid.get(p.parent) : null;
        if (p.parent && !parent) continue; // parent not inserted yet
        pending.splice(i--, 1);
        const slug = seedSlug(p.key);
        const ex = await q.query<{ id: string; depth: number; root_id: string | null }>('SELECT id, depth, root_id FROM posts WHERE slug = $1', [slug]);
        if (ex.rows[0]) { pid.set(p.key, { id: ex.rows[0].id, depth: ex.rows[0].depth, root: ex.rows[0].root_id ?? ex.rows[0].id }); continue; }
        const body = p.pages.join('\n\n---\n\n');
        const daily = p.daily ? { kind: p.daily.kind, day: dayIso(today - p.daily.backDays) } : null;
        const r = await q.query<{ id: string }>(
          `INSERT INTO posts (slug, author_id, title, body, pages, tags, color, image_url, caption, music, stitch_open, parent_id, root_id, depth,
                              daily_kind, daily_day, replay, typed_ratio, like_count, created_at)
           VALUES ($1, $2, $3, $4, $5::text[], $6::citext[], $7::jsonb, $8, $9, $10::jsonb, $11, $12, $13, $14, $15::daily_kind, $16::date, $17, 1, $18,
                   $19::timestamptz - make_interval(secs => $20::float8 * 3600))
           RETURNING id`,
          [slug, uid.get(p.author), p.title.slice(0, 80), body, p.pages, [...new Set(p.tags.map(normTag).filter(Boolean))].slice(0, 10),
           p.color ? JSON.stringify(p.color) : null, p.image ?? null, p.caption ?? null, p.music ? JSON.stringify(p.music) : null, !!p.stitchOpen,
           parent?.id ?? null, parent ? parent.root : null, parent ? parent.depth + 1 : 0, daily?.kind ?? null, daily?.day ?? null, !!p.replay, p.likes,
           now.toISOString(), p.ageH]);
        pid.set(p.key, { id: r.rows[0].id, depth: parent ? parent.depth + 1 : 0, root: parent ? parent.root : r.rows[0].id });
        if (p.replay) {
          const h = synthHand(body);
          await q.query('INSERT INTO post_hands (post_id, ops, typed, pasted) VALUES ($1, $2::jsonb, $3, $4)', [r.rows[0].id, JSON.stringify(h.ops), h.typed, h.pasted]);
        }
        if (daily) {
          const bid = bank.get(`${daily.kind}|${p.daily!.value}`);
          if (bid) await q.query('INSERT INTO daily_schedule (day, kind, bank_id) VALUES ($1::date, $2::daily_kind, $3) ON CONFLICT (day, kind) DO NOTHING', [daily.day, daily.kind, bid]);
        }
        n.posts++;
      }
    }
    if (pending.length) throw new Error(`posts with unknown parents: ${pending.map((p) => p.key).join(', ')}`);

    /* works */
    for (const w of data.works) {
      const slug = seedSlug(w.key);
      const r = await q.query<{ id: string }>(
        `INSERT INTO works (slug, author_id, kind, title, descr) VALUES ($1, $2, $3::work_kind, $4, $5) ON CONFLICT (slug) DO NOTHING RETURNING id`,
        [slug, uid.get(w.author), w.kind, w.title.slice(0, 60), w.descr]);
      if (!r.rows[0]) continue;
      n.works++;
      let pos = 1;
      for (const k of w.posts) {
        const p = pid.get(k);
        if (p) await q.query('INSERT INTO work_items (work_id, post_id, position) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [r.rows[0].id, p.id, pos++]);
      }
    }

    /* house ads: owned by a seed user, served only when no paid campaign is eligible */
    const house = await q.query<{ id: string }>(
      `INSERT INTO users (handle, name, bio, is_seed) VALUES ('word2.house', 'word² house ads', 'Promoted notes from the word² press.', true)
       ON CONFLICT (handle) DO UPDATE SET name = EXCLUDED.name RETURNING id`);
    for (const a of [...data.ads, ...data.videoAds]) {
      let adv = (await q.query<{ id: string }>('SELECT id FROM advertisers WHERE owner_id = $1 AND name = $2', [house.rows[0].id, a.sponsor.slice(0, 60)])).rows[0];
      if (!adv) adv = (await q.query<{ id: string }>('INSERT INTO advertisers (owner_id, name, verified) VALUES ($1, $2, true) RETURNING id', [house.rows[0].id, a.sponsor.slice(0, 60)])).rows[0];
      const r = await q.query(
        `INSERT INTO ad_campaigns (advertiser_id, kind, title, body, cta, url, video_url, tags, budget_cents, cpm_cents, status)
         SELECT $1, $2::ad_kind, $3, $4, $5, $6, $7, $8::citext[], 10000000, $9, 'active'
          WHERE NOT EXISTS (SELECT 1 FROM ad_campaigns WHERE advertiser_id = $1 AND title = $3)`,
        [adv.id, a.kind, a.title.slice(0, 80), a.body.slice(0, 600), a.cta.slice(0, 30), opts.origin, a.kind === 'video' ? a.videoUrl ?? null : null,
         [...new Set(a.tags.map(normTag).filter(Boolean))], a.kind === 'video' ? 900 : 400]);
      if (r.rowCount) n.ads++;
    }
    await q.query('REFRESH MATERIALIZED VIEW tag_stats');
  });
  log(`seeded ${JSON.stringify(n)}`);
  return n;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const config = parseConfig();
  assertDatabaseConfig(config);
  const file = process.env.SEED_FILE ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'db', 'seed', 'seed.json');
  const data = JSON.parse(readFileSync(file, 'utf8')) as SeedData;
  const h = await createPool(config);
  try {
    await seed(h.pool, data, { origin: config.PUBLIC_ORIGIN, log: console.log });
  } finally {
    await h.close();
  }
}