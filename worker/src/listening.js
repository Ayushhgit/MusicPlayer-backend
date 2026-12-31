import { HttpError } from "./http.js";
import { toSong } from "./library.js";

const DAY = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;
const TOP = 500; // songs sent for the stats; the app sorts out artists itself
const BATCHES_KEPT = 30 * DAY;
/** Whether this is a day like "2026-01-31", and one that exists. */
const isDay = (text) =>
  typeof text === "string" && /^\d{4}-\d\d-\d\d$/.test(text) && new Date(Date.parse(text) || 0).toISOString().startsWith(text);
const whole = (value, max) => Math.min(Math.max(Math.round(Number(value)) || 0, 0), max);

/** An entry as it gets stored, or null for one that makes no sense. */
function toEntry(input, now) {
  let song;
  try {
    song = toSong(input);
  } catch {
    return null;
  }
  const time = Date.parse(input?.at);
  const day = isDay(input?.day) ? Date.parse(input.day) : NaN;
  // A phone with a wrong clock shouldn't be able to put music in the future.
  if (!(day <= now + DAY)) return null;
  return {
    ...song,
    day: input.day,
    seconds: whole(input.seconds, DAY / 1000),
    plays: whole(input.plays, 1000),
    at: new Date(time <= now ? time : now).toISOString(),
  };
}

/**
 * Save what was heard: { id, entries: [{ ...song, day, seconds, plays, at }] }. The phone
 * sends a batch again when it didn't hear back, so the IDs of recent ones are remembered.
 * Bad entries are left out, since refusing the batch would lose the good ones too.
 */
export async function saveListening(db, user, { id, entries }, now = Date.now()) {
  if (typeof id !== "string" || !id || id.length > 100) throw new HttpError(422, "Listening needs an ID");
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES) throw new HttpError(422, "Too much at once");
  const json = JSON.stringify(entries.map((entry) => toEntry(entry, now)).filter(Boolean));
  const isNew = "NOT EXISTS (SELECT 1 FROM listening_batches WHERE user_id = ?1 AND id = ?3)";
  // All of this happens at once, so the same batch arriving twice together counts once too.
  await db.batch([
    db.prepare(
      `INSERT INTO listening (user_id, day, video_id, seconds, plays)
       SELECT ?1, value ->> 'day', value ->> 'video_id', value ->> 'seconds', value ->> 'plays'
       FROM json_each(?2) WHERE ${isNew}
       ON CONFLICT (user_id, day, video_id) DO UPDATE SET
         seconds = seconds + excluded.seconds, plays = plays + excluded.plays`
    ).bind(user, json, id),
    db.prepare(
      `INSERT INTO history (user_id, video_id, title, channel, thumbnail, duration, play_count, played_at)
       SELECT ?1, value ->> 'video_id', value ->> 'title', value ->> 'channel', value ->> 'thumbnail',
         value ->> 'duration', value ->> 'plays', value ->> 'at'
       FROM json_each(?2) WHERE value ->> 'plays' > 0 AND ${isNew}
       ON CONFLICT (user_id, video_id) DO UPDATE SET
         title = excluded.title, channel = excluded.channel, thumbnail = excluded.thumbnail,
         duration = excluded.duration, play_count = play_count + excluded.play_count,
         played_at = MAX(played_at, excluded.played_at)`
    ).bind(user, json, id),
    db.prepare("INSERT OR IGNORE INTO listening_batches (user_id, id, created_at) VALUES (?, ?, ?)").bind(user, id, now),
    db.prepare("DELETE FROM listening_batches WHERE created_at < ?").bind(now - BATCHES_KEPT),
  ]);
}

/**
 * What someone listened to since the day `from`, or ever, up to and including the day `to`:
 *   seconds, plays, songs   totals
 *   since                   the first day with listening time, whatever was asked
 *   days                    [{ day, seconds }]
 *   top                     [{ ...song, plays, seconds }], most played first
 */
export async function stats(db, user, from, to) {
  if ((from && !isDay(from)) || (to && !isDay(to))) throw new HttpError(422, "That isn't a day");
  const start = from || "";
  const end = to || "9999-12-31";
  const [totals, since, days, top] = await db.batch([
    db.prepare(
      `SELECT COALESCE(SUM(seconds), 0) AS seconds, COALESCE(SUM(plays), 0) AS plays,
         COUNT(DISTINCT CASE WHEN plays > 0 THEN video_id END) AS songs
       FROM listening WHERE user_id = ? AND day >= ? AND day <= ?`
    ).bind(user, start, end),
    db.prepare("SELECT MIN(day) AS since FROM listening WHERE user_id = ? AND day > ''").bind(user),
    db.prepare(
      `SELECT day, SUM(seconds) AS seconds FROM listening
       WHERE user_id = ? AND day >= ? AND day <= ? AND day > '' GROUP BY day ORDER BY day`
    ).bind(user, start, end),
    db.prepare(
      `SELECT h.video_id, h.title, h.channel, h.thumbnail, h.duration, l.plays, l.seconds
       FROM (SELECT video_id, SUM(plays) AS plays, SUM(seconds) AS seconds FROM listening
             WHERE user_id = ?1 AND day >= ?2 AND day <= ?3 GROUP BY video_id) l
       JOIN history h ON h.user_id = ?1 AND h.video_id = l.video_id
       WHERE l.plays > 0 ORDER BY l.plays DESC, l.seconds DESC, h.played_at DESC LIMIT ${TOP}`
    ).bind(user, start, end),
  ]);
  return { ...totals.results[0], ...since.results[0], days: days.results, top: top.results };
}

// ── Taste ───────────────────────────────────────────────────────────────────

const MAX_TASTE = 1_000_000; // characters

export async function loadTaste(db, user) {
  const row = await db.prepare("SELECT state FROM tastes WHERE user_id = ?").bind(user).first();
  return { taste: row ? JSON.parse(row.state) : null };
}

export async function saveTaste(db, user, { taste }) {
  const state = JSON.stringify(taste ?? null);
  if (state.length > MAX_TASTE || state[0] !== "{") throw new HttpError(422, "That can't be saved");
  await db
    .prepare("INSERT INTO tastes (user_id, state) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET state = excluded.state")
    .bind(user, state).run();
}
