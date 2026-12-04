---
inclusion: always
---

# Testing (light, on purpose)

Credits and time are limited. Test what breaks silently, skip the rest.

**Must have (vitest, no network, no real DB):**
- `domain/paginate.test.ts` — matches the prototype's `paginate()` on the fixtures in `test/fixtures/pages.json`.
- `domain/rules.test.ts` — daily word / letter / number checks and the game-line checker (accepts story sentences
  and dialogue, refuses `lol`, emoji, links, @names, two sentences, too short/long, missing end punctuation).
- `domain/rank.test.ts` — affinity and jolt scoring are deterministic given a fixed random seed.
- `routes/*.test.ts` — at most a handful using `buildApp()` with a fake `db` object: auth required → 401,
  maintenance read_only → 503 on POST but 200 on GET, restricted user → 403 on POST /v1/posts, private profile → `locked`.

**Smoke (manual script, after deploy):** `server/scripts/smoke.ts` hits `/healthz`, `/v1/status`,
`/v1/dailies/today`, `/v1/explore`, a share link `/p/{seedSlug}` (checks `og:title`), and exits non-zero on failure.

Do not write snapshot tests, UI tests or tests against Cloud SQL. Do not mock Stripe beyond the webhook signature helper.
Keep the whole suite under ~10 s.
