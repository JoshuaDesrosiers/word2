<p align="center">
  <img src="web/public/icon-512.png" width="96" alt="w² mark">
</p>

<h1 align="center">word²</h1>
<p align="center"><i>Human writing, read slowly.</i></p>

<p align="center">
  <a href="https://word2-social.web.app"><b>Live app</b></a> ·
  <a href="docs/demo/word2-trailer.mp4">Trailer</a> ·
  <a href="#built-with-kiro">How Kiro built it</a> ·
  <a href="#the-house-rules">House rules</a>
</p>

---

People are more connected than ever and more afraid of each other than ever. Feeds reward the hottest take, and comment sections turn every disagreement into a fight.

Literature has always worked the other way. A story puts you inside someone else's head for a few minutes, and you come out understanding them a little better. **word²** is a social network built around that: a place to read and write short human pieces where the only reactions are reading, liking and passing a piece on.

**Kiroween 2026 · Frankenstein category.** word² is stitched together from parts that don't usually share a body: a single-file vanilla-JS prototype, a Fastify + PostgreSQL API, Firebase Auth/Hosting/Firestore/Storage, Cloud Run, Stripe, and a Capacitor Android shell, all brought to life with Kiro.

## The house rules

These are product rules, and they are **enforced on the server**, not only hidden in the UI (`.kiro/steering/product.md`).

| Rule | How it's enforced |
|---|---|
| **Likes only. No comments, replies or DMs.** | There is no comment, reply or message endpoint anywhere in the API. Sending a piece to a friend puts it in their inbox, nothing more. |
| **Human writing only. No AI writing.** | The editor reports typed versus pasted characters. The API rejects a piece whose typed ratio is under 85% or that contains a single paste over 140 characters. There are no AI generation features. |
| **Story games are not chat.** | Two people write one story, one sentence per turn. The server refuses chat markers outside quoted dialogue ("lol", "your turn", texting shorthand), more than one sentence, links, @names and emoji. Notifications never quote a line. Blind mode hides the story until it ends. |
| **Private means private.** | One SQL function, `can_see_post`, is applied on every read path: feed, profile, search, dailies, stitches, share links, inbox and games. Share links to private pieces render a neutral page and are marked `noindex`. |
| **Ads are human, labelled and rare.** | Ads are marked *promoted*, appear every 5 to 8 pieces, never twice in a row, and never for Patrons. Every campaign is reviewed by a moderator before it runs. |
| **No tracking for ads.** | Ads are targeted by the tags you read, nothing personal. No pixels, no retargeting. |
| **Every moderator action leaves a trace.** | Restricting, suspending, hiding, boosting and maintenance changes all require a reason and write an `audit_log` row. |

## What you can do

- **Today**: four daily constraints shared by everyone: a prompt, a word you must use, a letter every sentence starts with, and an exact word count. Pull past the end to fall into the feed.
- **Feed**: paged pieces ranked by your taste, likes, freshness and follows. *Jolt* flips your taste for a session so you read against your own grain.
- **Stitches**: leave a piece open and other writers sew the next piece onto it, growing a tree of perspectives on one starting point.
- **Story games**: async, one sentence each, then post it together as a co-authored piece.
- **Series and collections**, drafts, a notes-style editor, keystroke replay ("watch it written"), read-aloud, reading settings and Living color.
- **Private accounts** with follow requests, chosen handles with redirects, share links with generated preview cards, tag pages and a sitemap.
- **Patron** subscription, **paid boosts** and a **self-serve ads portal** (`/ads`) through Stripe.
- **Devops console** (`/devops`): live health, maintenance and read-only modes, feature flags, restrict users for a set time, suspend or ban, hide or boost posts, report queue, ad review, daily schedule, audit log, payments, and a one-click purge of demo content.
- **Android app** (Capacitor) with native Google sign-in, notifications for game turns and follows, and app links.

## Built with Kiro

The `.kiro/` folder is the source of truth that Kiro worked from. It is committed in full.

**Steering** (`.kiro/steering/`) holds the project's constitution, loaded into every Kiro session:
- `product.md`: the house rules above, the full feature list, the tone of copy.
- `tech.md`: the Google Cloud and Firebase split, the server stack, migrations and config.
- `api.md`, `security.md`, `structure.md`, `testing.md`: API conventions, the security model, file layout, test expectations.
- `mobile.md`: rules for the Android shell, scoped by `fileMatch` so it loads only for mobile files.

**Spec-driven development** (`.kiro/specs/`):
- **`backend/`**: requirements, design and **19 tasks**. Kiro built the whole API from it: Fastify 5 + TypeScript, Postgres access with no ORM, every route, privacy enforced in SQL, Stripe Checkout and webhooks, the admin API with audit logging, cron jobs, the share-link pages and preview cards, the seed loader and tests.
- **`android/`**: requirements, design and **6 tasks**. Kiro built the Capacitor Android port: native Google sign-in, notification channels and permission flow, app links, the push-token API and server-side delivery, and a working debug APK.

**Headless Kiro CLI.** Both specs were run with `kiro-cli chat --no-interactive --trust-workspace`. The prompt pointed Kiro at a spec, told it to tick tasks as it finished them and to keep the type check passing and the APK building. Kiro reported back what it did and where it deviated. We then reviewed its work against the spec and fixed what the review found, for example push registration on every launch and the order of permission prompts.

**The Frankenstein part.** The prototype began as one HTML file with demo data. Kiro's backend was grafted under it without changing its look: the prototype's own functions are wrapped by a thin data layer (`web/public/app-net.js`), so the original UI code still runs, now on live data.

## Architecture

```
web/public/        the app (vanilla JS, one page) + /devops + /ads, served by Firebase Hosting
server/            Fastify API on Cloud Run: routes, services, SQL queries, cron, share-link SSR
db/migrations/     plain SQL migrations (PostgreSQL 15 on Cloud SQL)
mobile/            Capacitor Android shell around web/public
.kiro/             steering + specs that Kiro built from
docs/              API reference, deploy guide, runbook, demo media
index.html         the original single-file prototype, kept as the reference
```

Firebase Auth signs people in, and the API verifies their ID tokens. Firestore carries only realtime nudges (unread counts, the maintenance banner), never content. Hosting rewrites `/v1`, `/p`, `/u`, `/w`, `/t` and `/sitemap.xml` to Cloud Run, so every piece, profile, work and tag has a real, crawlable, shareable URL.

## Run it

See `docs/DEPLOY.md` for the full Google Cloud setup and `mobile/README.md` for Android.

```bash
# API (needs PostgreSQL 15)
cd server && npm ci
export DATABASE_URL=postgres://user:pass@localhost:5432/word2
npm run migrate && npm run seed
npm run dev

# web: serve web/public and set window.W2_API_BASE to the API origin, or deploy with Firebase Hosting

# Android
cd mobile && npm ci && npm run build
cd android && ./gradlew assembleDebug
```

## A note on the demo content

The pieces, writers and ads you see in the live demo are **sample content generated for the prototype**, so the app isn't empty for judges. That is the one exception to the no-AI-writing rule, and it is marked as such in the database (`is_seed`). The devops console has a dry-run and a one-click purge that removes all of it before real launch, keeping any real writing that grew from it.

## License

Code: **GNU AGPL v3.0** (see `LICENSE`). If you run a modified version as a service, you must share its source.
Name and marks: **word²** and the **w²** mark are not covered by the license (see `TRADEMARKS.md`).
