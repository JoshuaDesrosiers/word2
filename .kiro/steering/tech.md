---
inclusion: always
---

# Tech stack and how we use it

## Google Cloud + Firebase split
| Concern | Where | Why |
|---|---|---|
| Sign-in (Google, email link) | **Firebase Auth** | client SDK; server verifies ID tokens with `firebase-admin` |
| Static site, share-link routing, CDN | **Firebase Hosting** | rewrites `/v1/**`, `/p/**`, `/u/**`, `/w/**`, `/og/**`, `/stripe/**` to Cloud Run |
| API + share-link SSR | **Cloud Run** service `word2-api` (region `us-central1`) | stateless, autoscaling, min instances 0 |
| Relational data | **Cloud SQL for PostgreSQL 15**, instance `word2-pg`, db `word2` | source of truth |
| Realtime nudges only | **Firestore** (native, `nam5`) | `system/status` (maintenance banner), `notify/{firebaseUid}` (unread counts). Server writes, clients read. Never store content here. |
| Uploads (avatars, illustrations, ad videos) | **Firebase Storage** (bucket `word2-social.firebasestorage.app`) | rules restrict path + size + type; API stores the resulting URL |
| Secrets | **Secret Manager** | `DB_PASSWORD`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` |
| Payments | **Stripe** (Checkout, Billing, webhooks) | test mode until launch |
| Logs / metrics | Cloud Logging (pino JSON), Cloud Monitoring uptime check on `/healthz` | |
| Scheduled jobs | **Cloud Scheduler** → `POST /v1/internal/cron/*` with OIDC token | expire stories, end boosts, lift restrictions, refresh `tag_stats`, roll dailies, pace ads |

## Server
- **Node 22 + TypeScript (strict)**, **Fastify 5**, `pg` (node-postgres Pool), **zod** for every request/response schema,
  `firebase-admin`, `stripe`, `pino`.
- No ORM. SQL lives in `server/src/db/queries/*.ts` as tagged, parameterised statements. Never string-concat values.
- Connection: in Cloud Run use the unix socket `/cloudsql/word2-social:us-central1:word2-pg`; locally use
  `@google-cloud/cloud-sql-connector` with Application Default Credentials (no proxy binary needed).
- Migrations: plain SQL files in `db/migrations/NNNN_name.sql`, applied in order by `server/src/db/migrate.ts`,
  tracked in `schema_migrations`. Never edit an applied migration; add a new one.
- Build: `tsc` to `dist/`; container via the Dockerfile in `server/` (node:22-slim, non-root, `npm ci --omit=dev`).
- Config only from env (validated with zod at boot): `DATABASE_URL` *or* `INSTANCE_CONNECTION_NAME`+`DB_USER`+`DB_PASSWORD`+`DB_NAME`,
  `FIREBASE_PROJECT_ID=word2-social`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `PUBLIC_ORIGIN=https://word2-social.web.app`,
  `CRON_AUDIENCE`, `ADMIN_BOOTSTRAP_UIDS` (comma list; makes those Firebase uids admin on first sign-in).

## Frontend
- The prototype is a single file `index.html` (vanilla JS, `h()` element builder, no framework). The production
  web app keeps that file and its exact look; it swaps the localStorage state for calls to `/v1` through a small
  `api.js` client. Do not introduce React or a bundler for the main app.
- `/devops` and `/ads` are separate pages (`web/public/devops/index.html`, `web/public/ads/index.html`) using the
  same CSS tokens (`--bg`, `--paper`, `--chrome`, `--ink`, `--accent` aubergine `#614051`, EB Garamond / Cormorant).
- Firebase web SDK v10 modular via the gstatic CDN ESM URLs (exact version pinned).

## Commands
- `npm --prefix server run dev` — local API on :8080 (needs ADC + Cloud SQL dev db)
- `npm --prefix server run migrate` — apply migrations
- `npm --prefix server run seed` — load demo writers, pieces, stitches, dailies, works (idempotent)
- `npm --prefix server test` — vitest, light: pure functions + a few route tests with a mocked db
- `npm --prefix server run build`
- `firebase deploy --only hosting,firestore:rules,storage` — from repo root
- `gcloud run deploy word2-api --source server --region us-central1 ...` — see `docs/DEPLOY.md`
