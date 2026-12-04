---
inclusion: always
---

# Repository layout

```
word2/
├─ .kiro/
│  ├─ steering/            product, tech, structure, api, security, testing (this folder)
│  └─ specs/backend/       requirements.md, design.md, tasks.md
├─ db/
│  ├─ migrations/          0001_init.sql, 0002_*.sql ...   (source of truth for the schema)
│  └─ seed/                seed.json (demo writers, pieces, stitches, works, dailies bank)
├─ server/
│  ├─ src/
│  │  ├─ index.ts          boot: config → db pool → fastify → listen($PORT)
│  │  ├─ config.ts         zod-validated env
│  │  ├─ app.ts            buildApp(deps) – registers plugins + routes; used by tests
│  │  ├─ plugins/          auth.ts (firebase token → req.user), maintenance.ts, ratelimit.ts, errors.ts, cors.ts
│  │  ├─ routes/           one file per area: me, users, posts, feed, likes, follows, stitches, dailies,
│  │  │                    games, inbox, drafts, stories, works, collections, search, notifications,
│  │  │                    uploads, payments, stripe-webhook, ads, admin/*, share (SSR), internal/cron, health
│  │  ├─ domain/           pure logic, no IO: paginate.ts, rules.ts (dailies, game lines), rank.ts, slug.ts, text.ts
│  │  ├─ db/               pool.ts, migrate.ts, tx.ts, queries/*.ts
│  │  ├─ services/         stripe.ts, firestore.ts (status + notify counters), storage.ts, audit.ts
│  │  └─ seed/             seed.ts
│  ├─ test/                *.test.ts (vitest)
│  ├─ Dockerfile, package.json, tsconfig.json, .dockerignore
├─ web/
│  └─ public/
│     ├─ index.html        the app (same look as the prototype)
│     ├─ api.js            fetch client + auth token + error mapping
│     ├─ devops/index.html admin console
│     ├─ ads/index.html    advertiser portal
│     └─ 404.html
├─ firebase.json, .firebaserc, firestore.rules, storage.rules, firestore.indexes.json
├─ docs/                   DEPLOY.md, RUNBOOK.md (maintenance, incidents), API.md (generated from routes)
└─ index.html              original prototype (reference; do not edit)
```

Rules
- Route handlers stay thin: validate (zod) → call a query/service → shape the response. Business rules live in `domain/`.
- One SQL query module per table group. Transactions through `withTx(pool, async (c) => ...)`.
- Every admin route lives under `routes/admin/` and is mounted at `/v1/admin` behind `requireRole('moderator'|'admin')`.
- Shared constants (tag limits, word limits, game lengths) live in `domain/limits.ts` and are mirrored in the client.
