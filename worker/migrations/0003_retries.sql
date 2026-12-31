-- For things the apps send again when an answer got lost, or from two devices at once.
-- Only adds: the server from before this keeps working until the new one is deployed.

-- The listening saved lately. One ID per person (users.last_batch, no longer used) wasn't
-- enough: with two devices taking turns, each forgot the other's.
CREATE TABLE listening_batches (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  created_at INTEGER NOT NULL, -- ms
  PRIMARY KEY (user_id, id)
) WITHOUT ROWID;
CREATE INDEX listening_batches_created_at ON listening_batches (created_at);
INSERT INTO listening_batches (user_id, id, created_at)
  SELECT id, last_batch, unixepoch() * 1000 FROM users WHERE last_batch IS NOT NULL;

-- The app's own ID for making a playlist. Playlists from before this have none.
ALTER TABLE playlists ADD COLUMN request_id TEXT;
CREATE UNIQUE INDEX playlists_request ON playlists (user_id, request_id) WHERE request_id IS NOT NULL;

-- Wrong codes typed so far.
ALTER TABLE logins ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
