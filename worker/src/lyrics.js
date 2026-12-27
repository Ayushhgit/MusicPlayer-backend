import { getJson } from "./http.js";

export const NO_LYRICS = { synced: false, lines: [], plain: "" };

const NOISE =
  "official|video|audio|lyrics?|visuali[sz]er|remaster(?:ed)?|hd|hq|4k|8k|uhd|m/?v|mv|" +
  "full song|explicit|clean|color coded|with lyrics|sub(?:titles|bed)?|prod\\.?|out now";
const BRACKETED_NOISE = new RegExp(`[([{【][^)\\]}】]*\\b(?:${NOISE})\\b[^)\\]}】]*[)\\]}】]`, "gi");
const FEATURING = /\s*[([]?\b(?:feat|ft|featuring)\b\.?\s[^)\]\-–|]*[)\]]?/gi;
const TRAILING_NOISE =
  /\s+(?:official\s+)?(?:(?:music|lyrics?|hd|4k)\s+)*(?:video|audio|visuali[sz]er|lyrics)\s*$/i;

/** Strip "(Official Video)", "[4K]", "ft. X" and similar from a video title. */
export function cleanTitle(title) {
  const text = title
    .replace(BRACKETED_NOISE, "")
    .split("|")[0]
    .replace(FEATURING, "")
    .replace(TRAILING_NOISE, "")
    .replace(/["“”]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[ \-–—]+|[ \-–—]+$/g, "");
  return text || title.trim();
}

/** Turn a channel name such as "AdeleVEVO" or "Adele - Topic" into an artist. */
export function cleanArtist(channel) {
  const text = channel
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/\s*VEVO$/i, "")
    .replace(/\s+Official$/i, "")
    .trim();
  return text.toLowerCase() === "unknown" ? "" : text;
}

/** Work out [artist, track] from a video title and its channel. */
export function splitTitle(title, channel = "") {
  const cleaned = cleanTitle(title);
  const artist = cleanArtist(channel);
  const match = cleaned.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (!match) return [artist, cleaned];
  const [, left, right] = match;
  // Some uploads put it the other way round: "Song - Artist"
  return artist && right.toLowerCase() === artist.toLowerCase() ? [right, left] : [left, right];
}

/** Parse LRC into time-sorted {time, text} lines. */
export function parseLrc(text = "") {
  const lines = [];
  for (const raw of text.split("\n")) {
    // A repeated line can carry several timestamps.
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) continue;
    const last = stamps.at(-1);
    const words = raw.slice(last.index + last[0].length).trim();
    if (!words) continue;
    for (const [, minutes, seconds, fraction = "0"] of stamps) {
      const time = Number(minutes) * 60 + Number(seconds) + Number(fraction.padEnd(3, "0")) / 1000;
      lines.push({ time: Math.round(time * 100) / 100, text: words });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

/** Prefer synced lyrics, then the version closest to the song's length. */
export function pickBest(results, duration) {
  const rank = (item) => {
    const difference = duration ? Math.abs((item.duration || 0) - duration) : 0;
    // Synced lyrics from a different cut would run out of step.
    const inStep = item.syncedLyrics && difference <= 10;
    return (inStep ? 0 : 20000) + (item.syncedLyrics ? 0 : 10000) + Math.min(difference, 9999);
  };
  return results
    .filter((r) => r.syncedLyrics || r.plainLyrics)
    .reduce((best, item) => (best && rank(best) <= rank(item) ? best : item), null);
}

export const parseDuration = (text) =>
  (/^\d+(:\d+){0,2}$/.test(text) ? text : "0").split(":").reduce((total, part) => total * 60 + Number(part), 0);

export async function findLyrics(title, channel, duration) {
  const [artist, track] = splitTitle(title, channel);
  // From most to least specific; stop at the first that finds anything.
  const attempts = artist
    ? [{ track_name: track, artist_name: artist }, { q: `${artist} ${track}` }]
    : [{ q: track }];
  for (const params of attempts) {
    const results = await getJson(`https://lrclib.net/api/search?${new URLSearchParams(params)}`, {
      headers: { "user-agent": "Ayrax/1.0" },
    });
    const best = pickBest(results, parseDuration(duration));
    if (best) {
      const lines = parseLrc(best.syncedLyrics ?? "");
      return { synced: lines.length > 0, lines, plain: best.plainLyrics ?? "" };
    }
  }
  return NO_LYRICS;
}
