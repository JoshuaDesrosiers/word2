import { FAM, TAG_FAM, famOf } from './limits.js';

/* Ranking, ported from the prototype (scorePost / nextBatch / learn / joltTargets). Pure: pass a random fn. */

export interface RankPost {
  slug: string;
  tags: string[];
  likes: number;
  ageH: number;
  authorId: string;
  boost: number;        // current boost weight (0 when none)
}
export interface RankCtx {
  weights: Record<string, number>;   // user_tag_weights
  following: Set<string>;
  liked: Set<string>;
  mode: 'grain' | 'jolt';
  joltTargets: string[];
  topFam: string;
  boostScale: number;
  knobs?: { affinity: number; likes: number; fresh: number; follow: number };
  rand: () => number;
}
export interface Scored { p: RankPost; s: number; why: string; q: string }

const tagW = (ctx: RankCtx, t: string) => ctx.weights[t] ?? 0;

export function affinity(ctx: RankCtx, tags: string[]): number {
  const vals = Object.values(ctx.weights);
  const max = Math.max(1, ...vals), min = Math.min(0, ...vals);
  const per = tags.map((t) => (tagW(ctx, t) - min) / (max - min || 1));
  return (per.reduce((a, b) => a + b, 0) / per.length) * 0.7 + Math.max(...per) * 0.3;
}

export function famWeights(weights: Record<string, number>): Record<string, number> {
  const o: Record<string, number> = {};
  for (const f in FAM) o[f] = FAM[f].reduce((a, t) => a + Math.max(0, weights[t] ?? 0), 0);
  return o;
}
export const topFam = (w: Record<string, number>) => {
  const fw = famWeights(w);
  return Object.keys(fw).sort((a, b) => fw[b] - fw[a])[0];
};
export const lowFams = (w: Record<string, number>) => {
  const fw = famWeights(w);
  return Object.keys(fw).sort((a, b) => fw[a] - fw[b]);
};

/** The far side: the two families you engage with least, and inside them the tags you touched least. */
export function joltTargets(weights: Record<string, number>, rand: () => number): string[] {
  const fw = famWeights(weights);
  const fams = Object.keys(fw).sort((a, b) => fw[a] - fw[b] || rand() - 0.5).slice(0, 2);
  const pick = (f: string) => [...FAM[f]].sort((a, b) => (weights[a] ?? 0) - (weights[b] ?? 0) || rand() - 0.5).slice(0, 2);
  const [a, b] = fams.map(pick);
  return [a[0], b[0], a[1], b[1]];
}

export function scorePost(p: RankPost, ctx: RankCtx): Scored {
  const k = ctx.knobs ?? { affinity: 0.45, likes: 0.15, fresh: 0.1, follow: 0.08 };
  const f = famOf(p.tags), fol = ctx.following.has(p.authorId), aff = affinity(ctx, p.tags);
  const pop = Math.min(1, Math.log10(1 + p.likes + (ctx.liked.has(p.slug) ? 1 : 0)) / 3.2);
  const fr = Math.exp(-p.ageH / 72);
  const boost = ctx.boostScale * p.boost;
  let s: number, why: string;
  if (ctx.mode === 'jolt') {
    const hit = p.tags.filter((t) => ctx.joltTargets.includes(t)).length;
    s = 0.45 * (1 - aff) + 0.25 * Math.min(1, hit / 1.5) - (f === ctx.topFam ? 0.25 : 0) + 0.12 * pop + 0.08 * fr + ctx.rand() * 0.12 + boost;
    const nt = p.tags.find((t) => ctx.joltTargets.includes(t)) ?? [...p.tags].sort((a, b) => tagW(ctx, a) - tagW(ctx, b))[0];
    why = `Jolted · #${nt} is outside your usual`;
  } else {
    s = k.affinity * aff + k.likes * pop + k.fresh * fr + (fol ? k.follow : 0) + ctx.rand() * 0.12 + boost;
    const best = [...p.tags].sort((a, b) => tagW(ctx, b) - tagW(ctx, a))[0];
    if (p.boost > 0) why = 'Promoted by the writer';
    else if (tagW(ctx, best) > 0.6) why = `Because you read #${best}`;
    else if (fol) why = 'From someone you follow';
    else if (p.likes > 400) why = 'Widely liked this week';
    else if (p.ageH < 10) why = 'Freshly bound';
    else why = `For #${p.tags[0]}`;
  }
  return { p, s, why, q: f };
}

/** Choose n from scored candidates: every 5th is exploration (grain), never 3 in a row from one family. */
export function pickBatch(scored: Scored[], n: number, state: { count: number; lastQ: string[] }, mode: 'grain' | 'jolt', weights: Record<string, number>): Scored[] {
  const ranked = [...scored].sort((a, b) => b.s - a.s);
  const out: Scored[] = [];
  while (out.length < n && ranked.length) {
    let i = 0;
    const L = state.lastQ;
    if (mode === 'grain' && state.count % 5 === 4) {
      const lo = lowFams(weights)[0], j = ranked.findIndex((r) => r.q === lo);
      if (j >= 0) { i = j; ranked[j].why = `Exploration · try #${ranked[j].p.tags[0]}`; }
    } else if (mode === 'grain' && L.length >= 2 && L.at(-1) === L.at(-2)) {
      const j = ranked.findIndex((r) => r.q !== L.at(-1));
      if (j >= 0) i = j;
    }
    const pick = ranked.splice(i, 1)[0];
    state.lastQ.push(pick.q);
    state.count++;
    out.push(pick);
  }
  return out;
}

/** Signal amounts used by the prototype. */
export const SIGNAL_AMOUNT: Record<string, number> = {
  like: 1, unlike: -0.8, finish: 0.5, turn: 0.3, linger: 0.2, skip: -0.15, stitch_follow: 0.4, jolt: 0,
};

/** New weights after a signal on a post with these tags: delta = amount / sqrt(tagCount), clamped to [-2, 3]. */
export function learn(weights: Record<string, number>, tags: string[], amount: number): Record<string, number> {
  const k = 1 / Math.sqrt(Math.max(1, tags.length));
  const out = { ...weights };
  for (const t of tags) out[t] = +Math.min(3, Math.max(-2, (out[t] ?? 0) + amount * k)).toFixed(2);
  return out;
}

/** Deterministic PRNG for tests and for stable per-session ordering. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export { TAG_FAM };
