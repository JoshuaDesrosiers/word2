-- Chosen handles, change cooldown, and old-handle redirects.
ALTER TABLE users ADD COLUMN IF NOT EXISTS handle_chosen boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS handle_changed_at timestamptz;
-- seeded writers (no Firebase account) picked theirs already
UPDATE users SET handle_chosen = true WHERE firebase_uid IS NULL;

-- an old handle redirects to its owner and stays unavailable to others until held_until
CREATE TABLE IF NOT EXISTS handle_history (
  handle     citext PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  held_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS handle_history_user ON handle_history (user_id);
