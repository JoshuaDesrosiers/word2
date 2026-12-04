-- Android push: FCM tokens per user, and a marker so each notification is pushed once.
CREATE TABLE push_tokens (
  token        text PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform     text NOT NULL DEFAULT 'android' CHECK (platform IN ('android')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_tokens_user ON push_tokens (user_id);

ALTER TABLE notifications ADD COLUMN pushed_at timestamptz;
-- rows that existed before this migration are never pushed
UPDATE notifications SET pushed_at = now() WHERE pushed_at IS NULL;
CREATE INDEX notifications_unpushed ON notifications (user_id, created_at) WHERE pushed_at IS NULL;
