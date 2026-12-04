-- word² · core schema (PostgreSQL 15+ on Cloud SQL)
-- Conventions
--   * ids: uuid (gen_random_uuid) internally; posts and users also carry a short public slug/handle for share links
--   * every user-facing row has created_at; mutable rows have updated_at (trigger below)
--   * soft delete with deleted_at where a moderator may need to restore
--   * counts that the feed reads constantly (likes, followers) are denormalised and kept by triggers
--   * nothing here stores secrets; Stripe ids are references only

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid
CREATE EXTENSION IF NOT EXISTS citext;     -- case-insensitive handles / emails
CREATE EXTENSION IF NOT EXISTS pg_trgm;    -- search on titles, names, tags

-- ───────────────────────────── enums ─────────────────────────────
CREATE TYPE user_role        AS ENUM ('user', 'moderator', 'admin');
CREATE TYPE user_status      AS ENUM ('active', 'restricted', 'suspended', 'banned', 'deleted');
CREATE TYPE follow_status    AS ENUM ('active', 'pending');
CREATE TYPE post_status      AS ENUM ('published', 'hidden', 'removed');
CREATE TYPE daily_kind       AS ENUM ('prompt', 'word', 'letter', 'number');
CREATE TYPE work_kind        AS ENUM ('series', 'collection');
CREATE TYPE game_status      AS ENUM ('active', 'finished', 'posted', 'abandoned');
CREATE TYPE story_tone       AS ENUM ('ink', 'ash', 'paper');
CREATE TYPE signal_kind      AS ENUM ('like', 'unlike', 'finish', 'turn', 'linger', 'skip', 'stitch_follow', 'jolt');
CREATE TYPE restriction_kind AS ENUM ('post', 'like', 'follow', 'send', 'game', 'story', 'all');
CREATE TYPE report_status    AS ENUM ('open', 'actioned', 'dismissed');
CREATE TYPE boost_source     AS ENUM ('admin', 'paid');
CREATE TYPE ad_kind          AS ENUM ('text', 'video');
CREATE TYPE ad_status        AS ENUM ('draft', 'pending_payment', 'pending_review', 'approved', 'rejected', 'active', 'paused', 'exhausted', 'ended');
CREATE TYPE ad_event_kind    AS ENUM ('impression', 'click', 'hide');
CREATE TYPE payment_kind     AS ENUM ('patron', 'ad_budget', 'boost');
CREATE TYPE payment_status   AS ENUM ('pending', 'succeeded', 'failed', 'refunded', 'canceled');
CREATE TYPE notify_kind      AS ENUM ('follow', 'follow_request', 'follow_approved', 'like', 'send', 'stitch', 'game_invite', 'game_turn', 'game_finished', 'moderation', 'ad_review', 'system');

-- ───────────────────────────── helpers ─────────────────────────────
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- short public ids for share links, e.g. /p/k3J9xQ2a
CREATE OR REPLACE FUNCTION short_id(n int DEFAULT 8) RETURNS text LANGUAGE plpgsql AS $$
DECLARE chars text := '23456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ'; out text := ''; i int;
BEGIN
  FOR i IN 1..n LOOP out := out || substr(chars, 1 + floor(random() * length(chars))::int, 1); END LOOP;
  RETURN out;
END $$;

-- ───────────────────────────── users ─────────────────────────────
CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firebase_uid     text UNIQUE,                       -- null for seeded demo writers
  email            citext UNIQUE,
  handle           citext NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9._]{2,30}$'),
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  bio              text NOT NULL DEFAULT '' CHECK (char_length(bio) <= 300),
  avatar_url       text,
  is_private       boolean NOT NULL DEFAULT false,
  is_seed          boolean NOT NULL DEFAULT false,    -- demo writers shipped with the app
  role             user_role NOT NULL DEFAULT 'user',
  status           user_status NOT NULL DEFAULT 'active',
  status_until     timestamptz,                       -- suspensions end on their own
  status_reason    text,
  patron_until     timestamptz,                       -- set by Stripe webhook; patron if > now()
  stripe_customer_id text UNIQUE,
  follower_count   int NOT NULL DEFAULT 0,
  following_count  int NOT NULL DEFAULT 0,
  post_count       int NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz,
  deleted_at       timestamptz
);
CREATE INDEX users_name_trgm   ON users USING gin (name gin_trgm_ops);
CREATE INDEX users_handle_trgm ON users USING gin ((handle::text) gin_trgm_ops);
CREATE INDEX users_status      ON users (status) WHERE status <> 'active';
CREATE TRIGGER users_touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- reading preferences, taste and the per-device colour seed live here (one row per user)
CREATE TABLE user_settings (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  prefs       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- theme, ts, font, lh, drop, justify, living, grain, reduce, rate, voice, vidAuto, soundOn
  color_seed  text NOT NULL DEFAULT substr(md5(random()::text), 1, 8),   -- 'auto' post colours differ per reader
  coached     boolean NOT NULL DEFAULT false,
  finished    int NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER user_settings_touch BEFORE UPDATE ON user_settings FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- tag affinity that drives ranking (the "taste map")
CREATE TABLE user_tag_weights (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tag        citext NOT NULL,
  weight     real NOT NULL DEFAULT 0 CHECK (weight BETWEEN -3 AND 3),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tag)
);

-- every ranking signal, append-only; monthly partitions keep it cheap to prune
CREATE TABLE signals (
  id         bigserial,
  user_id    uuid NOT NULL,
  post_id    uuid,
  kind       signal_kind NOT NULL,
  amount     real NOT NULL DEFAULT 0,
  tags       text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE signals_default PARTITION OF signals DEFAULT;
CREATE INDEX signals_user_time ON signals (user_id, created_at DESC);

-- ───────────────────────────── social graph ─────────────────────────────
CREATE TABLE follows (
  follower_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followee_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      follow_status NOT NULL DEFAULT 'active',   -- 'pending' = request to a private account
  created_at  timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  PRIMARY KEY (follower_id, followee_id),
  CHECK (follower_id <> followee_id)
);
CREATE INDEX follows_followee ON follows (followee_id, status);

CREATE TABLE blocks (
  blocker_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id)
);

CREATE OR REPLACE FUNCTION follows_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.status = 'active' AND (TG_OP = 'INSERT' OR OLD.status <> 'active') THEN
    UPDATE users SET follower_count = follower_count + 1 WHERE id = NEW.followee_id;
    UPDATE users SET following_count = following_count + 1 WHERE id = NEW.follower_id;
  END IF;
  IF TG_OP = 'DELETE' AND OLD.status = 'active' THEN
    UPDATE users SET follower_count = greatest(0, follower_count - 1) WHERE id = OLD.followee_id;
    UPDATE users SET following_count = greatest(0, following_count - 1) WHERE id = OLD.follower_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER follows_count_t AFTER INSERT OR UPDATE OR DELETE ON follows FOR EACH ROW EXECUTE FUNCTION follows_count();

-- ───────────────────────────── posts ─────────────────────────────
CREATE TABLE posts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug         text NOT NULL UNIQUE DEFAULT short_id(8),   -- share link: /p/{slug}
  author_id    uuid NOT NULL REFERENCES users(id),
  title        text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  body         text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 60000),  -- plain text with light marks: **b**, *i*, '* * *' divider, '---' page break
  pages        text[] NOT NULL,                             -- server-side pagination of body (same algorithm as the client)
  tags         citext[] NOT NULL CHECK (cardinality(tags) BETWEEN 1 AND 10),
  color        jsonb,                                       -- null = auto; "ember" | ... preset; ["hsl(..)", x3] rolled
  image_url    text,                                        -- patrons only (enforced in API)
  caption      text,
  music        jsonb,                                       -- {title, artist, art, preview, url}
  -- stitches: a thread is a tree rooted at root_id
  stitch_open  boolean NOT NULL DEFAULT false,              -- others may sew onto this
  parent_id    uuid REFERENCES posts(id),
  root_id      uuid REFERENCES posts(id),
  depth        int NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 50),
  -- dailies
  daily_kind   daily_kind,
  daily_day    date,
  -- story games
  game_id      uuid,                                        -- FK added after games table
  -- replay ("watch it written") lives in post_hands
  replay       boolean NOT NULL DEFAULT false,
  typed_ratio  real,                                        -- typed / (typed + pasted) at publish
  status       post_status NOT NULL DEFAULT 'published',
  status_reason text,
  like_count   int NOT NULL DEFAULT 0,
  stitch_count int NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  CHECK ((daily_kind IS NULL) = (daily_day IS NULL)),
  CHECK ((parent_id IS NULL) = (root_id IS NULL))
);
CREATE INDEX posts_author_time ON posts (author_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX posts_feed        ON posts (created_at DESC) WHERE status = 'published' AND deleted_at IS NULL;
CREATE INDEX posts_tags        ON posts USING gin (tags);
CREATE INDEX posts_title_trgm  ON posts USING gin (title gin_trgm_ops);
CREATE INDEX posts_parent      ON posts (parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX posts_root        ON posts (root_id) WHERE root_id IS NOT NULL;
CREATE INDEX posts_daily       ON posts (daily_day, daily_kind) WHERE daily_kind IS NOT NULL;
CREATE TRIGGER posts_touch BEFORE UPDATE ON posts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE post_coauthors (                               -- story games post with two bylines
  post_id  uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id  uuid NOT NULL REFERENCES users(id),
  position smallint NOT NULL DEFAULT 1,
  PRIMARY KEY (post_id, user_id)
);
CREATE INDEX post_coauthors_user ON post_coauthors (user_id);

CREATE TABLE post_hands (                                   -- keystroke recording, only when the writer opted in
  post_id  uuid PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  version  smallint NOT NULL DEFAULT 1,
  ops      jsonb NOT NULL,                                  -- [[dtMs, at, del, ins, pasted?], ...]
  typed    int NOT NULL DEFAULT 0,
  pasted   int NOT NULL DEFAULT 0
);

CREATE OR REPLACE FUNCTION posts_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE users SET post_count = post_count + 1 WHERE id = NEW.author_id;
    IF NEW.parent_id IS NOT NULL THEN UPDATE posts SET stitch_count = stitch_count + 1 WHERE id = NEW.parent_id; END IF;
  ELSIF TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
    UPDATE users SET post_count = greatest(0, post_count - 1) WHERE id = NEW.author_id;
    IF NEW.parent_id IS NOT NULL THEN UPDATE posts SET stitch_count = greatest(0, stitch_count - 1) WHERE id = NEW.parent_id; END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER posts_count_t AFTER INSERT OR UPDATE OF deleted_at ON posts FOR EACH ROW EXECUTE FUNCTION posts_count();

CREATE TABLE likes (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id    uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id)
);
CREATE INDEX likes_post ON likes (post_id);
CREATE OR REPLACE FUNCTION likes_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN UPDATE posts SET like_count = like_count + 1 WHERE id = NEW.post_id;
  ELSE UPDATE posts SET like_count = greatest(0, like_count - 1) WHERE id = OLD.post_id; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER likes_count_t AFTER INSERT OR DELETE ON likes FOR EACH ROW EXECUTE FUNCTION likes_count();

-- reader-made shelves ("Saved" etc.)
CREATE TABLE collections (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX collections_user ON collections (user_id);
CREATE TABLE collection_items (
  collection_id uuid NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  post_id       uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  added_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (collection_id, post_id)
);

-- writer-made series (ordered) and collections (loose)
CREATE TABLE works (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug       text NOT NULL UNIQUE DEFAULT short_id(8),
  author_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       work_kind NOT NULL,
  title      text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 60),
  descr      text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX works_author ON works (author_id);
CREATE TABLE work_items (
  work_id  uuid NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  post_id  uuid NOT NULL UNIQUE REFERENCES posts(id) ON DELETE CASCADE,   -- a piece belongs to at most one work
  position int NOT NULL,
  PRIMARY KEY (work_id, post_id)
);

CREATE TABLE drafts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL DEFAULT '',
  body       text NOT NULL DEFAULT '',
  meta       jsonb NOT NULL DEFAULT '{}'::jsonb,   -- parentId, tags, color, work, open, replay, ops, typed, pasted, daily
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drafts_user ON drafts (user_id, updated_at DESC);

-- friend inbox: a piece sent to friends (no messages)
CREATE TABLE sends (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id    uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at    timestamptz,
  UNIQUE (from_id, to_id, post_id)
);
CREATE INDEX sends_to ON sends (to_id, created_at DESC);

-- 24-hour stories and highlights
CREATE TABLE stories (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       text NOT NULL CHECK (char_length(body) BETWEEN 3 AND 320),
  tone       story_tone NOT NULL DEFAULT 'ink',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX stories_user_live ON stories (user_id, expires_at);
CREATE TABLE story_views (
  story_id  uuid NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  viewer_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (story_id, viewer_id)
);
CREATE TABLE highlights (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 24),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE highlight_items (
  highlight_id uuid NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,
  story_id     uuid NOT NULL REFERENCES stories(id) ON DELETE CASCADE,  -- highlighted stories never expire
  PRIMARY KEY (highlight_id, story_id)
);

-- ───────────────────────────── dailies ─────────────────────────────
-- one row per kind per day; admins can schedule ahead, otherwise the API rotates through daily_bank
CREATE TABLE daily_bank (
  id     serial PRIMARY KEY,
  kind   daily_kind NOT NULL,
  value  text NOT NULL,              -- prompt text | word | single letter | number as text
  meta   jsonb NOT NULL DEFAULT '{}'::jsonb,   -- word: {pos, def}
  active boolean NOT NULL DEFAULT true,
  UNIQUE (kind, value)
);
CREATE TABLE daily_schedule (
  day   date NOT NULL,
  kind  daily_kind NOT NULL,
  bank_id int NOT NULL REFERENCES daily_bank(id),
  PRIMARY KEY (day, kind)
);

-- ───────────────────────────── story games ─────────────────────────────
CREATE TABLE games (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title         text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 70),
  created_by    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  partner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  length        int NOT NULL CHECK (length BETWEEN 6 AND 120),
  blind         boolean NOT NULL DEFAULT false,
  status        game_status NOT NULL DEFAULT 'active',
  turn_user_id  uuid REFERENCES users(id),           -- null when finished
  line_count    int NOT NULL DEFAULT 0,
  post_id       uuid REFERENCES posts(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (created_by <> partner_id)
);
CREATE INDEX games_players ON games (created_by, updated_at DESC);
CREATE INDEX games_partner ON games (partner_id, updated_at DESC);
CREATE INDEX games_turn    ON games (turn_user_id) WHERE status = 'active';
CREATE TRIGGER games_touch BEFORE UPDATE ON games FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TABLE game_lines (
  game_id    uuid NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  idx        int NOT NULL,
  author_id  uuid NOT NULL REFERENCES users(id),
  text       text NOT NULL CHECK (char_length(text) BETWEEN 8 AND 320),
  para       boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (game_id, idx)
);
ALTER TABLE posts ADD CONSTRAINT posts_game_fk FOREIGN KEY (game_id) REFERENCES games(id);

-- ───────────────────────────── notifications ─────────────────────────────
CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       notify_kind NOT NULL,
  actor_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  post_id    uuid REFERENCES posts(id) ON DELETE CASCADE,
  game_id    uuid REFERENCES games(id) ON DELETE CASCADE,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,       -- never quotes a game line
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at    timestamptz
);
CREATE INDEX notifications_user ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_unread ON notifications (user_id) WHERE read_at IS NULL;

-- ───────────────────────────── moderation & devops ─────────────────────────────
CREATE TABLE reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid REFERENCES users(id) ON DELETE SET NULL,
  target_type text NOT NULL CHECK (target_type IN ('post', 'user', 'story', 'game', 'ad')),
  target_id   uuid NOT NULL,
  reason      text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  status      report_status NOT NULL DEFAULT 'open',
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reports_open ON reports (created_at) WHERE status = 'open';

-- time-boxed restrictions; a user can hold several (e.g. no posting for 3 days AND no games for 7)
CREATE TABLE user_restrictions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       restriction_kind NOT NULL,
  reason     text NOT NULL,
  starts_at  timestamptz NOT NULL DEFAULT now(),
  ends_at    timestamptz,                               -- null = until lifted
  created_by uuid REFERENCES users(id),
  lifted_at  timestamptz,
  lifted_by  uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_restrictions_live ON user_restrictions (user_id) WHERE lifted_at IS NULL;

CREATE TABLE post_boosts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id     uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  source      boost_source NOT NULL,
  weight      real NOT NULL DEFAULT 1 CHECK (weight > 0 AND weight <= 10),
  starts_at   timestamptz NOT NULL DEFAULT now(),
  ends_at     timestamptz NOT NULL,
  created_by  uuid REFERENCES users(id),
  payment_id  uuid,                                     -- FK added after payments
  canceled_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX post_boosts_live ON post_boosts (post_id, ends_at) WHERE canceled_at IS NULL;

-- every privileged action, append-only
CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  actor_id    uuid REFERENCES users(id),
  action      text NOT NULL,                            -- e.g. 'user.restrict', 'post.remove', 'system.maintenance_on'
  target_type text,
  target_id   text,
  reason      text,
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_time   ON audit_log (created_at DESC);
CREATE INDEX audit_log_target ON audit_log (target_type, target_id);

-- runtime switches: maintenance, read-only, feature flags, ranking knobs
CREATE TABLE system_flags (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO system_flags (key, value) VALUES
  ('maintenance', '{"on": false, "message": "", "until": null, "readOnly": false}'::jsonb),
  ('features',    '{"games": true, "stitches": true, "dailies": true, "stories": true, "ads": true, "boosts": true, "signups": true}'::jsonb),
  ('ranking',     '{"affinity": 0.45, "likes": 0.15, "fresh": 0.10, "follow": 0.08, "boostScale": 0.6, "adGapMin": 5, "adGapMax": 8}'::jsonb);

-- ───────────────────────────── payments (Stripe) ─────────────────────────────
CREATE TABLE payments (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid REFERENCES users(id) ON DELETE SET NULL,
  kind                  payment_kind NOT NULL,
  target_id             uuid,                           -- post (boost) or campaign (ad_budget)
  amount_cents          int NOT NULL CHECK (amount_cents >= 0),
  currency              char(3) NOT NULL DEFAULT 'usd',
  status                payment_status NOT NULL DEFAULT 'pending',
  stripe_session_id     text UNIQUE,
  stripe_payment_intent text UNIQUE,
  meta                  jsonb NOT NULL DEFAULT '{}'::jsonb,   -- boost days, etc.
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_user ON payments (user_id, created_at DESC);
CREATE TRIGGER payments_touch BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
ALTER TABLE post_boosts ADD CONSTRAINT post_boosts_payment_fk FOREIGN KEY (payment_id) REFERENCES payments(id);

CREATE TABLE subscriptions (
  user_id                uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stripe_subscription_id text NOT NULL UNIQUE,
  status                 text NOT NULL,                 -- Stripe status verbatim
  current_period_end     timestamptz,
  cancel_at_period_end   boolean NOT NULL DEFAULT false,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- webhook idempotency: an event is processed once
CREATE TABLE stripe_events (
  id           text PRIMARY KEY,
  type         text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  error        text
);

-- ───────────────────────────── ads ─────────────────────────────
CREATE TABLE advertisers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 60),
  website       text,
  contact_email citext,
  verified      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX advertisers_owner ON advertisers (owner_id);

CREATE TABLE ad_campaigns (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id uuid NOT NULL REFERENCES advertisers(id) ON DELETE CASCADE,
  kind          ad_kind NOT NULL,
  title         text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 80),
  body          text NOT NULL DEFAULT '' CHECK (char_length(body) <= 600),   -- human-written copy only
  cta           text NOT NULL CHECK (char_length(cta) BETWEEN 2 AND 30),
  url           text NOT NULL CHECK (url ~ '^https://'),
  video_url     text,                                  -- Firebase Storage URL for kind = video
  tags          citext[] NOT NULL DEFAULT '{}',
  budget_cents  int NOT NULL CHECK (budget_cents >= 500),
  spent_cents   int NOT NULL DEFAULT 0,
  cpm_cents     int NOT NULL DEFAULT 400 CHECK (cpm_cents > 0),               -- price per 1000 impressions
  status        ad_status NOT NULL DEFAULT 'draft',
  review_note   text,
  reviewed_by   uuid REFERENCES users(id),
  reviewed_at   timestamptz,
  starts_at     timestamptz,
  ends_at       timestamptz,
  impressions   bigint NOT NULL DEFAULT 0,
  clicks        bigint NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'video' OR video_url IS NOT NULL)
);
CREATE INDEX ad_campaigns_serving ON ad_campaigns (status) WHERE status = 'active';
CREATE INDEX ad_campaigns_tags ON ad_campaigns USING gin (tags);
CREATE TRIGGER ad_campaigns_touch BEFORE UPDATE ON ad_campaigns FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE ad_events (
  id          bigserial,
  campaign_id uuid NOT NULL,
  user_id     uuid,
  kind        ad_event_kind NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE ad_events_default PARTITION OF ad_events DEFAULT;
CREATE INDEX ad_events_campaign ON ad_events (campaign_id, created_at DESC);

-- ───────────────────────────── views & functions used by the API ─────────────────────────────
-- live restriction check: SELECT is_restricted(user, 'post')
CREATE OR REPLACE FUNCTION is_restricted(uid uuid, k restriction_kind) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM user_restrictions r
    WHERE r.user_id = uid AND r.lifted_at IS NULL AND r.starts_at <= now()
      AND (r.ends_at IS NULL OR r.ends_at > now()) AND (r.kind = k OR r.kind = 'all')
  ) OR EXISTS (
    SELECT 1 FROM users u WHERE u.id = uid AND (u.status IN ('banned', 'deleted') OR (u.status = 'suspended' AND (u.status_until IS NULL OR u.status_until > now())))
  )
$$;

-- can `viewer` read this post? (privacy, moderation, blocks). viewer may be null (signed out / share link)
CREATE OR REPLACE FUNCTION can_see_post(viewer uuid, p posts) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT p.deleted_at IS NULL
     AND (p.status = 'published' OR p.author_id = viewer)
     AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = p.author_id AND b.blocked_id = viewer)
     AND (
       p.author_id = viewer
       OR EXISTS (SELECT 1 FROM post_coauthors c WHERE c.post_id = p.id AND c.user_id = viewer)
       OR NOT (SELECT u.is_private FROM users u WHERE u.id = p.author_id)
       OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = viewer AND f.followee_id = p.author_id AND f.status = 'active')
     )
     AND (SELECT u.status NOT IN ('banned', 'deleted') FROM users u WHERE u.id = p.author_id)
$$;

-- current boost weight of a post (admin + paid boosts add up, capped)
CREATE OR REPLACE FUNCTION boost_weight(pid uuid) RETURNS real LANGUAGE sql STABLE AS $$
  SELECT least(10, coalesce(sum(weight), 0))::real FROM post_boosts
  WHERE post_id = pid AND canceled_at IS NULL AND starts_at <= now() AND ends_at > now()
$$;

-- tag counts for search / explore
CREATE MATERIALIZED VIEW tag_stats AS
  SELECT lower(t)::citext AS tag, count(*)::int AS posts, max(p.created_at) AS last_used
  FROM posts p, unnest(p.tags) t
  WHERE p.status = 'published' AND p.deleted_at IS NULL
  GROUP BY 1;
CREATE UNIQUE INDEX tag_stats_tag ON tag_stats (tag);

-- daily admin dashboard numbers
CREATE OR REPLACE VIEW admin_daily_stats AS
  SELECT d::date AS day,
    (SELECT count(*) FROM users u WHERE u.created_at::date = d::date) AS signups,
    (SELECT count(*) FROM posts p WHERE p.created_at::date = d::date) AS posts,
    (SELECT count(*) FROM likes l WHERE l.created_at::date = d::date) AS likes,
    (SELECT count(DISTINCT s.user_id) FROM signals s WHERE s.created_at::date = d::date) AS active_readers,
    (SELECT coalesce(sum(amount_cents), 0) FROM payments y WHERE y.status = 'succeeded' AND y.created_at::date = d::date) AS revenue_cents
  FROM generate_series(current_date - 29, current_date, interval '1 day') d;

CREATE TABLE schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
INSERT INTO schema_migrations (version) VALUES ('0001_init');

COMMIT;
