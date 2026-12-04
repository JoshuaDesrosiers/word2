import type { Ctx } from '../ctx.js';
import { selectPosts } from '../db/queries/posts.js';
import { toAd, toPost, type Ad, type AdRow, type Post } from '../dto.js';
import { joltTargets, pickBatch, scorePost, topFam, type RankCtx, type RankPost, type Scored } from '../domain/rank.js';

interface Cand extends RankPost { id: string; liked: boolean }
interface Session {
  seen: Set<string>; count: number; lastQ: string[]; sinceAd: number; nextGap: number | null; lastAdId: string | null; jolt: string[] | null; at: number;
}
type AdCand = AdRow & { house: boolean };

const SESSION_TTL = 2 * 3600_000;
const CAND_TTL = 30_000;

export type FeedItem = { type: 'post'; post: Post; why: string; quad: string } | { type: 'ad'; ad: Ad };
export interface FeedQuery { mode: 'grain' | 'jolt'; n: number; session?: string; seen: string[] }
export interface FeedResult { items: FeedItem[]; jolt?: { targets: string[] }; end: boolean }

/** Feed assembly: candidates → prototype scoring → pickBatch → ads. Session state lives in memory per instance (seen-set, pacing). */
export function makeFeed(c: Pick<Ctx, 'db' | 'flags' | 'now' | 'rand'>) {
  const sessions = new Map<string, Session>();
  const candCache = new Map<string, { at: number; rows: Cand[] }>();
  let adCache: { at: number; rows: AdCand[] } | null = null;

  function session(key: string | null): Session {
    const t = Date.now();
    if (sessions.size > 5000) for (const [k, s] of sessions) if (t - s.at > SESSION_TTL) sessions.delete(k);
    const s = (key && sessions.get(key)) || { seen: new Set<string>(), count: 0, lastQ: [], sinceAd: 0, nextGap: null, lastAdId: null, jolt: null, at: t };
    s.at = t;
    if (key) sessions.set(key, s);
    return s;
  }

  async function candidates(viewerId: string | null): Promise<Cand[]> {
    const key = viewerId ?? 'anon';
    const hit = candCache.get(key);
    if (hit && Date.now() - hit.at < CAND_TTL) return hit.rows;
    const r = await c.db.query<Cand & { age_h: number; author_id: string }>(
      `SELECT p.id, p.slug, p.tags::text[] AS tags, p.like_count AS likes, p.author_id AS "authorId",
              GREATEST(0, extract(epoch FROM (now() - p.created_at)) / 3600.0)::float AS "ageH", boost_weight(p.id)::float AS boost,
              EXISTS (SELECT 1 FROM likes l WHERE l.post_id = p.id AND l.user_id = $1::uuid) AS liked
         FROM posts p
        WHERE p.status = 'published' AND p.deleted_at IS NULL AND p.parent_id IS NULL AND can_see_post($1::uuid, p)
        ORDER BY p.created_at DESC, p.id DESC LIMIT 600`, [viewerId]);
    const rows = r.rows as unknown as Cand[];
    if (candCache.size > 500) candCache.clear();
    candCache.set(key, { at: Date.now(), rows });
    return rows;
  }

  async function ads(): Promise<AdCand[]> {
    if (adCache && Date.now() - adCache.at < CAND_TTL) return adCache.rows;
    const r = await c.db.query<AdCand>(
      `SELECT k.id, k.kind::text AS kind, a.name AS sponsor, k.title, k.body, k.cta, k.url, k.video_url, k.tags::text[] AS tags, o.is_seed AS house
         FROM ad_campaigns k JOIN advertisers a ON a.id = k.advertiser_id JOIN users o ON o.id = a.owner_id
        WHERE k.status = 'active' AND k.spent_cents < k.budget_cents AND (k.starts_at IS NULL OR k.starts_at <= now())
          AND (k.ends_at IS NULL OR k.ends_at > now()) AND o.status NOT IN ('banned','deleted')`);
    adCache = { at: Date.now(), rows: r.rows };
    return r.rows;
  }

  /** pick an ad (paid first, then house ads), log the impression, return it; null when nothing is eligible */
  async function serveAd(viewerId: string | null, weights: Record<string, number>, s: Session): Promise<Ad | null> {
    const all = await ads();
    const paid = all.filter((a) => !a.house);
    let pool = paid.length ? paid : all;
    if (pool.length > 1) pool = pool.filter((a) => a.id !== s.lastAdId);
    if (!pool.length) return null;
    const score = (a: AdCand) => a.tags.reduce((m, t) => m + Math.max(0, weights[t] ?? 0), 0) + c.rand() * 0.3;
    const best = [...pool].sort((a, b) => score(b) - score(a))[0];
    const hit = await c.db.query(
      `UPDATE ad_campaigns SET impressions = impressions + 1,
              spent_cents = LEAST(budget_cents, (((impressions + 1) * cpm_cents) / 1000)::int),
              status = CASE WHEN (((impressions + 1) * cpm_cents) / 1000) >= budget_cents THEN 'exhausted'::ad_status ELSE status END
        WHERE id = $1 AND status = 'active' AND spent_cents < budget_cents RETURNING id`, [best.id]);
    if (!hit.rowCount) { adCache = null; return null; }
    await c.db.query(`INSERT INTO ad_events (campaign_id, user_id, kind) VALUES ($1, $2, 'impression')`, [best.id, viewerId]);
    s.lastAdId = best.id;
    const tag = best.tags.find((t) => (weights[t] ?? 0) > 0);
    return toAd(best, tag ? `Promoted · for #${tag}` : 'Promoted');
  }

  async function page(viewer: { id: string; isPatron: boolean } | null, q: FeedQuery): Promise<FeedResult> {
    const vid = viewer?.id ?? null;
    const flags = await c.flags.get();
    const s = session(q.session ? `${vid ?? 'anon'}:${q.session}` : null);
    for (const x of q.seen) s.seen.add(x);

    const [weightRows, followRows, cands] = await Promise.all([
      vid ? c.db.query<{ tag: string; weight: number }>('SELECT tag::text AS tag, weight FROM user_tag_weights WHERE user_id = $1', [vid]) : { rows: [] as { tag: string; weight: number }[] },
      vid ? c.db.query<{ followee_id: string }>(`SELECT followee_id FROM follows WHERE follower_id = $1 AND status = 'active'`, [vid]) : { rows: [] as { followee_id: string }[] },
      candidates(vid),
    ]);
    const weights = Object.fromEntries(weightRows.rows.map((r) => [r.tag, r.weight]));
    const pool = cands.filter((x) => !s.seen.has(x.slug));
    if (q.mode === 'jolt' && !s.jolt) s.jolt = joltTargets(weights, c.rand);
    const r = flags.ranking;
    const rctx: RankCtx = {
      weights, following: new Set(followRows.rows.map((x) => x.followee_id)), liked: new Set(cands.filter((x) => x.liked).map((x) => x.slug)),
      mode: q.mode, joltTargets: s.jolt ?? [], topFam: topFam(weights), boostScale: r.boostScale,
      knobs: { affinity: r.affinity, likes: r.likes, fresh: r.fresh, follow: r.follow }, rand: c.rand,
    };
    const scored: Scored[] = pool.map((x) => scorePost(x, rctx));
    const state = { count: s.count, lastQ: s.lastQ };
    const batch = pickBatch(scored, q.n, state, q.mode, weights);
    s.count = state.count;
    s.lastQ = state.lastQ.slice(-6);

    const rows = batch.length
      ? await selectPosts(c.db, vid, { where: `p.id = ANY($2::uuid[])`, params: [batch.map((b) => (b.p as Cand).id)], limit: batch.length })
      : [];
    const byId = new Map(rows.map((x) => [x.id, x]));
    const items: FeedItem[] = [];
    const showAds = !viewer?.isPatron && flags.features.ads;
    for (const b of batch) {
      const row = byId.get((b.p as Cand).id);
      if (!row) continue;
      s.seen.add(b.p.slug);
      items.push({ type: 'post', post: toPost(row), why: b.why, quad: b.q });
      s.sinceAd++;
      if (showAds) {
        s.nextGap ??= r.adGapMin + Math.floor(c.rand() * (r.adGapMax - r.adGapMin + 1));
        if (s.sinceAd >= s.nextGap) {
          try {
            const ad = await serveAd(vid, weights, s);
            if (ad) {
              items.push({ type: 'ad', ad });
              s.sinceAd = 0;
              s.nextGap = r.adGapMin + Math.floor(c.rand() * (r.adGapMax - r.adGapMin + 1));
            }
          } catch {
            /* an ad failure never costs the reader a piece */
          }
        }
      }
    }
    return { items, ...(q.mode === 'jolt' && s.jolt ? { jolt: { targets: s.jolt } } : {}), end: pool.length - batch.length <= 0 };
  }

  return { page };
}
