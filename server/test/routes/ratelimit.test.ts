import { describe, expect, it } from 'vitest';
import { groupOf, makeRateLimiter } from '../../src/plugins/ratelimit.js';

describe('rate limits', () => {
  it('maps routes to the documented groups', () => {
    expect(groupOf('POST', '/v1/posts')).toBe('posts');
    expect(groupOf('PUT', '/v1/posts/:slug/like')).toBe('likes');
    expect(groupOf('POST', '/v1/games/:id/lines')).toBe('lines');
    expect(groupOf('POST', '/v1/ads/campaigns/:id/checkout')).toBe('checkout');
    expect(groupOf('GET', '/v1/feed')).toBe('general');
    expect(groupOf('POST', '/stripe/webhook')).toBeNull();
  });
  it('allows 12 posts an hour, then says how long to wait, then refills', () => {
    let t = 0;
    const rl = makeRateLimiter(() => t);
    for (let i = 0; i < 12; i++) expect(rl.take('posts', 'u1')).toBe(0);
    const wait = rl.take('posts', 'u1');
    expect(wait).toBeGreaterThan(0);
    expect(rl.take('posts', 'u2')).toBe(0); // another person is unaffected
    t += wait * 1000;
    expect(rl.take('posts', 'u1')).toBe(0);
  });
});
