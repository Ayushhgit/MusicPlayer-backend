-- Everything now belongs to someone. What was here before belongs to person 1, whose
-- account waits (without a google_id) until its email signs in. See README.md.
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  google_id TEXT UNIQUE, -- never changes, unlike an email
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  picture TEXT NOT NULL DEFAULT '',
  last_batch TEXT, -- the listening saved last, so that sending it twice counts once
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO users (id, email) VALUES (1, 'owner');

-- Only hashes are kept, so the database can't be used to get into an account.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX sessions_user ON sessions (user_id);

-- Someone on their way through the browser.
CREATE TABLE logins (
  id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  code_hash TEXT,
  user_id INTEGER REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL -- ms
);

CREATE TABLE new_liked (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  video_id TEXT NOT NULL,
  title TEXT NOT NULL,
  channel TEXT NOT NULL,
  thumbnail TEXT NOT NULL,
  duration TEXT NOT NULL,
  added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, video_id)
);
INSERT INTO new_liked SELECT 1, video_id, title, channel, thumbnail, duration, added_at FROM liked;
DROP TABLE liked;
ALTER TABLE new_liked RENAME TO liked;

CREATE TABLE new_history (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  video_id TEXT NOT NULL,
  title TEXT NOT NULL,
  channel TEXT NOT NULL,
  thumbnail TEXT NOT NULL,
  duration TEXT NOT NULL,
  play_count INTEGER NOT NULL DEFAULT 1,
  played_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, video_id)
);
INSERT INTO new_history
  SELECT 1, video_id, title, channel, thumbnail, duration, play_count, played_at FROM history;
DROP TABLE history;
ALTER TABLE new_history RENAME TO history;
CREATE INDEX history_played_at ON history (user_id, played_at DESC);
CREATE INDEX history_play_count ON history (user_id, play_count DESC);

-- Added to the table as it is: dropping it would also delete the songs in every playlist.
-- With a default because SQLite wants one; the server always says whose it is.
ALTER TABLE playlists ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1;
CREATE INDEX playlists_user ON playlists (user_id);

-- What was heard on each day, for the stats. Plays from before this existed have no day
-- and no time, only a count.
CREATE TABLE listening (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day TEXT NOT NULL, -- in the listener's own time zone
  video_id TEXT NOT NULL,
  seconds INTEGER NOT NULL DEFAULT 0,
  plays INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, video_id)
) WITHOUT ROWID;
INSERT INTO listening (user_id, day, video_id, plays) SELECT 1, '', video_id, play_count FROM history;

-- What the app has learned about someone's taste, to bring to their next phone.
CREATE TABLE tastes (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  state TEXT NOT NULL
);
