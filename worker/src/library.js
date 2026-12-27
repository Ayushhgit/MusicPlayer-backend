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

// ── Liked songs ─────────────────────────────────────────────────────────────

export const liked = (db) => all(db.prepare(`SELECT ${SONG} FROM liked ORDER BY added_at DESC`));

export const like = (db, song) =>
  db.prepare(`INSERT OR IGNORE INTO liked (${SONG}) VALUES (?, ?, ?, ?, ?)`).bind(...values(song)).run();

export const unlike = (db, videoId) => db.prepare("DELETE FROM liked WHERE video_id = ?").bind(videoId).run();

// ── History ─────────────────────────────────────────────────────────────────

export const logPlay = (db, song) =>
  db
    .prepare(
      `INSERT INTO history (${SONG}) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (video_id) DO UPDATE SET
         title = excluded.title, channel = excluded.channel, thumbnail = excluded.thumbnail,
         duration = excluded.duration, play_count = play_count + 1, played_at = ${NOW}`
    )
    .bind(...values(song))
    .run();

export const recent = (db, limit) =>
  all(db.prepare(`SELECT ${SONG}, played_at FROM history ORDER BY played_at DESC LIMIT ?`).bind(limit));

export const mostPlayed = (db, limit) =>
  all(
    db
      .prepare(`SELECT ${SONG}, play_count FROM history ORDER BY play_count DESC, played_at DESC LIMIT ?`)
      .bind(limit)
  );

export const stats = (db) =>
  db.prepare("SELECT COALESCE(SUM(play_count), 0) AS total_plays, COUNT(*) AS unique_songs FROM history").first();

// ── Playlists ───────────────────────────────────────────────────────────────

export const playlists = (db) =>
  all(
    db.prepare(
      `SELECT p.id, p.name, p.description, p.created_at,
         (SELECT COUNT(*) FROM playlist_songs s WHERE s.playlist_id = p.id) AS song_count,
         COALESCE((SELECT thumbnail FROM playlist_songs s WHERE s.playlist_id = p.id ORDER BY s.id LIMIT 1), '')
           AS cover_url
       FROM playlists p ORDER BY p.created_at DESC, p.id DESC`
    )
  );

export const playlistSongs = (db, id) =>
  all(db.prepare(`SELECT ${SONG} FROM playlist_songs WHERE playlist_id = ? ORDER BY id`).bind(id));

async function requirePlaylist(db, id) {
  if (!(await db.prepare("SELECT 1 FROM playlists WHERE id = ?").bind(id).first())) {
    throw new HttpError(404, "Playlist not found");
  }
}

/** Create a playlist, optionally filled with songs. Either all of it is saved or none. */
export async function createPlaylist(db, { name, description = "", songs = [] }) {
  const title = toName(name);
  if (!Array.isArray(songs) || songs.length > MAX_SONGS) throw new HttpError(422, "Too many songs");
  const [created] = await db.batch([
    db
      .prepare("INSERT INTO playlists (name, description) VALUES (?, ?) RETURNING id, name")
      .bind(title, String(description).slice(0, 1000)),
    db
      .prepare(
        `INSERT OR IGNORE INTO playlist_songs (playlist_id, ${SONG})
         SELECT (SELECT MAX(id) FROM playlists), value ->> 'video_id', value ->> 'title',
           value ->> 'channel', value ->> 'thumbnail', value ->> 'duration'
         FROM json_each(?) ORDER BY key`
      )
      .bind(JSON.stringify(songs.map(toSong))),
  ]);
  return created.results[0];
}

export async function renamePlaylist(db, id, name) {
  await requirePlaylist(db, id);
  await db.prepare("UPDATE playlists SET name = ? WHERE id = ?").bind(toName(name), id).run();
}

export const deletePlaylist = (db, id) => db.prepare("DELETE FROM playlists WHERE id = ?").bind(id).run();

/** Add a song to the end. Resolves to false if the playlist already has it. */
export async function addToPlaylist(db, id, song) {
  await requirePlaylist(db, id);
  const { meta } = await db
    .prepare(`INSERT OR IGNORE INTO playlist_songs (playlist_id, ${SONG}) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(id, ...values(song))
    .run();
  return meta.changes > 0;
}

export const removeFromPlaylist = (db, id, videoId) =>
  db.prepare("DELETE FROM playlist_songs WHERE playlist_id = ? AND video_id = ?").bind(id, videoId).run();
