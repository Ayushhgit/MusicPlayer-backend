import { getJson } from "./http.js";

/**
 * Music videos often start with a scene, or stop the music for one, while lyrics are timed
 * for the song itself. A timing says which parts of the song are where in the video:
 * { length, pieces: [{ song, video, length }] }, all in seconds, `length` being the song's.
 *
 * The app knows it for many videos, from YouTube Music's answers about what to play next.
 * For others there is SponsorBlock, where people mark the parts of videos without music.
 */
const SPONSORBLOCK = "https://sponsor.ajay.app/api/skipSegments/";
const SHORTEST = 0.5; // seconds; less isn't worth a piece

/** Read the app's "song,video,length;..." and the song's length. Returns null unless it makes sense. */
export function readTiming(text, length) {
  if (!text || !(Number(length) > 0)) return null;
  const pieces = text.split(";", 50).map((piece) => {
    const [song, video, seconds] = piece.split(",").map(Number);
    return { song, video, length: seconds };
  });
  if (!pieces.every((p) => p.song >= 0 && p.video >= 0 && p.length > 0)) return null;
  return { length: Number(length), pieces: pieces.sort((a, b) => a.song - b.song) };
}

/** What is left of a video of `duration` seconds without the parts that aren't music. */
export function timingWithout(sections, duration) {
  const pieces = [];
  let video = 0;
  let song = 0;
  const keepUntil = (end) => {
    if (end - video < SHORTEST) return;
    pieces.push({ song, video, length: end - video });
    song += end - video;
  };
  for (const [start, end] of [...sections].sort((a, b) => a[0] - b[0])) {
    keepUntil(Math.min(start, duration));
    video = Math.max(video, end);
  }
  keepUntil(duration);
  return pieces.length ? { length: song, pieces } : null;
}

/**
 * The timing of a video by what people marked, or null. Throws when SponsorBlock doesn't
 * answer, which isn't the same. Only the start of the ID's hash is sent.
 */
export async function markedTiming(videoId, duration) {
  if (!/^[\w-]{11}$/.test(videoId ?? "") || !duration) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(videoId));
  const prefix = Array.from(new Uint8Array(digest).slice(0, 3), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 5);
  const videos = await getJson(`${SPONSORBLOCK}${prefix}?category=music_offtopic`, { timeout: 4000 }).catch((error) => {
    if (error.status === 404) return []; // nothing is marked
    throw error;
  });
  const segments = (videos.find((video) => video.videoID === videoId)?.segments ?? []).filter(
    // Marked before the video was replaced by a longer or shorter one.
    (s) => s.votes >= 0 && (!s.videoDuration || Math.abs(s.videoDuration - duration) <= 3)
  );
  return segments.length ? timingWithout(segments.map((s) => s.segment), duration) : null;
}

/** Move lines timed for the song to where they are in the video. Lines the video leaves out are dropped. */
export function moveLines(lines, { pieces }) {
  const moved = [];
  for (const line of lines) {
    const at = pieces.findLastIndex((p) => p.song <= line.time + SHORTEST);
    const piece = pieces[Math.max(at, 0)];
    const leftOut = at >= 0 && at < pieces.length - 1 && line.time > piece.song + piece.length + SHORTEST;
    if (leftOut) continue;
    const time = Math.max(0, line.time - piece.song + piece.video);
    moved.push({ ...line, time: Math.round(time * 100) / 100 });
  }
  return moved.sort((a, b) => a.time - b.time);
}
