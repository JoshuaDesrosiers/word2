-- word² · 0002: columns and indexes the API needs on top of the core schema.
BEGIN;

-- idempotent creates: the client sends a uuid, a retry returns the existing row
ALTER TABLE posts      ADD COLUMN client_id uuid;
ALTER TABLE games      ADD COLUMN client_id uuid;
ALTER TABLE game_lines ADD COLUMN client_id uuid;
CREATE UNIQUE INDEX posts_client_id      ON posts (author_id, client_id)   WHERE client_id IS NOT NULL;
CREATE UNIQUE INDEX games_client_id      ON games (created_by, client_id)  WHERE client_id IS NOT NULL;
CREATE UNIQUE INDEX game_lines_client_id ON game_lines (game_id, client_id) WHERE client_id IS NOT NULL;

-- moderators leave a note when they resolve a report
ALTER TABLE reports ADD COLUMN resolution_note text;
-- one open report per reporter and target
CREATE UNIQUE INDEX reports_open_once ON reports (reporter_id, target_type, target_id) WHERE status = 'open';

-- search on work titles
CREATE INDEX works_title_trgm ON works USING gin (title gin_trgm_ops);

INSERT INTO schema_migrations (version) VALUES ('0002_api_support');
COMMIT;
