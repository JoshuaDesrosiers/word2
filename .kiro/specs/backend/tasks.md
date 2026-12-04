# Tasks — word² backend

Already done (do not redo): `db/migrations/0001_init.sql`, `db/seed/seed.json`, `server/src/domain/*`
(limits, text, paginate, rules, rank), steering, firebase.json / rules (root).

Work top to bottom. Keep each file focused. Prefer finishing a smaller set of endpoints *correctly* over stubbing many.
After each group run `npm --prefix server run build` and fix type errors.

- [x] 1. Scaffold `server/`
  - package.json (type: module, node ≥ 22; scripts: dev `tsx watch src/index.ts`, build `tsc -p .`, start `node dist/index.js`,
    migrate `tsx src/db/migrate.ts`, seed `tsx src/seed/seed.ts`, test `vitest run`)
  - deps: fastify@5, @fastify/cors, @fastify/sensible, zod, pg, @google-cloud/cloud-sql-connector, firebase-admin,
    google-auth-library, stripe, pino, @resvg/resvg-js; dev: typescript, tsx, vitest, @types/node, @types/pg
  - tsconfig strict, NodeNext, outDir dist; Dockerfile (node:22-slim, non-root, `npm ci --omit=dev` after build stage);
    .dockerignore
- [x] 2. Core: `config.ts` (zod env), `db/pool.ts` (socket in Cloud Run, connector locally, `DATABASE_URL` override),
  `db/tx.ts`, `db/migrate.ts` (applies `../db/migrations/*.sql` not yet in `schema_migrations`; copy migrations into the
  image at build), `plugins/errors.ts`, `plugins/auth.ts`, `plugins/maintenance.ts`, `plugins/ratelimit.ts`,
  `app.ts` (`buildApp({db, firebase, stripe, now, rand})` for tests), `index.ts`, `/healthz`, `/readyz`, `/v1/status`
- [x] 3. DTO mappers `server/src/dto.ts` (UserLite, User, Post, Game, Ad) and `queries/posts.ts` with a single
  `selectPosts(viewerId, where, params, order, limit)` that always applies `can_see_post` and joins author,
  coauthors, liked/saved flags, work info, boost weight
- [x] 4. Me + users + graph routes (session upsert with unique handle, settings, taste, requests, follow/unfollow,
  block, suggestions, profile by handle with `locked`)
- [x] 5. Posts: create (all rules from design §2), get, patch, delete, hand, thread, stitches, tree, like, send, report
- [x] 6. Feed + signals (design §2 "Feed algorithm", including ads and house ads)
- [x] 7. Search, explore, tags
- [x] 8. Dailies today + by day/kind
- [x] 9. Story games (create, get with blind masking, add line with FOR UPDATE, extend, post, abandon)
- [x] 10. Inbox, notifications, drafts, stories + highlights, works, collections, liked
- [x] 11. `services/firestore.ts`: write `system/status` and `notify/{uid}` counters (no content)
- [x] 12. Payments: `services/stripe.ts` (lazy client; 503 `payments_unconfigured` without key), patron checkout,
  portal, boost checkout, ad checkout, `/stripe/webhook` (raw body, signature, idempotent, transactional)
- [x] 13. Ads portal routes + `/v1/ads/events`
- [x] 14. Admin routes (overview, flags, users, restrictions, status, role, posts, boosts, reports, ads review,
  dailies, audit, payments) — each write in a tx with an `audit_log` row
- [x] 15. Share SSR `/p/:slug`, `/u/:handle`, `/w/:slug` and `/og/:type/:id.png`
- [x] 16. Internal cron hourly/daily (OIDC verified)
- [x] 17. `seed/seed.ts` from `db/seed/seed.json` (see design §4)
- [x] 18. Tests listed in `.kiro/steering/testing.md` (light) + `scripts/smoke.ts`
- [x] 19. `docs/DEPLOY.md`, `docs/RUNBOOK.md` (maintenance on/off, restrict a user, rollback a deploy, rotate keys),
  `docs/API.md` (route table)
