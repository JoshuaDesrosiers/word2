-- Mark generated demo content (written with AI for the prototype) so it can be found, labelled and purged.
-- users.is_seed already exists and is set by the seed loader.
ALTER TABLE posts      ADD COLUMN IF NOT EXISTS is_seed boolean NOT NULL DEFAULT false;
ALTER TABLE daily_bank ADD COLUMN IF NOT EXISTS is_seed boolean NOT NULL DEFAULT false;

UPDATE posts p SET is_seed = true FROM users u WHERE u.id = p.author_id AND u.is_seed AND NOT p.is_seed;
-- every daily in the bank today came from the seed file; prompts added later through devops default to false
UPDATE daily_bank SET is_seed = true WHERE NOT is_seed;

CREATE INDEX IF NOT EXISTS posts_seed ON posts (id) WHERE is_seed;
