import { djClip, recommend } from "./ai.js";
import { HttpError } from "./http.js";
import * as library from "./library.js";
import { findLyrics } from "./lyrics.js";
import { romanizeLyrics } from "./romanize.js";
import { searchSongs } from "./search.js";
import { readSpotify } from "./spotify.js";
import { YOUTUBE_CLIENTS } from "./youtube.js";

const OK = { status: "ok" };
const VIDEO = "([\\w-]{11})";

const required = (params, name, max = 200) => {
  const value = params.get(name)?.trim();
  if (!value) throw new HttpError(422, `Missing "${name}"`);
  return value.slice(0, max);
};
const limitOf = (params, fallback) => Math.min(Math.max(parseInt(params.get("limit")) || fallback, 1), 50);

/**
 * [method, path pattern, handler]. Handlers get { env, db, params, body } and then the captured path parts, and return a Response or something to send as JSON.
 */
const ROUTES = [
  ["GET", "/youtube-clients", () => YOUTUBE_CLIENTS],
  // Only for when YouTube refuses the phone's own search.
  ["GET", "/search", async ({ env, params }) => ({ results: await searchSongs(env, required(params, "q")) })],

  ["GET", "/lyrics", async ({ env, params }) =>
    romanizeLyrics(
      env,
      await findLyrics(required(params, "title", 500), params.get("artist") ?? "", params.get("duration") ?? "", {
        far: params.get("far") === "1",
      })
    )],

  ["GET", "/playlist", async ({ db }) => ({ results: await library.liked(db) })],
  ["POST", "/playlist", ({ db, body }) => library.like(db, library.toSong(body)).then(() => OK)],
  ["DELETE", `/playlist/${VIDEO}`, ({ db }, videoId) => library.unlike(db, videoId).then(() => OK)],

  ["GET", "/history/recent", async ({ db, params }) => ({ results: await library.recent(db, limitOf(params, 20)) })],
  ["GET", "/history/most-played", async ({ db, params }) => ({
    results: await library.mostPlayed(db, limitOf(params, 20)),
  })],
  ["GET", "/history/stats", ({ db }) => library.stats(db)],
  ["POST", "/history", ({ db, body }) => library.logPlay(db, library.toSong(body)).then(() => OK)],

  ["GET", "/collections", async ({ db }) => ({ results: await library.playlists(db) })],
  ["POST", "/collections", async ({ db, body }) => ({ collection: await library.createPlaylist(db, body) })],
  ["PATCH", "/collections/(\\d+)", ({ db, body }, id) => library.renamePlaylist(db, id, body.name).then(() => OK)],
  ["DELETE", "/collections/(\\d+)", ({ db }, id) => library.deletePlaylist(db, id).then(() => OK)],
  ["GET", "/collections/(\\d+)/songs", async ({ db }, id) => ({ results: await library.playlistSongs(db, id) })],
  ["POST", "/collections/(\\d+)/songs", async ({ db, body }, id) => ({
    duplicate: !(await library.addToPlaylist(db, id, library.toSong(body))),
  })],
  ["DELETE", `/collections/(\\d+)/songs/${VIDEO}`, ({ db }, id, videoId) =>
    library.removeFromPlaylist(db, id, videoId).then(() => OK)],

  // These two return searches, which the app runs itself.
  ["GET", "/spotify", ({ params }) => readSpotify(required(params, "url", 500))],
  ["POST", "/ai/autoplay", async ({ env, body }) => {
    if (!Array.isArray(body.recent_songs) || !body.recent_songs.length) throw new HttpError(422, "Missing songs");
    const count = Math.min(Math.max(parseInt(body.count) || 5, 1), 20);
    const avoid = (Array.isArray(body.avoid) ? body.avoid : [])
      .filter((name) => typeof name === "string")
      .slice(0, 40)
      .map((name) => name.slice(0, 200));
    return { queries: await recommend(env, body.recent_songs.slice(0, 10), { avoid, count }) };
  }],
  ["POST", "/ai/dj-transition", ({ env, body }) => {
    if (!body.next_song) throw new HttpError(422, "Missing the next song");
    return djClip(env, body.previous_song, body.next_song);
  }],
].map(([method, path, handler]) => ({ method, pattern: new RegExp(`^${path}$`), handler }));

async function sameKey(given, expected) {
  // Hashing first gives both the same length, which the comparison needs.
  const digest = (text) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return crypto.subtle.timingSafeEqual(await digest(given), await digest(expected));
}

async function readBody(request) {
  if (request.method !== "POST" && request.method !== "PATCH") return undefined;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") throw new HttpError(422, "Expected JSON");
  return body;
}

async function handle(request, env) {
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === "/" || pathname === "/health") return { name: "Ayrax", ...OK };

  // Without a key set on the server, nobody gets in.
  if (!env.APP_API_KEY || !(await sameKey(request.headers.get("x-api-key") ?? "", env.APP_API_KEY))) {
    throw new HttpError(401, "This app isn't allowed to use the server");
  }

  for (const { method, pattern, handler } of ROUTES) {
    const match = method === request.method && pathname.match(pattern);
    if (match) {
      const body = await readBody(request);
      return handler({ env, db: env.DB, params: searchParams, body }, ...match.slice(1));
    }
  }
  throw new HttpError(404, "Not found");
}

export default {
  async fetch(request, env) {
    try {
      const result = await handle(request, env);
      return result instanceof Response ? result : Response.json(result);
    } catch (error) {
      if (error instanceof HttpError) return Response.json({ detail: error.message }, { status: error.status });
      console.error(error.stack);
      return Response.json({ detail: "Something went wrong on the server." }, { status: 500 });
    }
  },
};
