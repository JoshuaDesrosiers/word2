import { describe, expect, it } from 'vitest';
import { joltTargets, learn, mulberry32, pickBatch, scorePost, topFam, type RankCtx, type RankPost } from '../../src/domain/rank.js';

const posts: RankPost[] = [
  { slug: 'a', tags: ['gothic', 'horror'], likes: 400, ageH: 5, authorId: 'u1', boost: 0 },
  { slug: 'b', tags: ['science'], likes: 20, ageH: 30, authorId: 'u2', boost: 0 },
  { slug: 'c', tags: ['humor', 'food'], likes: 90, ageH: 12, authorId: 'u3', boost: 0 },
  { slug: 'd', tags: ['memoir', 'grief'], likes: 700, ageH: 60, authorId: 'u4', boost: 0 },
  { slug: 'e', tags: ['politics'], likes: 5, ageH: 2, authorId: 'u5', boost: 0 },
  { slug: 'f', tags: ['fantasy'], likes: 150, ageH: 20, authorId: 'u1', boost: 0 },
];
const weights = { gothic: 2, horror: 1.2, fantasy: 0.5 };
const ctx = (mode: 'grain' | 'jolt', seed: number): RankCtx => ({
  weights, following: new Set(['u1']), liked: new Set(), mode, joltTargets: ['politics', 'humor', 'religion', 'food'],
  topFam: topFam(weights), boostScale: 0.6, rand: mulberry32(seed),
});

describe('ranking is deterministic given a seed', () => {
  const run = (mode: 'grain' | 'jolt', seed: number) => {
    const c = ctx(mode, seed);
    const scored = posts.map((p) => scorePost(p, c));
    return pickBatch(scored, 4, { count: 0, lastQ: [] }, mode, weights).map((s) => s.p.slug);
  };
  it('same seed, same order', () => {
    expect(run('grain', 7)).toEqual(run('grain', 7));
    expect(run('jolt', 7)).toEqual(run('jolt', 7));
  });
  it('grain favours what the reader likes; jolt moves away from it', () => {
    expect(run('grain', 1)[0]).toBe('a');
    expect(run('jolt', 1)).not.toContain('a');
  });
  it('a boost raises a piece', () => {
    const c = ctx('grain', 3);
    const plain = scorePost(posts[3], ctx('grain', 3)).s;
    expect(scorePost({ ...posts[3], boost: 2 }, c).s).toBeCloseTo(plain + 0.6 * 2, 6);
  });
  it('jolt targets come from the quietest families and are stable for a seed', () => {
    const t = joltTargets(weights, mulberry32(5));
    expect(t).toHaveLength(4);
    expect(joltTargets(weights, mulberry32(5))).toEqual(t);
  });
});

describe('learn()', () => {
  it('splits the amount across tags by 1/sqrt(n)', () => {
    expect(learn({}, ['a', 'b'], 1)).toEqual({ a: 0.71, b: 0.71 });
  });
  it('floors at -2 and caps at 3', () => {
    expect(learn({ a: -1.9 }, ['a'], -1).a).toBe(-2);
    expect(learn({ a: 2.9 }, ['a'], 1).a).toBe(3);
  });
});

describe('mulberry32', () => {
  it('is reproducible and in [0,1)', () => {
    const a = mulberry32(42), b = mulberry32(42);
    for (let i = 0; i < 5; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
});
