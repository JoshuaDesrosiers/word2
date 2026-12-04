# word² runbook

Console: `https://word2-social.web.app/devops` (moderators and admins; sign in again if it says the session is too old, staff
tokens must be under 12 hours old). Everything below can also be done with the admin API (`docs/API.md`, paths under `/v1/admin`).
Every staff write needs a reason and lands in the audit log (`/v1/admin/audit`).

## Health at a glance
- `GET /healthz` answers without the database. `GET /readyz` pings it (1 s limit). Put the Cloud Monitoring uptime check on `/healthz`.
- Console overview: DB latency, uptime, 5xx count over the last hour (per instance), open reports, pending ads.
- Logs: Cloud Logging, `resource.type="cloud_run_revision"`, `resource.labels.service_name="word2-api"`.
  Each request logs `reqId`, `userId` (uuid only, never email), `route`, `status`, `latencyMs`.
  Errors: `severity>=ERROR`. Find one request with `jsonPayload.reqId="<id>"` (clients can send `X-Request-Id`).

## Maintenance on and off
Modes: `off`, `read_only` (reads work, writes answer `503 maintenance`, admins excepted, sign-in still works), `full`
(everything answers 503 except `/healthz`, `/readyz`, `/v1/status`, `/v1/admin/**`, `/v1/internal/**` and the Stripe webhook).
- Console: Maintenance card, choose mode, message and optional end time, give a reason.
- API (admin token):
  `PUT /v1/admin/flags/maintenance` with `{"value":{"mode":"read_only","message":"Back at 14:00.","until":"2026-12-01T14:00:00Z"},"reason":"schema change"}`.
  Turn off with `{"value":{"mode":"off"},"reason":"done"}`.
- With `until` set, the hourly job switches it off by itself. Change takes effect on other instances within 10 s.
- The banner reads Firestore `system/status`, written by the same call. If the banner disagrees with reality, re-save the flag.
- If the admin API itself is unreachable, set it in SQL, then wait 10 s:
  `UPDATE system_flags SET value = '{"on":true,"readOnly":true,"message":"","until":null}' WHERE key='maintenance';`

## Features and ranking knobs
`PUT /v1/admin/flags/features` with e.g. `{"value":{"games":false},"reason":"..."}` (keys: games, stitches, dailies, stories, ads, boosts,
signups). `PUT /v1/admin/flags/ranking` for `affinity, likes, fresh, follow, boostScale, adGapMin, adGapMax`. Both merge into the stored value.

## Restrict, suspend or ban a user
1. Console, Users, find the person (handle, name or email), open them.
2. **Restrict** (moderators and admins): pick the kind (`post`, `like`, `follow`, `send`, `game`, `story`, `all`) and a duration.
   Moderators are limited to 30 days. The person gets `403 restricted` with the end time on that kind of write and a calm notice.
   Lift early with **Lift** (reason required). Expired restrictions are lifted by the hourly job.
3. **Suspend** or **ban** (admins): suspension blocks all writes until the end time (or until reinstated). A ban also revokes their
   refresh tokens, and the API refuses their sessions. **Reinstate** reverses either.
4. Roles: admins only (`POST /v1/admin/users/:id/role`). Nobody can change their own role or status.
Hide or remove a piece: Posts, `hidden` (reversible, author still sees it) or `removed`, then restore with `published`.

## Reports, ads, dailies
- Reports queue: open the reported piece (excerpt shown), act on the piece or user first, then resolve with `actioned` or `dismissed` and a note.
- Ads: Ads queue shows campaigns in `pending_review` (paid). Approve (goes `active`, or `approved` until its start date) or reject with a
  note the advertiser sees. A rejected campaign that was paid is not refunded automatically: refund it in the Stripe dashboard;
  the `charge.refunded` webhook then pauses it.
- Dailies: admins edit the bank and schedule specific days (`PUT /v1/admin/dailies`). With no schedule row the day rotates through the active bank.

## Roll back a deploy
```
gcloud run revisions list --service word2-api --region us-central1
gcloud run services update-traffic word2-api --region us-central1 --to-revisions <previous-revision>=100
```
Migrations are additive and never edited, so an older revision keeps working with a newer schema. If a migration itself was bad,
add a new migration that fixes forward; do not edit or delete an applied one.
Hosting rollback: Firebase console, Hosting, Release history, Roll back.

## Rotate keys
- **Database password**: `gcloud sql users set-password word2app --instance word2-pg --password "<new>"`, then
  `printf '<new>' | gcloud secrets versions add DB_PASSWORD --data-file=-`, then redeploy or
  `gcloud run services update word2-api --region us-central1 --update-env-vars ROTATED=$(date +%s)` so new instances read `latest`.
- **Stripe secret key**: create a new restricted key in the dashboard, `gcloud secrets versions add STRIPE_SECRET_KEY`, redeploy, delete the old key.
- **Stripe webhook secret**: roll the signing secret in the dashboard (it keeps the old one valid for a while), add a new version to
  `STRIPE_WEBHOOK_SECRET`, redeploy.
- **Cron**: the OIDC audience is the service URL; if the service is recreated with a new URL, update `CRON_AUDIENCE` and the two scheduler jobs.
- **Admin bootstrap**: `ADMIN_BOOTSTRAP_UIDS` only matters at sign-in. Remove a uid after the person has been given the role in the console.
- The Firebase web config in `web/public/api.js` is public by design and is not a secret.

## Incidents: first five minutes
1. Check `/healthz` and `/readyz`, then the last deploy time. If it was recent, roll back first and investigate after.
2. Database trouble: check Cloud SQL CPU, connections and storage. `db-f1-micro` has a low connection ceiling; the pool is 10 per instance,
   so 10 instances can exhaust it. Lower `--max-instances` or move up a tier.
3. Put the site in `read_only` while you work if writes are failing or data looks wrong.
4. Payments: Stripe dashboard, Webhooks, look for failed deliveries. Failed events are retried by Stripe, and the handler is idempotent
   (event ids are recorded in `stripe_events`; an event with `error` set and no `processed_at` was not applied and will be retried).
5. Write down what happened in the audit log reason when you change a flag.

## Things to know
- **Rate limits** are in memory per instance. With several instances a determined client gets a multiple of the limit. If abuse needs a hard
  cap, replace `plugins/ratelimit.ts` with a shared store (Memorystore for Redis) keeping the same group names.
- **Feed session state** (the seen set and ad pacing) is in memory per instance. A request that lands on another instance may repeat a piece;
  clients can send `seen=slug,slug` to prevent that.
- **Partitions**: `signals` and `ad_events` are partitioned by month. The daily job creates the next two months. Rows from the current and
  earlier months sit in the `_default` partition, which is fine at this size.
- **Account deletion** (`DELETE /v1/me`) anonymises the account and hides its pieces. It does not cancel a Stripe subscription: cancel it in the
  dashboard if the person asks.
- **Uploads** are checked by Storage rules (owner, type, size) and the API only accepts URLs from this bucket under the caller's own folder.
- **Seed data** (`npm --prefix server run seed`) only ever touches users flagged `is_seed`, and refuses to overwrite a real account's handle.
