# word² API

Generated from the registered routes by `npm --prefix server run docs`. Do not edit by hand.
Shapes, errors and conventions: `.kiro/steering/api.md`. Behaviour of each area: `.kiro/specs/backend/design.md`.

- Base path `/v1` (plus `/p`, `/u`, `/w`, `/og`, `/stripe/webhook`, `/healthz`, `/readyz`).
- Auth column: `public` needs nothing, `optional` reads the bearer token when sent, `auth` requires a signed-in user,
  `auth+restrict:x` also fails with `403 restricted` while the user holds a restriction of kind x,
  `moderator`/`admin` need that role and a token issued in the last 12 hours.
- Rate limit column: the bucket the route draws from (limits are in `plugins/ratelimit.ts`).
- `GET /v1/ads/me` answers `{ advertiser: {...} | null }`.

| Method | Path | Auth | Rate limit |
|---|---|---|---|
| GET | `/healthz` | public | none |
| GET | `/og/:type/:file` | public | general |
| GET | `/p/:slug` | public | general |
| GET | `/readyz` | public | none |
| POST | `/stripe/webhook` | Stripe signature | none |
| GET | `/u/:handle` | public | general |
| GET | `/v1/admin/ads` | moderator | admin |
| POST | `/v1/admin/ads/:id/review` | moderator | admin |
| GET | `/v1/admin/audit` | moderator | admin |
| DELETE | `/v1/admin/boosts/:id` | moderator | admin |
| GET | `/v1/admin/dailies` | admin | admin |
| PUT | `/v1/admin/dailies` | admin | admin |
| GET | `/v1/admin/flags` | moderator | admin |
| PUT | `/v1/admin/flags/:key` | admin | admin |
| GET | `/v1/admin/overview` | moderator | admin |
| GET | `/v1/admin/payments` | admin | admin |
| GET | `/v1/admin/posts` | moderator | admin |
| POST | `/v1/admin/posts/:slug/boost` | moderator | admin |
| POST | `/v1/admin/posts/:slug/status` | moderator | admin |
| GET | `/v1/admin/reports` | moderator | admin |
| POST | `/v1/admin/reports/:id/resolve` | moderator | admin |
| POST | `/v1/admin/restrictions/:id/lift` | moderator | admin |
| GET | `/v1/admin/users` | moderator | admin |
| GET | `/v1/admin/users/:id` | moderator | admin |
| POST | `/v1/admin/users/:id/restrict` | moderator | admin |
| POST | `/v1/admin/users/:id/role` | admin | admin |
| POST | `/v1/admin/users/:id/status` | admin | admin |
| GET | `/v1/ads/campaigns` | auth | general |
| POST | `/v1/ads/campaigns` | auth | general |
| PATCH | `/v1/ads/campaigns/:id` | auth | general |
| POST | `/v1/ads/campaigns/:id/checkout` | auth | checkout |
| POST | `/v1/ads/campaigns/:id/pause` | auth | general |
| POST | `/v1/ads/campaigns/:id/resume` | auth | general |
| GET | `/v1/ads/campaigns/:id/stats` | auth | general |
| POST | `/v1/ads/events` | optional | general |
| GET | `/v1/ads/me` | auth | general |
| PUT | `/v1/ads/me` | auth | general |
| POST | `/v1/billing/patron/checkout` | auth | checkout |
| POST | `/v1/billing/portal` | auth | checkout |
| GET | `/v1/collections` | auth | general |
| POST | `/v1/collections` | auth | general |
| DELETE | `/v1/collections/:id` | auth | general |
| GET | `/v1/collections/:id` | auth | general |
| DELETE | `/v1/collections/:id/items/:slug` | auth | general |
| PUT | `/v1/collections/:id/items/:slug` | auth | general |
| GET | `/v1/dailies/:day/:kind` | optional | general |
| GET | `/v1/dailies/today` | optional | general |
| GET | `/v1/drafts` | auth | general |
| POST | `/v1/drafts` | auth | general |
| DELETE | `/v1/drafts/:id` | auth | general |
| PUT | `/v1/drafts/:id` | auth | general |
| GET | `/v1/explore` | optional | general |
| GET | `/v1/feed` | optional | general |
| GET | `/v1/games` | auth | general |
| POST | `/v1/games` | auth+restrict:game | general |
| DELETE | `/v1/games/:id` | auth | general |
| GET | `/v1/games/:id` | auth | general |
| POST | `/v1/games/:id/extend` | auth | general |
| POST | `/v1/games/:id/lines` | auth+restrict:game | lines |
| POST | `/v1/games/:id/post` | auth+restrict:post | general |
| POST | `/v1/highlights` | auth | general |
| GET | `/v1/inbox` | auth | general |
| POST | `/v1/inbox/:id/read` | auth | general |
| POST | `/v1/internal/cron/daily` | Scheduler OIDC | none |
| POST | `/v1/internal/cron/hourly` | Scheduler OIDC | none |
| DELETE | `/v1/me` | auth | general |
| GET | `/v1/me` | auth | general |
| PATCH | `/v1/me` | auth | general |
| GET | `/v1/me/liked` | auth | general |
| GET | `/v1/me/requests` | auth | general |
| POST | `/v1/me/requests/:userId` | auth | general |
| POST | `/v1/me/session` | public | general |
| PUT | `/v1/me/settings` | auth | general |
| DELETE | `/v1/me/taste` | auth | general |
| GET | `/v1/me/taste` | auth | general |
| GET | `/v1/notifications` | auth | general |
| POST | `/v1/notifications/read` | auth | general |
| POST | `/v1/posts` | auth+restrict:post | posts |
| DELETE | `/v1/posts/:slug` | auth | general |
| GET | `/v1/posts/:slug` | optional | general |
| PATCH | `/v1/posts/:slug` | auth | general |
| POST | `/v1/posts/:slug/boost/checkout` | auth | checkout |
| GET | `/v1/posts/:slug/hand` | optional | general |
| DELETE | `/v1/posts/:slug/like` | auth | likes |
| PUT | `/v1/posts/:slug/like` | auth+restrict:like | likes |
| POST | `/v1/posts/:slug/report` | auth | reports |
| POST | `/v1/posts/:slug/send` | auth+restrict:send | sends |
| GET | `/v1/posts/:slug/stitches` | optional | general |
| GET | `/v1/posts/:slug/thread` | optional | general |
| GET | `/v1/posts/:slug/tree` | optional | general |
| GET | `/v1/search` | optional | general |
| POST | `/v1/signals` | auth | general |
| GET | `/v1/status` | public | none |
| GET | `/v1/stories` | optional | general |
| POST | `/v1/stories` | auth+restrict:story | general |
| POST | `/v1/stories/:id/seen` | auth | general |
| GET | `/v1/suggestions` | optional | general |
| GET | `/v1/tags/:tag` | optional | general |
| GET | `/v1/users/:id` | optional | general |
| DELETE | `/v1/users/:id/block` | auth | general |
| PUT | `/v1/users/:id/block` | auth | general |
| DELETE | `/v1/users/:id/follow` | auth | follows |
| PUT | `/v1/users/:id/follow` | auth+restrict:follow | follows |
| GET | `/v1/users/:id/followers` | optional | general |
| GET | `/v1/users/:id/following` | optional | general |
| GET | `/v1/users/:id/highlights` | optional | general |
| GET | `/v1/users/:id/posts` | optional | general |
| GET | `/v1/users/:id/works` | optional | general |
| GET | `/v1/users/by-handle/:handle` | optional | general |
| POST | `/v1/works` | auth | general |
| DELETE | `/v1/works/:slug` | auth | general |
| GET | `/v1/works/:slug` | optional | general |
| PATCH | `/v1/works/:slug` | auth | general |
| DELETE | `/v1/works/:slug/items/:postSlug` | auth | general |
| PUT | `/v1/works/:slug/items/:postSlug` | auth | general |
| GET | `/w/:slug` | public | general |
