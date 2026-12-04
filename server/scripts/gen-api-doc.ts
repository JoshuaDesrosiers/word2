// Generates docs/API.md from the routes actually registered by buildApp().
//   npm --prefix server run docs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.js';
import { parseConfig } from '../src/config.js';
import type { Db } from '../src/db/types.js';
import { noopRealtime } from '../src/services/firestore.js';
import { groupOf } from '../src/plugins/ratelimit.js';

// these admin routes call requireAdmin() in their handler
const ADMIN_ONLY = (m: string, url: string) => (m === 'PUT' && url.startsWith('/v1/admin/flags')) || /\/users\/:id\/(status|role)$/.test(url) || url.endsWith('/dailies') || url.endsWith('/payments');

const routes: { method: string; url: string; auth: string }[] = [];
const guardOf = (pre: unknown): string[] => (Array.isArray(pre) ? pre : pre ? [pre] : []).map((f) => (f as { guard?: string }).guard).filter((g): g is string => !!g);

const stubDb = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {} }) } as unknown as Db;
const config = parseConfig({ NODE_ENV: 'test', DATABASE_URL: 'postgres://unused' });
const app = await buildApp(
  {
    db: stubDb, config, realtime: noopRealtime, stripe: () => { throw new Error('unused'); },
    firebase: { verifyIdToken: async () => { throw new Error('unused'); }, setRole: async () => {}, revokeTokens: async () => {}, deleteUser: async () => {} },
  },
  {
    logger: false,
    onRoute: (r) => {
      for (const method of Array.isArray(r.method) ? r.method : [r.method]) {
        if (method === 'HEAD' || method === 'OPTIONS') continue;
        const g = guardOf(r.preHandler);
        const auth = r.url.startsWith('/v1/admin') ? (ADMIN_ONLY(method, r.url) ? 'admin' : 'moderator') : g.length ? g.join(', ') : r.url === '/stripe/webhook' ? 'Stripe signature' : r.url.startsWith('/v1/internal') ? 'Scheduler OIDC' : 'public';
        routes.push({ method, url: r.url, auth });
      }
    },
  },
);
await app.ready();

routes.sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
const rows = routes.map((r) => `| ${r.method} | \`${r.url}\` | ${r.auth} | ${groupOf(r.method, r.url) ?? 'none'} |`);
const doc = `# word² API

Generated from the registered routes by \`npm --prefix server run docs\`. Do not edit by hand.
Shapes, errors and conventions: \`.kiro/steering/api.md\`. Behaviour of each area: \`.kiro/specs/backend/design.md\`.

- Base path \`/v1\` (plus \`/p\`, \`/u\`, \`/w\`, \`/og\`, \`/stripe/webhook\`, \`/healthz\`, \`/readyz\`).
- Auth column: \`public\` needs nothing, \`optional\` reads the bearer token when sent, \`auth\` requires a signed-in user,
  \`auth+restrict:x\` also fails with \`403 restricted\` while the user holds a restriction of kind x,
  \`moderator\`/\`admin\` need that role and a token issued in the last 12 hours.
- Rate limit column: the bucket the route draws from (limits are in \`plugins/ratelimit.ts\`).
- \`GET /v1/ads/me\` answers \`{ advertiser: {...} | null }\`.

| Method | Path | Auth | Rate limit |
|---|---|---|---|
${rows.join('\n')}
`;
const out = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'API.md');
writeFileSync(out, doc);
console.log(`wrote ${routes.length} routes to docs/API.md`);
await app.close();
