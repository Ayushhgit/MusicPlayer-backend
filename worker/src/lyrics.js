import { getJson } from "./http.js";

const NO_LYRICS = { synced: false, lines: [], plain: "" };

const NOISE =
  "official|video|audio|lyrics?|visuali[sz]er|remaster(?:ed)?|hd|hq|4k|8k|uhd|m/?v|mv|" +
  "full song|song|explicit|clean|color coded|with lyrics|sub(?:titles|bed)?|prod\\.?|out now";
const BRACKETED_NOISE = new RegExp(`[([{【][^)\\]}】]*\\b(?:${NOISE})\\b[^)\\]}】]*[)\\]}】]`, "gi");
const FEATURING = /\s*[([]?\b(?:feat|ft|featuring)\b\.?\s[^)\]\-–|]*[)\]]?/gi;
const TRAILING_NOISE =
  /\s+(?:official\s+)?(?:(?:music|lyrics?|full|hd|4k)\s+)*(?:video|audio|visuali[sz]er|lyrics)(?:\s+song)?\s*$/i;
const LEADING_NOISE = /^(?:(?:4k|8k|hd|full|official|video|song|remastered)\s+)+[-–—:]\s+/i;

/** Strip "(Official Video)", "[4K]", "ft. X" and similar from a video title. */
export function cleanTitle(title) {
  const text = title
    .replace(BRACKETED_NOISE, "")
    .split("|")[0]
    .replace(FEATURING, "")
    .replace(LEADING_NOISE, "")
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

export const parseDuration = (text) =>
  (/^\d+(:\d+){0,2}$/.test(text) ? text : "0").split(":").reduce((total, part) => total * 60 + Number(part), 0);

/** Lowercase words without accents or styling, so "KR$NA" and "krsna" are the same. */
const wordsOf = (text) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\$/g, "s")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

const IN_STEP = 8; // seconds two versions can differ and still share timings

const difference = (item, duration) => (duration ? Math.abs((item.duration || 0) - duration) : 0);

/** Whether a search result is the song in the video, going by its names and length. */
function isSameSong(item, videoWords, duration) {
  const track = wordsOf(cleanTitle(item.trackName ?? ""));
  if (!track.length || !track.every((word) => videoWords.has(word))) return false;
  return (
    wordsOf(item.artistName ?? "").some((word) => word.length > 2 && videoWords.has(word)) ||
    (duration > 0 && difference(item, duration) <= 3)
  );
}

/** Prefer synced lyrics that fit the song's length, then whatever is closest. */
export function pickBest(results, duration) {
  const rank = (item) => {
    const apart = difference(item, duration);
    return (item.syncedLyrics && apart <= IN_STEP ? 0 : 10000) + Math.min(apart, 9999);
  };
  return results
    .filter((r) => r.syncedLyrics || r.plainLyrics)
    .reduce((best, item) => (best && rank(best) <= rank(item) ? best : item), null);
}

/** Searches to try, from most to least specific. */
export function searchesFor(title, channel) {
  const [artist, track] = splitTitle(title, channel);
  const mainArtist = artist.split(/\s+x\s+|\s*[,&+]\s*|\s+and\s+/i)[0].trim();
  const searches = [
    ...(artist ? [{ track_name: track, artist_name: mainArtist }, { q: `${mainArtist} ${track}` }] : []),
    { q: track },
    // For "Song - Film" titles, where the first part is the song.
    ...(cleanTitle(title).includes(" - ") ? [{ q: artist }] : []),
  ];
  return [...new Map(searches.map((s) => [JSON.stringify(s), s])).values()];
}

/**
 * Lyrics as { synced, lines, plain }. Lines from a version of another length would
 * run out of step, so those come as plain text.
 */
export async function findLyrics(title, channel, duration) {
  const seconds = parseDuration(duration);
  const videoWords = new Set(wordsOf(`${title} ${cleanArtist(channel)}`));
  const searches = searchesFor(title, channel);
  const found = [];

  for (const params of searches) {
    try {
      const results = await getJson(`https://lrclib.net/api/search?${new URLSearchParams(params)}`, {
        headers: { "user-agent": "Ayrax/1.0" },
      });
      if (Array.isArray(results)) found.push(...results.filter((item) => isSameSong(item, videoWords, seconds)));
    } catch (error) {
      console.error("Lyrics search failed:", error.message);
    }
    const best = pickBest(found, seconds);
    if (best?.syncedLyrics && difference(best, seconds) <= IN_STEP) break;
  }

  const best = pickBest(found, seconds);
  if (!best) return NO_LYRICS;
  const lines = parseLrc(best.syncedLyrics ?? "");
  const plain = best.plainLyrics || lines.map((line) => line.text).join("\n");
  const synced = lines.length > 0 && difference(best, seconds) <= IN_STEP;
  return { synced, lines: synced ? lines : [], plain };
}
