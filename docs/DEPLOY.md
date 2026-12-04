# Deploying word²

Project `word2-social`, region `us-central1`. Nothing here is automated: run the steps yourself, top to bottom the first time,
then only the "Every release" section afterwards.

## 0. Prerequisites
- `gcloud` and `firebase` CLIs signed in to the project (`gcloud config set project word2-social`).
- Node 22 locally for the migrate and seed scripts.
- APIs enabled: Cloud Run, Cloud SQL Admin, Secret Manager, Cloud Scheduler, Firestore, Firebase Auth, Cloud Build, Artifact Registry.

## 1. Cloud SQL (once)
```
gcloud sql instances create word2-pg --database-version=POSTGRES_15 --tier=db-f1-micro --region=us-central1
gcloud sql databases create word2 --instance=word2-pg
gcloud sql users create word2app --instance=word2-pg --password="<generate one, do not reuse>"
```
Connection name: `word2-social:us-central1:word2-pg`.

## 2. Secrets (once)
Values never go in files or the repo. Create each secret and paste the value when prompted.
```
printf '<db password>'            | gcloud secrets create DB_PASSWORD --data-file=-
printf 'sk_test_...'              | gcloud secrets create STRIPE_SECRET_KEY --data-file=-
printf 'whsec_...'                | gcloud secrets create STRIPE_WEBHOOK_SECRET --data-file=-
```
Stripe stays in **test mode** until launch. Leave the two Stripe secrets out and every payment route answers
`503 payments_unconfigured`, which the web app shows as a calm note.

## 3. Service account (once)
```
gcloud iam service-accounts create word2-api
SA=word2-api@word2-social.iam.gserviceaccount.com
for r in roles/cloudsql.client roles/secretmanager.secretAccessor roles/datastore.user roles/firebaseauth.admin; do
  gcloud projects add-iam-policy-binding word2-social --member="serviceAccount:$SA" --role="$r"
done
```

## 4. Database schema and demo data
Migrations live in `db/migrations`. The container is built from `server/` only, so the files are copied to `server/migrations`
by `npm --prefix server run sync-migrations` (the build and deploy steps below do it for you).

Run against the real database from your machine with the Cloud SQL connector and your own credentials
(`gcloud auth application-default login` first):
```
export INSTANCE_CONNECTION_NAME=word2-social:us-central1:word2-pg DB_USER=word2app DB_NAME=word2 DB_PASSWORD="<the password>"
npm --prefix server run migrate
npm --prefix server run seed        # demo writers, pieces, stitches, works, dailies bank, house ads. Safe to run again.
```
`DATABASE_URL=postgres://...` works instead of the four variables (for example through a local proxy).

## 5. API on Cloud Run
```
npm --prefix server run sync-migrations
gcloud run deploy word2-api --source server --region us-central1 \
  --service-account word2-api@word2-social.iam.gserviceaccount.com \
  --add-cloudsql-instances word2-social:us-central1:word2-pg \
  --set-secrets DB_PASSWORD=DB_PASSWORD:latest,STRIPE_SECRET_KEY=STRIPE_SECRET_KEY:latest,STRIPE_WEBHOOK_SECRET=STRIPE_WEBHOOK_SECRET:latest \
  --set-env-vars NODE_ENV=production,INSTANCE_CONNECTION_NAME=word2-social:us-central1:word2-pg,DB_USER=word2app,DB_NAME=word2,FIREBASE_PROJECT_ID=word2-social,PUBLIC_ORIGIN=https://word2-social.web.app,ADMIN_BOOTSTRAP_UIDS=<your firebase uid> \
  --allow-unauthenticated --min-instances 0 --max-instances 10 --memory 512Mi
```
- `ADMIN_BOOTSTRAP_UIDS` is a comma list of Firebase uids. Each becomes `admin` the first time that person signs in.
- `APP_VERSION` is optional; it defaults to the Cloud Run revision name and shows in `/healthz` and the console.
- Without the Stripe secrets, drop the matching entries from `--set-secrets`.

Take the service URL from the output (`https://word2-api-xxxxx-uc.a.run.app`). You need it twice below.
Then set the cron settings (second deploy of config only, no rebuild):
```
gcloud run services update word2-api --region us-central1 \
  --update-env-vars CRON_AUDIENCE=<service url>,CRON_SERVICE_ACCOUNT=word2-cron@word2-social.iam.gserviceaccount.com
```

## 6. Scheduler (once)
Cloud Scheduler calls the service directly with a Google-signed OIDC token. The app verifies audience and service account.
```
gcloud iam service-accounts create word2-cron
gcloud scheduler jobs create http word2-hourly --location us-central1 --schedule "0 * * * *" --http-method POST \
  --uri "<service url>/v1/internal/cron/hourly" \
  --oidc-service-account-email word2-cron@word2-social.iam.gserviceaccount.com --oidc-token-audience "<service url>"
gcloud scheduler jobs create http word2-daily --location us-central1 --schedule "15 3 * * *" --http-method POST \
  --uri "<service url>/v1/internal/cron/daily" \
  --oidc-service-account-email word2-cron@word2-social.iam.gserviceaccount.com --oidc-token-audience "<service url>"
```
Hourly: expire stories, clean old admin boosts, lift expired restrictions, end suspensions, end maintenance past its `until`, pace ads.
Daily: refresh `tag_stats`, create next months' partitions for `signals` and `ad_events`.

## 7. Firebase (hosting, rules)
From the repo root:
```
firebase deploy --only hosting,firestore:rules,storage
```
Hosting rewrites `/v1/**`, `/p/**`, `/u/**`, `/w/**`, `/og/**` and `/stripe/webhook` to the `word2-api` service (see `firebase.json`).
Enable Google and Email-link sign-in under Authentication, and add `word2-social.web.app` to the authorised domains.

## 8. Stripe (test mode)
Dashboard, Developers, Webhooks, add endpoint `https://word2-social.web.app/stripe/webhook` with events
`checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`,
`invoice.paid`, `invoice.payment_failed`, `charge.refunded`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`.
Local testing: `stripe listen --forward-to localhost:8080/stripe/webhook`.

## 9. Smoke test
```
SMOKE_BASE_URL=https://word2-social.web.app npm --prefix server run smoke
```
Checks `/healthz`, `/v1/status`, `/v1/dailies/today`, `/v1/explore` and a share link's `og:title`. Exits non-zero on any failure.

## Every release
```
npm --prefix server install && npm --prefix server run build && npm --prefix server test
npm --prefix server run sync-migrations
# schema change? run `npm --prefix server run migrate` BEFORE the new revision takes traffic (migrations are additive)
gcloud run deploy word2-api --source server --region us-central1      # keeps the settings from the first deploy
firebase deploy --only hosting                                          # only if web/public changed
SMOKE_BASE_URL=https://word2-social.web.app npm --prefix server run smoke
```
Never edit an applied migration. Add `db/migrations/NNNN_name.sql`.

## Local development
```
export DATABASE_URL=postgres://user:pass@localhost:5432/word2   # or the Cloud SQL variables above (connector, ADC)
export FIREBASE_PROJECT_ID=word2-social ADMIN_BOOTSTRAP_UIDS=<uid>
npm --prefix server run migrate && npm --prefix server run seed
npm --prefix server run dev          # http://localhost:8080
```
Needs `gcloud auth application-default login` so `firebase-admin` can verify tokens. CORS allows `http://localhost:*` outside production.
