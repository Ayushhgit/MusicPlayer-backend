import * as accounts from "./accounts.js";
import { recommend } from "./ai.js";
import { HttpError } from "./http.js";
import * as library from "./library.js";
import { CODE, createJam, forgetDevices, joinDevices, joinJam } from "./live/index.js";
import { invitePage } from "./live/invitePage.js";
import { loadTaste, saveListening, saveTaste, stats } from "./listening.js";
import { findLyrics } from "./lyrics.js";
import { romanizeLyrics } from "./romanize.js";
import { searchSongs } from "./search.js";
import { askGoogle, returnPage } from "./signInPage.js";
import { readSpotify } from "./spotify.js";
import { YOUTUBE_CLIENTS } from "./youtube.js";

export { Devices, Jam } from "./live/index.js";

const OK = { status: "ok" };
const VIDEO = "([\\w-]{11})";

const required = (params, name, max = 200) => {
  const value = params.get(name)?.trim();
  if (!value) throw new HttpError(422, `Missing "${name}"`);
  return value.slice(0, max);
};
const limitOf = (params, fallback) => Math.min(Math.max(parseInt(params.get("limit")) || fallback, 1), 50);

/**
 * [method, path pattern, handler]. Handlers get { env, db, rooms, params, body, request, user } and
 * then the captured path parts, and return a Response or something to send as JSON.
 */
// For the browser, which has no key.
const OPEN = [
  ["GET", "/sign-in", ({ params, request }) => askGoogle(params.get("login"), new URL(request.url).origin)],
  ["GET", "/signed-in", () => returnPage()],
  ["POST", "/auth/approve", ({ db, body }) => accounts.approveLogin(db, body)],
  ["GET", `/jam/${CODE}`, (_, code) => invitePage(code)],
];

// For the app, whoever is using it.
const SHARED = [
  ["POST", "/auth/start", ({ db }) => accounts.startLogin(db)],
  ["POST", "/auth/finish", ({ db, body }) => accounts.finishLogin(db, body)],

  ["GET", "/youtube-clients", () => YOUTUBE_CLIENTS],
  // Only for when YouTube refuses the phone's own search.
  ["GET", "/search", async ({ env, params }) => ({ results: await searchSongs(env, required(params, "q")) })],

  ["GET", "/lyrics", async ({ env, params }) =>
    romanizeLyrics(
      env,
      await findLyrics(required(params, "title", 500), params.get("artist") ?? "", params.get("duration") ?? "", {
        far: params.get("far") === "1",
        video: params.get("id"),
        song: params.get("song"),
        map: params.get("map"),
      })
    )],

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
];

// For someone who is signed in. `user` is their ID.
const PERSONAL = [
  ["DELETE", "/auth/session", ({ db, request }) => accounts.signOut(db, request).then(() => OK)],
  ["DELETE", "/account", async (context) => {
    await forgetDevices(context); // first, as nobody can ask for it again without the account
    await accounts.deleteAccount(context.db, context.user);
    return OK;
  }],

  // Live connections, see src/live.
  ["GET", "/live", joinDevices],
  ["POST", "/jams", createJam],
  ["GET", `/jams/${CODE}`, joinJam],

  ["GET", "/playlist", async ({ db, user }) => ({ results: await library.liked(db, user) })],
  ["POST", "/playlist", ({ db, user, body }) => library.like(db, user, library.toSong(body)).then(() => OK)],
  ["DELETE", `/playlist/${VIDEO}`, ({ db, user }, videoId) => library.unlike(db, user, videoId).then(() => OK)],

  ["GET", "/history/recent", async ({ db, user, params }) => ({
    results: await library.recent(db, user, limitOf(params, 20)),
  })],
  ["GET", "/history/most-played", async ({ db, user, params }) => ({
    results: await library.mostPlayed(db, user, limitOf(params, 20)),
  })],
  ["GET", "/history/stats", ({ db, user }) => library.totals(db, user)],
  ["POST", "/history", ({ db, user, body }) => library.logPlay(db, user, library.toSong(body)).then(() => OK)],
  ["POST", "/listening", ({ db, user, body }) => saveListening(db, user, body).then(() => OK)],
  ["GET", "/stats", ({ db, user, params }) => stats(db, user, params.get("from"), params.get("to"))],
  ["GET", "/taste", ({ db, user }) => loadTaste(db, user)],
  ["POST", "/taste", ({ db, user, body }) => saveTaste(db, user, body).then(() => OK)],

  ["GET", "/collections", async ({ db, user }) => ({ results: await library.playlists(db, user) })],
  ["POST", "/collections", async ({ db, user, body }) => ({ collection: await library.createPlaylist(db, user, body) })],
  ["PATCH", "/collections/(\\d+)", ({ db, user, body }, id) =>
    library.renamePlaylist(db, user, id, body.name).then(() => OK)],
  ["DELETE", "/collections/(\\d+)", ({ db, user }, id) => library.deletePlaylist(db, user, id).then(() => OK)],
  ["GET", "/collections/(\\d+)/songs", async ({ db, user }, id) => ({
    results: await library.playlistSongs(db, user, id),
  })],
  ["POST", "/collections/(\\d+)/songs", async ({ db, user, body }, id) => ({
    duplicate: !(await library.addToPlaylist(db, user, id, library.toSong(body))),
  })],
  ["DELETE", `/collections/(\\d+)/songs/${VIDEO}`, ({ db, user }, id, videoId) =>
    library.removeFromPlaylist(db, user, id, videoId).then(() => OK)],
];

const compile = (routes) =>
  routes.map(([method, path, handler]) => ({ method, pattern: new RegExp(`^${path}$`), handler }));
const [open, shared, personal] = [OPEN, SHARED, PERSONAL].map(compile);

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

async function handle(request, env, rooms) {
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === "/" || pathname === "/health") return { name: "Sora", ...OK };

  const db = env.DB;
  /** Answer with the matching route, if one of these is. */
  const answer = async (routes, user) => {
    for (const { method, pattern, handler } of routes) {
      const match = method === request.method && pathname.match(pattern);
      if (!match) continue;
      const context = { env, db, rooms, params: searchParams, request, user: await user?.() };
      return handler({ ...context, body: await readBody(request) }, ...match.slice(1));
    }
    return undefined;
  };

  const page = await answer(open);
  if (page) return page;

  // Without a key set on the server, nobody gets in.
  if (!env.APP_API_KEY || !(await sameKey(request.headers.get("x-api-key") ?? "", env.APP_API_KEY))) {
    throw new HttpError(401, "This app isn't allowed to use the server");
  }
  const result =
    (await answer(shared)) ??
    (await answer(personal, async () => {
      const user = await accounts.whoIs(db, request);
      if (!user) throw new HttpError(403, "Sign in to use this");
      return user;
    }));
  if (result === undefined) throw new HttpError(404, "Not found");
  return result;
}

export default {
  async fetch(request, env, { exports: rooms } = {}) {
    try {
      const result = await handle(request, env, rooms);
      return result instanceof Response ? result : Response.json(result);
    } catch (error) {
      if (error instanceof HttpError) return Response.json({ detail: error.message }, { status: error.status });
      console.error(error.stack);
      return Response.json({ detail: "Something went wrong on the server." }, { status: 500 });
    }
  },
};
