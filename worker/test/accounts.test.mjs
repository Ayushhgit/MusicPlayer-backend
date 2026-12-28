import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";

import { approveLogin, readIdToken } from "../src/accounts.js";
import worker from "../src/index.js";

crypto.subtle.timingSafeEqual ??= (a, b) => Buffer.from(a).equals(Buffer.from(b));
const migration = (name) => readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8");

/** D1's interface over a database in memory. */
function d1(db) {
  const run = ({ sql, args }) => {
    const statement = db.prepare(sql);
    if (statement.columns().length) return { results: statement.all(...args), meta: {} };
    return { results: [], meta: { changes: Number(statement.run(...args).changes) } };
  };
  const prepare = (sql, args = []) => ({
    sql, args,
    bind: (...next) => prepare(sql, next),
    run: async () => run({ sql, args }),
    all: async () => run({ sql, args }),
    first: async () => run({ sql, args }).results[0] ?? null,
  });
  return {
    prepare: (sql) => prepare(sql),
    batch: async (statements) => {
      db.exec("BEGIN");
      try {
        const results = statements.map(run);
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

const song = (id, more) => ({
  video_id: id.padEnd(11, "_"), title: `Song ${id}`, channel: "Artist", thumbnail: "", duration: "3:00", ...more,
});

/** A server with the owner's songs from before accounts. */
function setup() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  raw.exec(migration("0001_init"));
  raw.exec(`
    INSERT INTO liked (video_id, title, channel, thumbnail, duration) VALUES ('old________', 'Old', 'A', '', '3:00');
    INSERT INTO playlists (name) VALUES ('Mine');
    INSERT INTO playlist_songs (playlist_id, video_id, title, channel, thumbnail, duration)
      VALUES (1, 'old________', 'Old', 'A', '', '3:00');
    INSERT INTO history (video_id, title, channel, thumbnail, duration, play_count) VALUES ('old________', 'Old', 'A', '', '3:00', 7);`);
  raw.exec(migration("0002_accounts"));
  raw.exec("UPDATE users SET email = 'owner@example.com' WHERE id = 1");
  const env = { DB: d1(raw), APP_API_KEY: "key" };
  const call = async (method, path, { token, body, headers } = {}) => {
    const response = await worker.fetch(
      new Request(`https://sora.test${path}`, {
        method,
        headers: { "x-api-key": "key", "x-accounts": "1", ...(token && { authorization: `Bearer ${token}` }), ...headers },
        body: body && JSON.stringify(body),
      }),
      env
    );
    return { ...(await response.json()), status: response.status };
  };
  const signIn = async (email) => {
    const { id, secret } = await call("POST", "/auth/start", { body: {} });
    const { code } = await approveLogin(env.DB, { login: id }, async () => ({ id: `google-${email.toLowerCase()}`, email, name: email }));
    return call("POST", "/auth/finish", { body: { login: id, secret, code } });
  };
  return { raw, env, call, signIn };
}

test("the owner's songs wait for their email, and nobody else sees them", async () => {
  const { call, signIn } = setup();
  const friend = await signIn("friend@example.com");
  assert.deepEqual((await call("GET", "/playlist", friend)).results, []);
  assert.deepEqual((await call("GET", "/collections", friend)).results, []);

  const owner = await signIn("Owner@example.com");
  assert.equal(owner.user.id, 1);
  assert.equal((await call("GET", "/playlist", owner)).results[0].title, "Old");
  assert.equal((await call("GET", "/collections", owner)).results[0].song_count, 1);
  assert.equal((await signIn("owner@example.com")).user.id, 1, "and again later");
});

test("people can't reach each other's playlists", async () => {
  const { call, signIn } = setup();
  const owner = await signIn("owner@example.com");
  const friend = await signIn("friend@example.com");
  assert.equal((await call("GET", "/collections/1/songs", friend)).status, 404);
  assert.equal((await call("POST", "/collections/1/songs", { ...friend, body: song("x") })).status, 404);
  assert.equal((await call("PATCH", "/collections/1", { ...friend, body: { name: "Hi" } })).status, 404);
  assert.equal((await call("DELETE", "/collections/1/songs/old________", friend)).status, 404);
  await call("DELETE", "/collections/1", friend);
  assert.equal((await call("GET", "/collections/1/songs", owner)).results.length, 1);

  // The same song can be liked by both.
  await call("POST", "/playlist", { ...friend, body: song("old") });
  await call("DELETE", "/playlist/old________", friend);
  assert.equal((await call("GET", "/playlist", owner)).results.length, 1);
});

test("a login works once, and only with the secret, the code and the key", async () => {
  const { call, env } = setup();
  const { id, secret } = await call("POST", "/auth/start", { body: {} });
  const who = async () => ({ id: "g", email: "a@example.com" });
  assert.equal((await call("POST", "/auth/finish", { body: { login: id, secret, code: "x" } })).status, 410);
  const first = await approveLogin(env.DB, { login: id }, who);
  const { code } = await approveLogin(env.DB, { login: id }, who); // again, in another browser
  assert.equal((await call("POST", "/auth/finish", { body: { login: id, secret, code: first.code } })).status, 410);
  assert.equal((await call("POST", "/auth/finish", { body: { login: id, secret: "x", code } })).status, 410);
  assert.equal((await call("POST", "/auth/finish", { body: { login: id, secret, code }, headers: { "x-api-key": "no" } })).status, 401);
  // Typed by hand, the way the page shows it.
  const typed = `${code.slice(0, 5)} ${code.slice(5, 10)}`.toUpperCase();
  const { token } = await call("POST", "/auth/finish", { body: { login: id, secret, code: typed } });
  assert.equal((await call("POST", "/auth/finish", { body: { login: id, secret, code } })).status, 410);

  assert.equal((await call("GET", "/playlist", { token })).status, 200);
  await call("DELETE", "/auth/session", { token });
  assert.equal((await call("GET", "/playlist", { token })).status, 403);
});

test("a login that took too long is refused", async () => {
  const { call, env } = setup();
  const { id } = await call("POST", "/auth/start", { body: {} });
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 16 * 60 * 1000 });
  await assert.rejects(approveLogin(env.DB, { login: id }, async () => ({ id: "g", email: "a@b.c" })), { status: 410 });
  mock.timers.reset();
});

test("the app from before accounts works until the owner signs in", async () => {
  const { env, signIn } = setup();
  const headers = { "x-api-key": "key" };
  const ask = () => worker.fetch(new Request("https://sora.test/playlist", { headers }), env).then((r) => r.status);
  assert.equal(await ask(), 200);
  await signIn("friend@example.com");
  assert.equal(await ask(), 200);
  await signIn("owner@example.com");
  assert.equal(await ask(), 403);
});

test("adds up listening, once per batch, and per person", async () => {
  const { call, signIn } = setup();
  const owner = await signIn("owner@example.com");
  const friend = await signIn("friend@example.com");
  const today = new Date().toISOString().slice(0, 10);
  const heard = (id, seconds, plays, day = today) => ({ ...song(id), day, seconds, plays, at: `${day}T00:00:00Z` });
  const first = { id: "1", entries: [heard("a", 60, 1), heard("b", 200, 2), heard("c", 8, 0)] };
  assert.equal((await call("POST", "/listening", { ...friend, body: first })).status, 200);
  await call("POST", "/listening", { ...friend, body: first }); // sent again
  await call("POST", "/listening", { ...friend, body: { id: "2", entries: [heard("a", 30, 1), heard("a", 100, 4, "2026-01-05")] } });

  const ever = await call("GET", "/stats", friend);
  assert.deepEqual([ever.seconds, ever.plays, ever.songs, ever.since], [398, 8, 2, "2026-01-05"]);
  assert.deepEqual(ever.top.map((s) => [s.title, s.plays, s.seconds]), [["Song a", 6, 190], ["Song b", 2, 200]]);
  assert.equal(ever.days.length, 2);
  const week = await call("GET", `/stats?from=${today}`, friend);
  assert.deepEqual([week.seconds, week.plays], [298, 4]);
  assert.equal((await call("GET", "/history/most-played", friend)).results[0].play_count, 6);

  // Plays from before there were days only count towards "ever".
  assert.deepEqual((await call("GET", "/stats", owner)).top.map((s) => s.plays), [7]);
  assert.deepEqual((await call("GET", `/stats?from=${today}`, owner)).top, []);
  assert.equal((await call("GET", "/stats", owner)).since, null);
});

test("refuses listening that makes no sense", async () => {
  const { call, signIn } = setup();
  const friend = await signIn("friend@example.com");
  const send = (entry) => call("POST", "/listening", { ...friend, body: { id: "1", entries: [entry] } }).then((r) => r.status);
  assert.equal(await send({ ...song("a"), day: "2999-01-01", seconds: 1 }), 422);
  assert.equal(await send({ ...song("a"), seconds: 1 }), 422);
  assert.equal(await send({ day: "2026-01-01" }), 422);
});

test("taste comes along, and deleting an account takes everything with it", async () => {
  const { raw, call, signIn } = setup();
  const owner = await signIn("owner@example.com");
  assert.equal((await call("GET", "/taste", owner)).taste, null);
  await call("POST", "/taste", { ...owner, body: { taste: { songs: {} } } });
  assert.deepEqual((await call("GET", "/taste", owner)).taste, { songs: {} });
  const friend = await signIn("friend@example.com");
  await call("POST", "/playlist", { ...friend, body: song("a") });

  assert.equal((await call("DELETE", "/account", owner)).status, 200);
  assert.equal((await call("GET", "/playlist", owner)).status, 403);
  for (const table of ["playlists", "playlist_songs", "history", "listening", "tastes"]) {
    assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
  assert.equal((await call("GET", "/playlist", friend)).results.length, 1);
});

test("a login link leads to Google and back to this server", async () => {
  const get = (path) => worker.fetch(new Request(`https://sora.test${path}`), {});
  const login = "a".repeat(64);
  const response = await get(`/sign-in?login=${login}`);
  assert.equal(response.status, 302);
  const to = new URL(response.headers.get("location"));
  assert.equal(to.host, "accounts.google.com");
  assert.equal(to.searchParams.get("redirect_uri"), "https://sora.test/signed-in");
  assert.equal(to.searchParams.get("state"), login);

  const wrong = await get("/sign-in?login=%3Cscript%3Ealert(1)%3C/script%3E");
  assert.equal(wrong.status, 200);
  assert.doesNotMatch(await wrong.text(), /alert/);
  assert.match(await (await get("/signed-in")).text(), /auth\/approve/);
});

test("only takes real, current tokens for this app", async () => {
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
  const pair = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k" };
  mock.method(globalThis, "fetch", async () => Response.json({ keys: [jwk] }));
  const encode = (value) => Buffer.from(value).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const good = {
    aud: "sora-music-4d739", iss: "https://securetoken.google.com/sora-music-4d739", sub: "f1", iat: now, exp: now + 3600,
    email: "a@example.com", email_verified: true, firebase: { sign_in_provider: "google.com", identities: { "google.com": ["u1"] } },
  };
  const sign = async (claims, header = {}) => {
    const data = `${encode(JSON.stringify({ alg: "RS256", kid: "k", ...header }))}.${encode(JSON.stringify({ ...good, ...claims }))}`;
    return `${data}.${encode(new Uint8Array(await crypto.subtle.sign(algorithm, pair.privateKey, new TextEncoder().encode(data))))}`;
  };
  assert.equal((await readIdToken(await sign({}))).id, "u1");
  const [head, , signature] = (await sign({})).split(".");
  const forged = `${head}.${encode(JSON.stringify({ ...good, email: "b@example.com" }))}.${signature}`;
  const refused = [
    forged, "nonsense", undefined,
    await sign({ aud: "other" }), await sign({ iss: "other" }), await sign({ exp: now - 1 }), await sign({ firebase: { sign_in_provider: "google.com" } }),
    await sign({ email_verified: false }), await sign({ firebase: { ...good.firebase, sign_in_provider: "password" } }),
    await sign({}, { alg: "none" }), await sign({}, { kid: "other" }),
  ];
  for (const token of refused) await assert.rejects(readIdToken(token), { status: 401 });
  mock.restoreAll();
});
