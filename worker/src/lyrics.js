import { getJson, HttpError } from "./http.js";
import { markedTiming, moveLines, readTiming } from "./videoTiming.js";

const NO_LYRICS = { synced: false, sure: false, lines: [], plain: "" };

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

/**
 * Some lyrics also say when each word is sung, and by whom:
 * "[01:29.52]v1: <01:29.52>Words <01:30.01>like <01:30.37>this". Leaves only the words.
 */
export const withoutWordTimes = (text) =>
  text && /<\d+:\d|^\s*(?:\[[\d:.]+\]\s*)*v\d+:/im.test(text)
    ? text
        .split("\n")
        .map((line) => {
          const [, stamps, words] = line.match(/^((?:\s*\[\d+:[\d:.]+\])*)(.*)$/s);
          const timed = /<\d+:\d/.test(words);
          const sung = words
            .replace(/^\s*\[bg:(.*)\]\s*$/i, "$1") // the choir
            .replace(/<\d+:\d+(?:[.:]\d+)?>/g, "")
            .replace(timed ? /^\s*(?:v\d+|[fmd]):/i : /^\s*v\d+:/i, "");
          return stamps + sung.replace(/\s+/g, " ").trim();
        })
        .join("\n")
    : text;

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

const CLOSE = 2.5; // seconds between lengths that are the same, give or take rounding
const IN_STEP = 8; // seconds two versions can differ and still roughly share timings

const difference = (item, duration) => (duration ? Math.abs((item.duration || 0) - duration) : 0);

// Words that say nothing about who an artist is, since any title or label may have them.
const COMMON = new Set(
  ("the and you your for from with are was not all but his her him she they them this that what who when how our out " +
    "one feat music official video audio lyrics song songs records series company entertainment films movies channel").split(" ")
);
// Words in a video's title that aren't in the name of the song.
const FILLER = new Set(
  "official music video audio lyric lyrics full song title track hd hq 4k 8k mv visualizer visualiser remastered".split(" ")
);
const TITLE_PARTS = /\s+[-–—]\s+|:\s|[|()[\]{}【】]/;
const NAMES = /\s+[-–—]\s+|:\s|[|()[\]{}【】,;&/]|\s+(?:x|and|feat\.?|ft\.?)\s+/i;

const tellsApart = (word) => word.length > 2 && !COMMON.has(word);

/** What a video's title and channel have to compare songs with. */
function readVideo(title, channel) {
  const artist = cleanArtist(channel);
  return {
    words: wordsOf(`${title} ${artist}`),
    parts: title.replace(BRACKETED_NOISE, " ").replace(FEATURING, " ").split(TITLE_PARTS).map(wordsOf),
    names: new Set([...title.split(NAMES), artist].map((name) => wordsOf(name).join(" "))),
  };
}

/** Whether a video names this artist, other than by words that belong to the song's title. */
function isNamed(artist, track, { words, names }) {
  const others = [...words];
  for (const word of track) if (others.includes(word)) others.splice(others.indexOf(word), 1);
  const has = (word) => others.includes(word);
  return (
    artist.some((word) => tellsApart(word) && has(word)) ||
    // Names like "KK" or "The Who" have to be there as they are.
    (artist.length > 0 && artist.every(has) && names.has(artist.join(" "))) ||
    // Some entries have the artist in their title too.
    (artist.length > 1 && artist.some(tellsApart) && artist.every((word) => words.includes(word)))
  );
}

/**
 * The search results that fit a video best: { items, certain }. A title has to be in the
 * video's, and the artist too, or else the length has to be one of `lengths`. It is only
 * `certain` with the artist, and a title that is more than a word out of a longer one.
 */
function sameSongs(results, video, lengths) {
  const songs = results
    .filter((item) => item.syncedLyrics || item.plainLyrics)
    .map((item) => ({ item, track: wordsOf(cleanTitle(item.trackName ?? "")), artist: wordsOf(item.artistName ?? "") }))
    .filter(({ track }) => track.length && track.every((word) => video.words.includes(word)));
  const artists = new Set(
    songs
      .flatMap(({ item }) => (item.artistName ?? "").split(NAMES).map(wordsOf))
      .filter((name) => name.some(tellsApart) && name.every((word) => video.words.includes(word)))
      .flat()
  );

  const matches = songs.flatMap(({ item, track, artist }) => {
    const named = isNamed(artist, track, video);
    const fits = lengths.some((length) => length > 0 && difference(item, length) <= 3);
    if (!named && !(fits && track.some((word) => !COMMON.has(word)))) return [];
    // How much of a part of the video's title this is, apart from artists and "full video".
    const covers = video.parts.map((part) => {
      const name = part.filter((word) => track.includes(word) || !(artists.has(word) || FILLER.has(word)));
      return name.length ? name.filter((word) => track.includes(word)).length / name.length : 0;
    });
    const cover = Math.max(...covers);
    // Several words in a row are no accident, however much else is in the title.
    const inARow =
      track.filter(tellsApart).length > 1 && video.parts.some((part) => ` ${part.join(" ")} `.includes(` ${track.join(" ")} `));
    return { item, cover, certain: named && (cover > 0.5 || inARow) };
  });

  const certain = matches.some((match) => match.certain);
  const pool = matches.filter((match) => match.certain === certain);
  const cover = Math.max(...pool.map((match) => match.cover));
  return { items: pool.filter((match) => match.cover === cover).map((match) => match.item), certain };
}

/** When each line that is sung only once starts, for comparing versions. Simpler and faster than parseLrc. */
function timesOf(item) {
  const times = new Map();
  const repeated = new Set();
  for (const [, minutes, seconds, text] of item.syncedLyrics.matchAll(/\[(\d+):([\d.]+)\]([^[\n]+)/g)) {
    const words = text.toLowerCase().replace(/[\s.,!?'’"()-]+/g, "");
    if (!words) continue;
    if (times.has(words)) repeated.add(words);
    times.set(words, minutes * 60 + Number(seconds));
  }
  repeated.forEach((words) => times.delete(words));
  return times;
}

/** How many seconds later `b` has the same lines, or null if it isn't the same all along. */
export function shiftBetween(a, b) {
  const shifts = [];
  for (const [words, time] of a) if (b.has(words)) shifts.push(b.get(words) - time);
  if (shifts.length < 4) return null;
  shifts.sort((x, y) => x - y);
  const middle = shifts[shifts.length >> 1];
  const steady = shifts.filter((shift) => Math.abs(shift - middle) <= 0.7).length;
  return steady >= shifts.length * 0.7 ? middle : null;
}

const SAME_TIMING = 0.6;

/** The item whose timing most of the others share. `items` come best first. */
function mostAgreed(items, times) {
  const agreeing = (item) =>
    items.filter((other) => {
      const shift = other === item ? null : shiftBetween(times(item), times(other));
      return shift !== null && Math.abs(shift) <= SAME_TIMING;
    }).length;
  return items.map((item) => [agreeing(item), item]).reduce((best, next) => (next[0] > best[0] ? next : best))[1];
}

/**
 * The best lyrics for a song of `duration` seconds: { item, synced, sure }, or null.
 *
 * People often copy the timing of the studio version to an entry with the length of the
 * music video, which may start with an intro. So for a `video`, an entry that is timed
 * differently from versions of another length is best, and one timed the same isn't sure.
 * With `far`, lines from a version of another length are given too, never as sure.
 */
export function pickBest(results, duration, { video = false, far = false } = {}) {
  const apart = (item) => difference(item, duration);
  const usable = results
    .filter((r) => r.syncedLyrics || r.plainLyrics)
    .sort((a, b) => apart(a) - apart(b));
  if (!usable.length) return null;

  const known = new Map();
  const times = (item) => {
    if (!known.has(item)) known.set(item, timesOf(item));
    return known.get(item);
  };
  const timed = usable.filter((r) => r.syncedLyrics);
  // Few enough to compare within the time a free Worker gets.
  const close = timed.filter((item) => apart(item) <= CLOSE).slice(0, 6);
  const others = timed.filter((item) => apart(item) > IN_STEP).slice(0, 3);

  if (close.length) {
    const shiftsOf = (item) => others.map((other) => shiftBetween(times(other), times(item))).filter((s) => s !== null);
    const copied = (item) => shiftsOf(item).some((shift) => Math.abs(shift) <= SAME_TIMING);
    const own = video ? close.filter((item) => shiftsOf(item).some((shift) => Math.abs(shift) >= 1) && !copied(item)) : [];
    const item = mostAgreed(own.length ? own : close, times);
    return { item, synced: true, sure: duration > 0 && !(video && copied(item)) };
  }
  if (timed.length && apart(timed[0]) <= IN_STEP) return { item: timed[0], synced: true, sure: false };
  if (timed.length && far) return { item: mostAgreed(timed.slice(0, 6), times), synced: true, sure: false };
  return { item: usable[0], synced: false, sure: false };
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

const isVideo = (title) => /\b(?:video|m\/?v)\b/i.test(title) && !/\blyrics?\b|\bvisuali[sz]er\b/i.test(title);

/** Ask LRCLIB. It refuses bursts, so wait a moment and try once more when it does. */
async function searchLrclib(params) {
  const ask = async () => {
    const url = `https://lrclib.net/api/search?${new URLSearchParams(params)}`;
    const results = await getJson(url, { headers: { "user-agent": "Ayrax/1.0" } });
    if (!Array.isArray(results)) return results;
    return results.map((item) => ({
      ...item,
      syncedLyrics: withoutWordTimes(item.syncedLyrics),
      plainLyrics: withoutWordTimes(item.plainLyrics)?.replace(/^(?:[^\S\n]*\[\d+:[\d:.]+\])+[^\S\n]*/gm, ""),
    }));
  };
  try {
    return await ask();
  } catch (error) {
    if (error.status !== 429 || error.retryAfter > 3) throw error;
    await new Promise((resolve) => setTimeout(resolve, (error.retryAfter || 1) * 1000));
    return ask();
  }
}

/**
 * Lyrics as { synced, sure, lines, plain }. When not `sure`, the lines may all be early or
 * late by the same amount, which the listener can correct in the app. `far` allows lines
 * from versions of quite another length, for apps that can do that; others get plain text.
 * `partial` is there when a site didn't answer, so asking again later may give better lyrics.
 * `video` is the video's ID; `song` and `map` are what the app knows, see videoTiming.js.
 */
export async function findLyrics(title, channel, duration, { far = false, video, song, map } = {}) {
  const seconds = parseDuration(duration);
  let failure = null;
  const timing =
    readTiming(map, song) ??
    (await markedTiming(video, seconds).catch((error) => {
      console.error("Video timing failed:", error.message);
      failure = error;
      return null;
    }));
  const target = timing?.length ?? seconds; // the length of the version to look for
  const about = readVideo(title, channel);
  const found = new Map(); // by LRCLIB's id, since searches overlap
  let songs = { items: [], certain: false };
  let searchFailed = false;

  for (const params of searchesFor(title, channel)) {
    try {
      const results = await searchLrclib(params);
      if (!Array.isArray(results)) continue;
      results.forEach((item) => found.set(item.id ?? item, item));
      songs = sameSongs([...found.values()], about, [seconds, target]);
    } catch (error) {
      console.error("Lyrics search failed:", error.message);
      failure = error;
      searchFailed = true;
      if (error.status === 429) break; // asking on would only make it worse
    }
    if (songs.certain && songs.items.some((item) => item.syncedLyrics && difference(item, target) <= CLOSE)) break;
  }

  const { items, certain } = songs;
  const partial = failure ? { partial: true } : {};
  let best = pickBest(items, seconds, { video: isVideo(title), far });
  if (!best) {
    // Not the same as a song without lyrics: the app tries again, or uses what it has.
    if (searchFailed) throw new HttpError(503, "The lyrics site didn't answer. Try again in a moment.");
    return { ...NO_LYRICS, ...partial };
  }
  let move = false;
  if (timing) {
    // Best are the song's own lyrics, moved to where the video has them.
    const own = pickBest(items, target);
    if (own.sure) best = own;
    move = own.sure || !best.sure;
  }
  let lines = best.synced ? parseLrc(best.item.syncedLyrics) : [];
  if (move) lines = moveLines(lines, timing);
  const plain = best.item.plainLyrics || parseLrc(best.item.syncedLyrics ?? "").map((line) => line.text).join("\n");
  return { synced: lines.length > 0, sure: certain && best.sure && lines.length > 0, lines, plain, ...partial };
}
