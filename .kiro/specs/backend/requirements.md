# Requirements — word² backend (Cloud Run + Cloud SQL + Firebase)

Each requirement is testable. "The system" = the `word2-api` service plus its database.

## R1 Accounts
1. WHEN a signed-in Firebase user calls `POST /v1/me/session` THE system SHALL create the user row on first call
   (handle derived from the display name, made unique), a `user_settings` row and a default "Saved" collection,
   and return `{ me, settings, followingIds, unread }`.
2. IF the user's status is `banned` or `deleted` THEN the system SHALL return `403 restricted`.
3. WHEN `ADMIN_BOOTSTRAP_UIDS` contains the caller's uid THE system SHALL set `role = admin` on session.
4. Users can edit name, handle (unique, `^[a-z0-9._]{2,30}$`), bio, avatar, `isPrivate`.
5. WHEN a private account turns public THE system SHALL approve all pending follow requests.

## R2 Reading & ranking
1. `GET /v1/feed?mode=grain|jolt` SHALL return ranked posts the viewer may see, never repeating posts already
   sent in the same session (`session` id param, server keeps a short-lived seen-set or the client sends `seen`).
2. Ranking SHALL reproduce the prototype formula (`domain/rank.ts`), plus `+ ranking.boostScale * boost_weight`.
3. Every 5–8 posts, for non-Patrons, the system SHALL insert one eligible active ad, never two in a row, matching
   viewer tag affinity when possible. Impressions are logged; a campaign that has spent its budget becomes `exhausted`.
4. Signals (`like`, `finish`, `turn`, `linger`, `skip`, `stitch_follow`) SHALL update `user_tag_weights` with the
   prototype `learn()` rule (per-tag delta = amount / √tagCount, floor −2, cap 3).

## R3 Writing
1. `POST /v1/posts` SHALL validate: title 1–80, ≥ 40 chars of body, 1–10 tags, `typedRatio ≥ 0.85`, patron-only image.
2. SHALL paginate the body server-side with the prototype algorithm.
3. Stitch: IF `parentSlug` given THEN the parent must be visible to the writer and `stitch_open` true; set
   `parent_id`, `root_id`, `depth`; notify the parent's author.
4. Daily: IF `daily.kind` given THEN it applies to *today*, and the body must pass that daily's rule, else `422 rule`.
5. Work: a post can join one of the writer's works or start a new series/collection.
6. Replay ops are stored only when `replay = true`.
7. Restricted writers (`post`/`all`) get `403 restricted` with `until`.

## R4 Social
1. Follow a public account → `active`; a private account → `pending` + notification; approve/decline endpoints.
2. Likes are idempotent and counted by trigger. Sends go only to friends (mutual follows) and appear in their inbox.
3. Stories expire after 24 h unless highlighted. Story rings show unseen stories of people you follow.

## R5 Dailies
1. `GET /v1/dailies/today?tz=` SHALL return the four items for the viewer's local day: scheduled row if any,
   else rotation over active `daily_bank` items by day number.
2. Each item includes the count of visible pieces and the viewer's own piece slug if any.

## R6 Story games
1. Create with a partner the creator follows (active), title, length ∈ {12, 24, 40}, blind flag, opening line.
2. Lines SHALL pass `checkGameLine`; only the player whose turn it is may add; turn alternates.
3. At `line_count = length` status becomes `finished`; either player may extend by 12 or post.
4. Posting creates a published post with both authors (`post_coauthors`), sets `game_id`, status `posted`.
5. Blind and unfinished: `GET` returns `text: null` for all but the last line.
6. Notifications SHALL never include line text.

## R7 Share links
1. `GET /p/:slug`, `/u/:handle`, `/w/:slug` SHALL return the web app HTML with `<title>`, `og:*`, `twitter:*`
   meta filled (private/removed → neutral meta), cached `public, max-age=300`.

## R8 Payments (Stripe)
1. Patron: Checkout subscription session; webhook keeps `subscriptions` and `users.patron_until` in sync; portal link.
2. Boost: Checkout one-time payment for N ∈ {1, 3, 7} days at server-side price; webhook creates `post_boosts`.
3. Ad budget: Checkout one-time payment; webhook moves campaign `pending_payment → pending_review` and adds budget.
4. Webhook signature verified; each event processed once.

## R9 Ads portal
1. A signed-in user can create one advertiser profile and many campaigns (text or video), edit drafts, pay,
   pause/resume approved campaigns and read stats (impressions, clicks, CTR, spend by day).

## R10 Devops / admin
1. Overview: users, DAU (distinct signal users today), posts today, likes today, revenue (30 d), open reports,
   pending ads, active games, DB latency, app version, instance uptime, recent errors count.
2. Maintenance: mode `off | read_only | full`, message, optional `until` (auto-off by cron). Mirrored to
   Firestore `system/status` for the realtime banner.
3. Feature flags (games, stitches, dailies, stories, ads, boosts, signups) and ranking knobs, editable.
4. Users: search, view, restrict (kind + duration or until), lift, suspend until, ban, unban, change role (admin).
5. Posts: search, hide, remove, restore, boost (weight 0.5–5, hours), cancel boost.
6. Reports queue: resolve (dismiss / actioned) with note.
7. Ads review: approve / reject with note; approved + paid → `active` at `starts_at`.
8. Dailies: edit bank, schedule specific days.
9. Audit log: paged, filterable by actor / target / action.

## R11 Ops
1. `/healthz` (no DB) and `/readyz` (DB ping ≤ 1 s).
2. Cron (OIDC-authenticated): hourly — expire stories, end/clean boosts, auto-lift restrictions, auto-end
   suspensions, end maintenance past `until`, pace ads; daily — refresh `tag_stats`, create next month's
   partitions for `signals` and `ad_events`.
3. Structured logs with request id, user id (uuid only, no email), route, latency, status.
