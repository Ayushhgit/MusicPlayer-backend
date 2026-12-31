import { HttpError } from "./http.js";

const SONG = "video_id, title, channel, thumbnail, duration";
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const MAX_SONGS = 500;

/** Check a song from the app and reduce it to what gets stored. */
export function toSong(input) {
  if (!/^[\w-]{11}$/.test(input?.video_id)) throw new HttpError(422, "That song has no valid ID");
  const text = (value, max, fallback) => String(value || fallback).slice(0, max);
  return {
    video_id: input.video_id,
    title: text(input.title, 500, "Unknown"),
    channel: text(input.channel, 200, "Unknown"),
    thumbnail: text(input.thumbnail, 1000, ""),
    duration: text(input.duration, 20, "0:00"),
  };
}

const values = (song) => [song.video_id, song.title, song.channel, song.thumbnail, song.duration];

function toName(input) {
  const name = typeof input === "string" ? input.trim().slice(0, 200) : "";
  if (!name) throw new HttpError(422, "A playlist needs a name");
  return name;
}

const all = async (statement) => (await statement.all()).results;

// Everything below takes the ID of the person it is for, and never touches anyone else's.

// ── Liked songs ─────────────────────────────────────────────────────────────

export const liked = (db, user) =>
  all(db.prepare(`SELECT ${SONG} FROM liked WHERE user_id = ? ORDER BY added_at DESC`).bind(user));

export const like = (db, user, song) =>
  db.prepare(`INSERT OR IGNORE INTO liked (user_id, ${SONG}) VALUES (?, ?, ?, ?, ?, ?)`).bind(user, ...values(song)).run();

export const unlike = (db, user, videoId) =>
  db.prepare("DELETE FROM liked WHERE user_id = ? AND video_id = ?").bind(user, videoId).run();

// ── History ─────────────────────────────────────────────────────────────────

/** For apps from before accounts; newer ones use saveListening. */
export const logPlay = (db, user, song) =>
  db.batch([
    db
      .prepare(
        `INSERT INTO history (user_id, ${SONG}) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, video_id) DO UPDATE SET
           title = excluded.title, channel = excluded.channel, thumbnail = excluded.thumbnail,
           duration = excluded.duration, play_count = play_count + 1, played_at = ${NOW}`
      )
      .bind(user, ...values(song)),
    db
      .prepare(
        `INSERT INTO listening (user_id, day, video_id, plays) VALUES (?, '', ?, 1)
         ON CONFLICT (user_id, day, video_id) DO UPDATE SET plays = plays + 1`
      )
      .bind(user, song.video_id),
  ]);

export const recent = (db, user, limit) =>
  all(
    db.prepare(`SELECT ${SONG}, played_at FROM history WHERE user_id = ? ORDER BY played_at DESC LIMIT ?`).bind(user, limit)
  );

export const mostPlayed = (db, user, limit) =>
  all(
    db
      .prepare(`SELECT ${SONG}, play_count FROM history WHERE user_id = ? ORDER BY play_count DESC, played_at DESC LIMIT ?`)
      .bind(user, limit)
  );

export const totals = (db, user) =>
  db
    .prepare("SELECT COALESCE(SUM(play_count), 0) AS total_plays, COUNT(*) AS unique_songs FROM history WHERE user_id = ?")
    .bind(user)
    .first();

// ── Playlists ───────────────────────────────────────────────────────────────

export const playlists = (db, user) =>
  all(
    db
      .prepare(
        `SELECT p.id, p.name, p.description, p.created_at,
           (SELECT COUNT(*) FROM playlist_songs s WHERE s.playlist_id = p.id) AS song_count,
           COALESCE((SELECT thumbnail FROM playlist_songs s WHERE s.playlist_id = p.id ORDER BY s.id LIMIT 1), '')
             AS cover_url
         FROM playlists p WHERE p.user_id = ? ORDER BY p.created_at DESC, p.id DESC`
      )
      .bind(user)
  );

async function requirePlaylist(db, user, id) {
  if (!(await db.prepare("SELECT 1 FROM playlists WHERE id = ? AND user_id = ?").bind(id, user).first())) {
    throw new HttpError(404, "Playlist not found");
  }
}

export async function playlistSongs(db, user, id) {
  await requirePlaylist(db, user, id);
  return all(db.prepare(`SELECT ${SONG} FROM playlist_songs WHERE playlist_id = ? ORDER BY id`).bind(id));
}

/**
 * Create a playlist, optionally filled with songs. Either all of it is saved or none. The app
 * sends the same `request_id` when it didn't hear back, and gets the playlist made before.
 */
export async function createPlaylist(db, user, { name, description = "", songs = [], request_id: request = null }) {
  const title = toName(name);
  if (!Array.isArray(songs) || songs.length > MAX_SONGS) throw new HttpError(422, "Too many songs");
  if (request !== null && (typeof request !== "string" || !request || request.length > 100)) {
    throw new HttpError(422, "That request ID isn't valid");
  }
  const statements = [
    db
      .prepare("INSERT INTO playlists (user_id, name, description, request_id) VALUES (?, ?, ?, ?) RETURNING id, name")
      .bind(user, title, String(description).slice(0, 1000), request),
    db
      .prepare(
        `INSERT OR IGNORE INTO playlist_songs (playlist_id, ${SONG})
         SELECT (SELECT MAX(id) FROM playlists), value ->> 'video_id', value ->> 'title',
           value ->> 'channel', value ->> 'thumbnail', value ->> 'duration'
         FROM json_each(?) ORDER BY key`
      )
      .bind(JSON.stringify(songs.map(toSong))),
  ];
  try {
    const [created] = await db.batch(statements);
    return created.results[0];
  } catch (error) {
    // The database refuses a second one with this ID, and then saves nothing.
    const earlier =
      request && (await db.prepare("SELECT id, name FROM playlists WHERE user_id = ? AND request_id = ?").bind(user, request).first());
    if (!earlier) throw error;
    return earlier;
  }
}

export async function renamePlaylist(db, user, id, name) {
  await requirePlaylist(db, user, id);
  await db.prepare("UPDATE playlists SET name = ? WHERE id = ?").bind(toName(name), id).run();
}

export const deletePlaylist = (db, user, id) =>
  db.prepare("DELETE FROM playlists WHERE id = ? AND user_id = ?").bind(id, user).run();

/** Add a song to the end. Resolves to false if the playlist already has it. */
export async function addToPlaylist(db, user, id, song) {
  await requirePlaylist(db, user, id);
  const { meta } = await db
    .prepare(`INSERT OR IGNORE INTO playlist_songs (playlist_id, ${SONG}) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(id, ...values(song))
    .run();
  return meta.changes > 0;
}

export async function removeFromPlaylist(db, user, id, videoId) {
  await requirePlaylist(db, user, id);
  await db.prepare("DELETE FROM playlist_songs WHERE playlist_id = ? AND video_id = ?").bind(id, videoId).run();
}
