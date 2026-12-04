---
inclusion: always
---

# API conventions (`/v1`)

- JSON only. camelCase in JSON, snake_case in SQL. Dates as ISO strings; daily days as `YYYY-MM-DD` (UTC day of the
  client is passed as `tz` offset minutes where it matters: `?tz=-300`).
- **Public ids**: posts and works are addressed by `slug` (8 chars), users by `id` (uuid) or `handle` in profile URLs.
  Never expose internal post uuids to the client.
- Auth: `Authorization: Bearer <Firebase ID token>`. Routes are `public`, `optionalAuth` or `auth` (declared per route).
  `req.viewer` is `{ id, firebaseUid, role, isPatron, status } | null`.
- Every route declares zod `body`/`query`/`params` and a response schema. Unknown keys are stripped.
- **Errors**: `{ "error": "<code>", "message": "<human, calm>", ...extra }` with HTTP status:
  `400 invalid` (zod issues in `issues`), `401 unauthenticated`, `403 forbidden | restricted | private | patron_only`,
  `404 not_found`, `409 conflict | already_exists | not_your_turn`, `422 rule` (a writing rule failed; `reason` says which),
  `429 rate_limited` (`retryAfter` seconds), `503 maintenance` (`message`, `until`). Never leak SQL or stack traces.
- **Pagination**: cursor based. Response `{ items, nextCursor }`; `nextCursor` is opaque base64 of `(created_at,id)`
  or rank offset. Default page 20, max 50.
- **Idempotency**: like/unlike are `PUT`/`DELETE` (idempotent). Stripe webhooks dedupe on event id. Creating posts,
  games and lines accepts an optional `clientId` (uuid) and returns the existing row on retry.
- **DTOs** (shapes the client relies on — keep them stable):
  - `UserLite { id, handle, name, avatar, patron, private }`
  - `User extends UserLite { bio, followers, following, posts, followsYou, youFollow: 'none'|'pending'|'active', friend, locked }`
  - `Post { slug, title, author: UserLite, coauthors: UserLite[], tags, pages, color, image, caption, music,
    stitchOpen, parent: string|null (slug), root: string|null (slug), depth, daily: {kind, day}|null,
    game: {lines}|null, replay, hasHand, likes, liked, saved, stitches, createdAt, boosted, work: {slug,title,kind,index}|null }`
  - `FeedItem = { type:'post', post: Post, why: string, quad: string } | { type:'ad', ad: Ad }`
  - `Ad { id, kind:'text'|'video', sponsor, title, body, cta, url, videoUrl, tags, why }`
  - `Game { id, title, with: UserLite, length, blind, status, turn: 'me'|'them'|null, lineCount, lines: GameLine[], postSlug }`
    `GameLine { idx, by: 'me'|'them', text|null, para }` — in a blind, unfinished game every line except the last has `text: null`.
- Writes respect `system_flags.maintenance`: mode `read_only` blocks non-GET for non-admins; mode `full` blocks
  everything except `/healthz`, `/v1/status`, `/v1/admin/**` and Stripe webhooks.
- Rate limits (per user, falling back to IP): posts 12/h, likes 400/h, follows 120/h, sends 60/h, game lines 90/h,
  reports 20/day, checkout sessions 20/h, everything else 600/min. Return `429` with `Retry-After`.
