import { describe, expect, it } from 'vitest';
import { toGame } from '../../src/dto.js';
import { bearer, maintenanceRow, testApp, userRow, type Handler } from './helpers.js';

const session: Handler[] = [[/FROM users WHERE firebase_uid/, () => [userRow()]]];

describe('routes with a fake db', () => {
  it('writes need a signed-in user: 401', async () => {
    const app = await testApp([]);
    const r = await app.inject({ method: 'POST', url: '/v1/posts', payload: {} });
    expect(r.statusCode).toBe(401);
    expect(r.json().error).toBe('unauthenticated');
  });

  it('read_only maintenance: POST is 503, GET is 200', async () => {
    const app = await testApp([
      ...session,
      [/FROM system_flags/, () => maintenanceRow({ on: true, readOnly: true, message: 'Short rest.', until: null })],
    ]);
    const post = await app.inject({ method: 'POST', url: '/v1/posts', headers: bearer, payload: {} });
    expect(post.statusCode).toBe(503);
    expect(post.json()).toMatchObject({ error: 'maintenance', message: 'Short rest.' });
    const get = await app.inject({ method: 'GET', url: '/v1/search?q=kettle' });
    expect(get.statusCode).toBe(200);
    const status = await app.inject({ method: 'GET', url: '/v1/status' });
    expect(status.json().maintenance.mode).toBe('read_only');
  });

  it('a restricted user gets 403 restricted on POST /v1/posts', async () => {
    const app = await testApp([
      ...session,
      [/is_restricted/, () => [{ r: true }]],
      [/max\(CASE/, () => [{ until: new Date('2030-01-01T00:00:00Z') }]],
    ]);
    const r = await app.inject({ method: 'POST', url: '/v1/posts', headers: bearer, payload: {} });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ error: 'restricted', until: '2030-01-01T00:00:00.000Z' });
  });

  it('a private profile the viewer does not follow is locked', async () => {
    const app = await testApp([
      [/FROM users u/, () => [{
        id: '22222222-2222-4222-8222-222222222222', handle: 'maya', name: 'Maya', avatar: null, patron: false, private: true,
        bio: 'Quiet.', followers: 3, following: 2, posts: 9, follows_you: false, you_follow: 'none',
      }]],
    ]);
    const r = await app.inject({ method: 'GET', url: '/v1/users/by-handle/maya' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ handle: 'maya', private: true, locked: true });
  });

  it('payment routes answer 503 payments_unconfigured without a Stripe key', async () => {
    const app = await testApp(session);
    const r = await app.inject({ method: 'POST', url: '/v1/billing/patron/checkout', headers: bearer, payload: {} });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe('payments_unconfigured');
  });
});

describe('blind games', () => {
  const g = { id: 'g', title: 't', created_by: 'me', partner_id: 'they', length: 12, blind: true, status: 'active', turn_user_id: 'me', line_count: 3, post_slug: null, other: {} as never };
  const lines = [0, 1, 2].map((i) => ({ idx: i, author_id: i === 1 ? 'me' : 'they', text: `line ${i}`, para: false }));
  it('withholds every line but the last while unfinished', () => {
    expect(toGame(g, lines, 'me').lines.map((l) => l.text)).toEqual([null, null, 'line 2']);
  });
  it('shows everything once finished', () => {
    expect(toGame({ ...g, status: 'finished', turn_user_id: null }, lines, 'me').lines.map((l) => l.text)).toEqual(['line 0', 'line 1', 'line 2']);
  });
});
