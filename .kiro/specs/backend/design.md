# Design — word² backend

Read `.kiro/steering/*` first. Schema: `db/migrations/0001_init.sql` (already written, do not rewrite; add new
migrations if something is missing). Pure domain logic in `server/src/domain/` is **already written** (ported
from the prototype) — import it, do not re-implement it.

## 1. Request pipeline (Fastify)
```
onRequest:  requestId → cors → maintenance gate → rate limit
preHandler: auth (optional|required|role) → restriction check (per route: kind)
handler:    zod-validated → queries/services → DTO mapper
onError:    map AppError / ZodError / pg errors (23505 → 409 conflict, 23503 → 404, 23514 → 400) → JSON error
```
- `AppError(code, status, message, extra?)` in `plugins/errors.ts`.
- Maintenance flag cached in memory for 10 s (read from `system_flags`), invalidated when an admin changes it on the
  same instance; other instances pick it up within 10 s.
- Rate limit: in-memory token buckets keyed `route-group:userId|ip` (good enough per instance; note in RUNBOOK
  that a shared limiter would use Memorystore at scale).
- Auth plugin: verify ID token → look up `users` by `firebase_uid` (cache 60 s) → `req.viewer`. `role` and
  `status` come from the DB row. Patron = `patron_until > now()`.

## 2. Endpoints
`A` = auth required, `O` = optional auth, `P` = public, `M` = moderator, `X` = admin. `R:kind` = restriction checked.

### Health & status
| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | /healthz | P | `{ok:true, version}` no DB |
| GET | /readyz | P | DB `select 1` with 1 s timeout |
| GET | /v1/status | P | `{maintenance:{mode,message,until}, features, now, version}` |

### Me
| POST | /v1/me/session | A* | *token required but user row may not exist yet. Body `{name?}`. Upsert. Returns `{me: User, settings, followingIds, pendingIds, unread:{inbox,games,requests,notifications}}` |
| GET | /v1/me | A | same as above without upsert |
| PATCH | /v1/me | A | `{name?, handle?, bio?, avatar?, isPrivate?}`; turning public approves pending requests |
| PUT | /v1/me/settings | A | `{prefs?, coached?}` merge into jsonb |
| GET | /v1/me/taste | A | `{weights: {tag: w}, log: Signal[] (last 40)}` |
| DELETE | /v1/me/taste | A | clear weights + signals |
| GET | /v1/me/requests | A | pending followers `User[]` |
| POST | /v1/me/requests/:userId | A | `{approve: boolean}` |
| DELETE | /v1/me | A | soft delete: status deleted, anonymise name/handle, delete settings, keep posts hidden |

### Users & graph
| GET | /v1/users/by-handle/:handle | O | `User` (+ `locked` if private and viewer not approved) |
| GET | /v1/users/:id/posts | O | cursor list; `403 private` when locked; includes co-authored posts |
| GET | /v1/users/:id/works | O | works with first 3 titles each |
| GET | /v1/users/:id/highlights | O | `[{id,title,items:[{text,tone}]}]` (locked → []) |
| GET | /v1/users/:id/followers, /following | O | lists (`locked` → 403) |
| PUT | /v1/users/:id/follow | A R:follow | → `{status:'active'|'pending'}`; notification |
| DELETE | /v1/users/:id/follow | A | unfollow or withdraw request |
| PUT/DELETE | /v1/users/:id/block | A | block removes follows both ways |
| GET | /v1/suggestions | O | writers to follow: popular, not followed, not private-locked |

### Posts
| POST | /v1/posts | A R:post | body below; returns `Post` |
| GET | /v1/posts/:slug | O | `Post`; `403 private` / `404` |
| PATCH | /v1/posts/:slug | A | author: `{stitchOpen?, title?, tags?, color?}` |
| DELETE | /v1/posts/:slug | A | author soft delete |
| GET | /v1/posts/:slug/hand | O | `{ops, typed, pasted}` if replay, else 404 |
| GET | /v1/posts/:slug/thread | O | chain root→post as `Post[]` (each visibility-checked; stop at first invisible) |
| GET | /v1/posts/:slug/stitches | O | children sorted by likes desc |
| GET | /v1/posts/:slug/tree | O | `{root, n, hands, depth, nodes:[{slug,parent,title,author:UserLite,likes,depth}]}` |
| PUT/DELETE | /v1/posts/:slug/like | A R:like | `{likes, liked}`; signal `like`/`unlike` |
| POST | /v1/posts/:slug/send | A R:send | `{to:[userId]}` friends only (mutual active follows) |
| POST | /v1/posts/:slug/report | A | `{reason}` |
| POST | /v1/posts/:slug/boost/checkout | A | `{days:1|3|7}` author only → `{url}` |

`POST /v1/posts` body:
```ts
{ clientId?: uuid, title, body, tags: string[], color?: 'auto'|PresetName|[string,string,string],
  image?: url|null, caption?: string, music?: {title,artist,art,preview,url}|null,
  stitchOpen: boolean, parentSlug?: string, daily?: {kind}, work?: {id}|{new:'series'|'collection', title},
  replay: boolean, hand?: {ops, typed, pasted}, typed: number, pasted: number, draftId?: uuid }
```
Server: normalise tags (`domain/text.normTag`), `paginate(body)`, rules (`domain/rules`), compute `typed_ratio`,
insert post (+ hand, + work item at end position, + coauthors none), delete draft, signal nothing, notify
parent author on stitches. Daily day = viewer local date from `tz` query param.

### Feed & signals
| GET | /v1/feed | O | `?mode=grain|jolt&n=6&session=<uuid>&tz=` → `{items: FeedItem[], jolt?: {targets:string[]}, end:boolean}` |
| POST | /v1/signals | A | `[{slug, kind, amount?}]` (≤ 20) → updates weights via `domain/rank.learn` |

Feed algorithm (`services/feed.ts`):
1. Candidate set: visible published posts, newest 600 (cached 30 s per instance as id list + light fields),
   minus posts in the session seen-set (in-memory LRU keyed by session uuid, 2 h TTL; fallback: `?seen=slug,slug`).
2. Score with `domain/rank.scorePost(post, ctx)` where ctx = viewer weights, follows, liked set, mode, jolt targets,
   top family, random fn. Add `ranking.boostScale * boost_weight(post)`.
3. Pick with `domain/rank.pickBatch` (exploration every 5th, no 3-in-a-row family).
4. Ads: for non-Patrons, track `sinceAd` in the session; insert one ad when it reaches a gap drawn from
   `adGapMin..adGapMax`. Ad choice: active campaigns with budget left, score = tag overlap with viewer weights + random;
   log `impression` into `ad_events` and increment `impressions`, `spent_cents += cpm/1000` (round at day end via cron
   to avoid fractional cents: keep `spent_millicents` in memory and flush; simplest acceptable: integer cents per
   1000 impressions batch). Mark `exhausted` when spent ≥ budget.
5. Seed fallback ads: when no paid campaign is eligible, serve house ads from `ad_campaigns` owned by the seed
   advertiser (status active, budget large). Seed them in `seed.ts` from the prototype's `ADS` and `VIDEO_ADS`.

### Search & explore
| GET | /v1/search | O | `?q=` → `{users, tags:[{tag,count}], posts, works}` (trigram + prefix; visibility enforced) |
| GET | /v1/explore | O | `{tags, series, writers, posts}` |
| GET | /v1/tags/:tag | O | `{tag, count, posts, writers}` |

### Dailies
| GET | /v1/dailies/today | O | `?tz=` → `{day, endsAt, items:[{kind, value, meta, rule, count, mine:slug|null, top: Post[] (≤8)}]}` |
| GET | /v1/dailies/:day/:kind | O | posts for that daily, likes desc |
Rotation: `dayNo = floor(localMidnightEpochMs / 86_400_000)`; item = scheduled row for (day, kind) else
active bank items of that kind ordered by id, index `dayNo mod count`. Same rule as the prototype `dailyItem`.

### Story games
| GET | /v1/games | A | `Game[]` for viewer, sorted your-turn first then updated desc |
| POST | /v1/games | A R:game | `{partnerId, title, length, blind, firstLine, clientId?}`; partner must be followed (active) and not blocked |
| GET | /v1/games/:id | A | players only; blind masking |
| POST | /v1/games/:id/lines | A R:game | `{text, para}`; 409 `not_your_turn`; 422 `rule` from `checkGameLine` |
| POST | /v1/games/:id/extend | A | finished → active, length += 12 |
| POST | /v1/games/:id/post | A R:post | `{tags}` → creates post with both authors; returns `Post` |
| DELETE | /v1/games/:id | A | abandon (either player) |
Lines are inserted in a transaction with `SELECT ... FOR UPDATE` on the game row.

### Inbox, notifications, drafts, stories, works, collections
| GET | /v1/inbox | A | `?box=received|sent` |
| POST | /v1/inbox/:id/read | A | |
| GET | /v1/notifications | A | cursor list; `POST /v1/notifications/read` `{ids?|all}` |
| GET/POST | /v1/drafts | A | list / create `{title, body, meta}` |
| PUT/DELETE | /v1/drafts/:id | A | |
| GET | /v1/stories | O | rings: `[{user, items:[{id,text,tone,createdAt,seen}]}]` from followed + self, unexpired |
| POST | /v1/stories | A R:story | `{text, tone}` |
| POST | /v1/stories/:id/seen | A | |
| POST | /v1/highlights | A | `{title, storyIds}` |
| GET | /v1/works/:slug | O | work + ordered posts |
| POST | /v1/works | A | `{kind, title, descr?, postSlugs?}` |
| PATCH/DELETE | /v1/works/:slug | A | owner |
| PUT/DELETE | /v1/works/:slug/items/:postSlug | A | owner, own posts only |
| GET/POST | /v1/collections | A | list (with first titles) / create `{name}` |
| PUT/DELETE | /v1/collections/:id/items/:slug | A | |
| DELETE | /v1/collections/:id | A | |
| GET | /v1/me/liked | A | liked posts, newest first |

### Payments
| POST | /v1/billing/patron/checkout | A | subscription via `price_data` (USD 400 / month, product "word² Patron") |
| POST | /v1/billing/portal | A | Stripe customer portal URL |
| POST | /stripe/webhook | P (signed) | raw body; handles `checkout.session.completed`, `customer.subscription.created|updated|deleted`, `invoice.paid`, `invoice.payment_failed`, `charge.refunded` |
Prices (server constants, `domain/limits.ts`): boost 1 d = 300¢, 3 d = 700¢, 7 d = 1400¢ (weight 1.5);
ad budget min 500¢, max 500 000¢; CPM text 400¢, video 900¢. Success/cancel URLs → `PUBLIC_ORIGIN/?paid=...`.
If `STRIPE_SECRET_KEY` is missing, payment routes return `503 payments_unconfigured` (the UI shows a calm note).

### Ads portal
| GET | /v1/ads/me | A | advertiser profile or null |
| PUT | /v1/ads/me | A | create/update `{name, website, contactEmail}` |
| GET | /v1/ads/campaigns | A | own campaigns with stats |
| POST | /v1/ads/campaigns | A | `{kind, title, body, cta, url, videoUrl?, tags, budgetCents, startsAt?, endsAt?}` → draft |
| PATCH | /v1/ads/campaigns/:id | A | editable while draft/rejected |
| POST | /v1/ads/campaigns/:id/checkout | A | → `{url}`; status `pending_payment` |
| POST | /v1/ads/campaigns/:id/pause, /resume | A | active ↔ paused |
| GET | /v1/ads/campaigns/:id/stats | A | daily impressions/clicks/spend (30 d) |
| POST | /v1/ads/events | O | `[{campaignId, kind:'click'|'hide'}]` (impressions are logged server-side when served) |

### Admin (mounted at /v1/admin; M unless marked X)
| GET | /overview | M | numbers listed in R10.1 + `admin_daily_stats` rows |
| GET | /flags | M | all flags |
| PUT | /flags/:key | X | `{value, reason}`; maintenance writes Firestore `system/status` |
| GET | /users | M | `?q=&status=&role=&cursor=` |
| GET | /users/:id | M | user + restrictions + reports + recent posts + payments + audit |
| POST | /users/:id/restrict | M | `{kind, hours?|until?, reason}` (moderator max 720 h) |
| POST | /restrictions/:id/lift | M | `{reason}` |
| POST | /users/:id/status | X | `{status:'active'|'suspended'|'banned', until?, reason}`; ban revokes refresh tokens |
| POST | /users/:id/role | X | `{role, reason}`; sets custom claim |
| GET | /posts | M | `?q=&status=&boosted=&cursor=` |
| POST | /posts/:slug/status | M | `{status:'published'|'hidden'|'removed', reason}` |
| POST | /posts/:slug/boost | M | `{weight, hours, reason}` |
| DELETE | /boosts/:id | M | `{reason}` cancel |
| GET | /reports | M | `?status=open` |
| POST | /reports/:id/resolve | M | `{status:'actioned'|'dismissed', note}` |
| GET | /ads | M | `?status=pending_review` |
| POST | /ads/:id/review | M | `{approve:boolean, note}` |
| GET/PUT | /dailies | X | bank rows + next 30 days schedule; `PUT` upserts bank items / schedule rows |
| GET | /audit | M | `?actor=&action=&target=&cursor=` |
| GET | /payments | X | recent payments |
Every write: one transaction = change + `audit_log` row.

### Internal
| POST | /v1/internal/cron/hourly | OIDC | see R11.2 |
| POST | /v1/internal/cron/daily | OIDC | see R11.2 |
Verify the Google-signed OIDC token (`google-auth-library` `verifyIdToken`, audience = `CRON_AUDIENCE`).

### Share links (SSR)
| GET | /p/:slug, /u/:handle, /w/:slug | P | fetch `${PUBLIC_ORIGIN}/index.html` (cache 5 min in memory), inject meta |
| GET | /og/:type/:id.png | P | 1200×630 card via `@resvg/resvg-js` from an SVG template (title, byline, post colours), cache 1 day |
Inject before `</head>`: `<title>`, `og:title`, `og:description` (first 160 chars of page 1, plainText),
`og:image` → `/og/p/{slug}.png`, `og:url`, `twitter:card=summary_large_image`, and
`<script>window.__ROUTE__={type,id}</script>`. Private/removed: title "A piece on word²", description
"This piece is private.", no text.

## 3. Firestore documents (server-written, client-read)
- `system/status` `{mode, message, until, features, updatedAt}` — public read.
- `notify/{firebaseUid}` `{inbox, games, requests, notifications, updatedAt}` — read by owner only.
  Recompute counts after any write that changes them (send, game line, follow request, notification).

## 4. Seed (`npm run seed`)
Reads `db/seed/seed.json` (exported from the prototype: users, posts, stitches, works, dailies bank, ads).
Idempotent by natural keys (`handle`, post `seed_key` in `meta`/slug = prototype id lowercased padded to 8).
Seed users: `is_seed = true`, no firebase uid. Posts get `created_at = now() - ageH`. Daily seed posts get
`daily_day` computed exactly like the prototype (today minus back-days for their bank index).
House-ad advertiser "word² house ads" owns the prototype ads (status active, budget 10 000 000¢).

## 5. Deploy (`docs/DEPLOY.md`)
- Cloud SQL: `word2-pg`, POSTGRES_15, `db-f1-micro`, `us-central1`, db `word2`, user `word2app`
  (password in Secret Manager `DB_PASSWORD`).
- Service account `word2-api@word2-social.iam.gserviceaccount.com` with `roles/cloudsql.client`,
  `roles/secretmanager.secretAccessor`, `roles/datastore.user`, `roles/firebaseauth.admin`.
- `gcloud run deploy word2-api --source server --region us-central1 --service-account ... --add-cloudsql-instances word2-social:us-central1:word2-pg --set-secrets DB_PASSWORD=DB_PASSWORD:latest,... --set-env-vars ... --allow-unauthenticated --min-instances 0 --max-instances 10 --memory 512Mi`
- Cloud Scheduler jobs `word2-hourly` (`0 * * * *`) and `word2-daily` (`15 3 * * *`) with OIDC.
- Firebase Hosting rewrites (see `firebase.json`).
