import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { runInNewContext } from "node:vm";

import { makeRooms } from "./rooms.mjs";
import { approveLogin, readIdToken } from "../src/accounts.js";
import worker, { Devices, Jam } from "../src/index.js";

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
  raw.exec("UPDATE users SET email = 'owner@example.com', last_batch = 'before' WHERE id = 1");
  raw.exec("INSERT INTO logins (id, secret_hash, created_at) VALUES ('waiting', 'x', 1)");
  raw.exec(migration("0003_retries"));
  const env = { DB: d1(raw), APP_API_KEY: "key" };
  const rooms = makeRooms({ Devices, Jam });
  const call = async (method, path, { token, body, headers } = {}) => {
    const response = await worker.fetch(
      new Request(`https://sora.test${path}`, {
        method,
        headers: { "x-api-key": "key", "x-accounts": "1", ...(token && { authorization: `Bearer ${token}` }), ...headers },
        body: body && JSON.stringify(body),
      }),
      env,
      { exports: rooms }
    );
    if (response.webSocket) return { socket: response.webSocket, status: response.status };
    return { ...(await response.json()), status: response.status };
  };
  const signIn = async (email) => {
    const { id, secret } = await call("POST", "/auth/start", { body: {} });
    const { code } = await approveLogin(env.DB, { login: id }, async () => ({ id: `google-${email.toLowerCase()}`, email, name: email }));
    return call("POST", "/auth/finish", { body: { login: id, secret, code } });
  };
  return { raw, env, rooms, call, signIn };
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

test("the database keeps everything when it learns about retries", async () => {
  const { raw, call, signIn } = setup();
  const count = (table) => raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  for (const table of ["users", "logins", "liked", "playlists", "playlist_songs", "history", "listening"]) {
    assert.equal(count(table), 1, table);
  }
  assert.deepEqual({ ...raw.prepare("SELECT id, name, user_id, request_id FROM playlists").get() }, { id: 1, name: "Mine", user_id: 1, request_id: null });
  assert.equal(raw.prepare("SELECT tries FROM logins").get().tries, 0);
  assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);

  // The batch the old server saved last still counts once.
  const owner = await signIn("owner@example.com");
  const entry = { ...song("a"), day: "2026-01-05", seconds: 60, plays: 1 };
  await call("POST", "/listening", { ...owner, body: { id: "before", entries: [entry] } });
  assert.equal((await call("GET", "/stats", owner)).seconds, 0);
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

test("says when a code is wrong, and ends the login after ten", async () => {
  const { call, env } = setup();
  const who = async () => ({ id: "g", email: "a@example.com" });
  const start = async () => {
    const { id, secret } = await call("POST", "/auth/start", { body: {} });
    const { code } = await approveLogin(env.DB, { login: id }, who);
    return { finish: (more) => call("POST", "/auth/finish", { body: { login: id, secret, code, ...more } }) };
  };

  const one = await start();
  for (let i = 0; i < 9; i++) {
    const { status, detail } = await one.finish({ code: "wrong" });
    assert.deepEqual([status, detail], [410, "That code isn't right. Check it and try again."]);
  }
  // Without the secret nothing is said, and nobody can use up someone else's tries.
  for (let i = 0; i < 3; i++) assert.match((await one.finish({ secret: "x" })).detail, /took too long/);
  assert.equal((await one.finish()).status, 200);

  const two = await start();
  const answers = await Promise.all(Array.from({ length: 12 }, () => two.finish({ code: "wrong" })));
  assert.equal(answers.filter(({ detail }) => /isn't right/.test(detail)).length, 9);
  assert.equal(answers.filter(({ detail }) => /Too many/.test(detail)).length, 1);
  assert.match((await two.finish()).detail, /took too long/);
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

test("stats can end on a day, which is included", async () => {
  const { call, signIn } = setup();
  const friend = await signIn("friend@example.com");
  const heard = (id, day, seconds) => ({ ...song(id), day, seconds, plays: 1, at: `${day}T10:00:00Z` });
  const entries = [heard("a", "2026-01-31", 60), heard("b", "2026-02-01", 100), heard("a", "2026-02-01", 20), heard("c", "2026-02-02", 5)];
  await call("POST", "/listening", { ...friend, body: { id: "1", entries } });

  const day = await call("GET", "/stats?from=2026-02-01&to=2026-02-01", friend);
  assert.deepEqual([day.seconds, day.plays, day.songs, day.since], [120, 2, 2, "2026-01-31"]);
  assert.deepEqual(day.days, [{ day: "2026-02-01", seconds: 120 }]);
  assert.deepEqual(day.top.map((s) => [s.title, s.plays, s.seconds]), [["Song b", 1, 100], ["Song a", 1, 20]]);

  const until = await call("GET", "/stats?to=2026-02-01", friend);
  assert.deepEqual([until.seconds, until.days.length, until.top.length], [180, 2, 2]);
  const none = await call("GET", "/stats?from=2026-03-01&to=2026-03-01", friend);
  assert.deepEqual([none.seconds, none.days, none.top, none.since], [0, [], [], "2026-01-31"]);
  assert.equal((await call("GET", "/stats?from=2026-02-01", friend)).seconds, 125);
  for (const to of ["2026-02-30", "today", "2026-2-1"]) assert.equal((await call("GET", `/stats?to=${to}`, friend)).status, 422);
});

test("counts batches once when two devices take turns or send at the same time", async () => {
  const { raw, call, signIn } = setup();
  const friend = await signIn("friend@example.com");
  const owner = await signIn("owner@example.com");
  const send = (id, who = friend) =>
    call("POST", "/listening", { ...who, body: { id, entries: [{ ...song("a"), day: "2026-01-05", seconds: 10, plays: 1 }] } });
  for (const id of ["phone", "laptop", "phone", "laptop"]) await send(id);
  await Promise.all([send("both"), send("both"), send("both")]);
  const { seconds, plays } = await call("GET", "/stats", friend);
  assert.deepEqual([seconds, plays], [30, 3]);
  assert.equal((await call("GET", "/history/most-played", friend)).results[0].play_count, 3);
  await send("phone", owner); // someone else's with the same ID
  assert.equal((await call("GET", "/stats", owner)).seconds, 10);

  const ids = () => raw.prepare("SELECT id FROM listening_batches ORDER BY id").all().map((row) => row.id);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 31 * 24 * 60 * 60 * 1000 });
  await send("later");
  mock.timers.reset();
  assert.deepEqual(ids(), ["later"]);
});

test("leaves out listening that makes no sense, and keeps the rest", async () => {
  const { call, signIn } = setup();
  const friend = await signIn("friend@example.com");
  const send = (body) => call("POST", "/listening", { ...friend, body }).then((r) => r.status);
  const good = { ...song("a"), day: "2026-01-05", seconds: 10, plays: 1 };
  const bad = [
    { ...good, day: "2999-01-01" }, { ...good, day: undefined }, { ...good, day: "2026-13-01" }, { ...good, day: "2026-02-31" },
    { ...good, day: ["2026-01-05"] }, { ...good, video_id: "x" }, { ...good, title: { toString: 1 } }, { day: "2026-01-05" }, null, 7,
  ];
  assert.equal(await send({ id: "1", entries: [...bad, good, { ...good, at: "nonsense" }] }), 200);
  assert.equal((await call("GET", "/stats", friend)).seconds, 20);
  assert.equal(await send({ id: "2", entries: bad }), 200);

  for (const body of [{ entries: [good] }, { id: 5, entries: [good] }, { id: "3" }, { id: "3", entries: Array(201).fill(good) }]) {
    assert.equal(await send(body), 422);
  }
  assert.equal((await call("GET", "/stats", friend)).seconds, 20);
});

test("makes a playlist once, however often it is asked", async () => {
  const { call, signIn } = setup();
  const owner = await signIn("owner@example.com");
  const friend = await signIn("friend@example.com");
  const make = (body, who = friend) => call("POST", "/collections", { ...who, body: { name: "Run", songs: [song("a"), song("b")], ...body } });
  const [{ collection }, ...again] = await Promise.all([1, 2, 3].map(() => make({ request_id: "r1" })));
  assert.deepEqual(again.map((r) => [r.status, r.collection.id]), [[200, collection.id], [200, collection.id]]);

  // What happened to it since stays.
  await call("DELETE", `/collections/${collection.id}/songs/a__________`, friend);
  await make({ request_id: "r1" });
  assert.equal((await call("GET", `/collections/${collection.id}/songs`, friend)).results.length, 1);

  assert.notEqual((await make({ request_id: "r1" }, owner)).collection.id, collection.id);
  await make({});
  await make({});
  assert.equal((await call("GET", "/collections", friend)).results.length, 3);
  for (const request_id of ["", 5, "x".repeat(101)]) assert.equal((await make({ request_id })).status, 422);
});

test("taste comes along, and deleting an account takes everything with it", async () => {
  const { raw, call, signIn } = setup();
  const owner = await signIn("owner@example.com");
  assert.equal((await call("GET", "/taste", owner)).taste, null);
  await call("POST", "/taste", { ...owner, body: { taste: { songs: {} } } });
  await call("POST", "/listening", { ...owner, body: { id: "1", entries: [] } });
  assert.deepEqual((await call("GET", "/taste", owner)).taste, { songs: {} });
  const friend = await signIn("friend@example.com");
  await call("POST", "/playlist", { ...friend, body: song("a") });

  assert.equal((await call("DELETE", "/account", owner)).status, 200);
  assert.equal((await call("GET", "/playlist", owner)).status, 403);
  for (const table of ["playlists", "playlist_songs", "history", "listening", "listening_batches", "tastes"]) {
    assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
  assert.equal((await call("GET", "/playlist", friend)).results.length, 1);
});

test("live connections are for people who are signed in, each in their own room", async () => {
  const { call, signIn, rooms } = setup();
  const live = { headers: { upgrade: "websocket" } };
  assert.equal((await call("GET", "/live", live)).status, 403);
  const mia = await signIn("mia@example.com");
  const leo = await signIn("leo@example.com");
  assert.equal((await call("GET", "/live", mia)).status, 426);
  const say = async ({ socket }, message) => {
    const heard = [];
    socket.hears = (text) => heard.push(JSON.parse(text));
    socket.send(JSON.stringify(message));
    for (let i = 0; i < 9; i++) await new Promise((done) => setImmediate(done));
    return heard;
  };
  const hello = (id) => ({ t: "hello", device: { id, name: id, kind: "phone" } });
  const phone = await call("GET", "/live", { ...mia, ...live });
  assert.equal(phone.status, 101);
  assert.equal((await say(phone, hello("one")))[0].devices.length, 1);
  assert.equal((await say(await call("GET", "/live", { ...leo, ...live }), hello("two")))[0].devices.length, 1);

  const { code } = await call("POST", "/jams", { ...mia, body: { kind: "jam" } });
  const path = `/jams/${code}`;
  assert.equal((await call("GET", path, live)).status, 403);
  await say(await call("GET", path, { ...mia, ...live }), hello("one"));
  const heard = await say(await call("GET", path, { ...leo, ...live }), hello("two"));
  const { people } = heard.find(({ t }) => t === "people");
  assert.deepEqual(people.map(({ person, mine }) => [person, mine]), [["mia@example.com", false], ["leo@example.com", true]]);
  assert.equal((await call("GET", "/jams/nonsense!", { ...leo, ...live })).status, 404);
  const nobody = await say(await call("GET", "/jams/aaaaaaaa", { ...leo, ...live }), hello("two"));
  assert.deepEqual(nobody, [{ t: "over" }]);

  assert.equal((await call("DELETE", "/account", mia)).status, 200);
  assert.equal(phone.socket.readyState, 3);
});

test("an invitation opens the app, or shows the code", async () => {
  const response = await worker.fetch(new Request("https://sora.test/jam/abcd2345"), {});
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  const html = await response.text();
  assert.ok(html.includes("abcd2345"));
  assert.equal((await worker.fetch(new Request("https://sora.test/jam/ABC"), {})).status, 401);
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

test("the page opens the app on phones, and shows the code on computers", async () => {
  const html = await (await worker.fetch(new Request("https://sora.test/signed-in"), {})).text();
  const script = html.match(/<script[^>]*>(.*)<\/script>/s)[1];
  /** Run the page's script the way this browser would. */
  const open = async (userAgent, maxTouchPoints = 0) => {
    const elements = {};
    const location = { hash: "#access_token=t&state=s", pathname: "/signed-in", origin: "https://sora.test", href: "" };
    const copied = [];
    await runInNewContext(`(async () => {${script}})()`, {
      URLSearchParams, location, history: { replaceState() {} },
      document: { querySelector: (name) => (elements[name] ??= { hidden: true, textContent: "" }) },
      navigator: { userAgent, maxTouchPoints, clipboard: { writeText: async (text) => copied.push(text) } },
      fetch: async (url) => Response.json(url === "/auth/approve" ? { code: "0123456789abcdef" } : { idToken: "i" }),
    });
    return { ...elements, location, copied };
  };

  const linux = "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0";
  for (const page of [await open("Mozilla/5.0 (Linux; Android 15) Chrome/140.0 Mobile"), await open(linux, 5)]) {
    assert.equal(page.location.href, "sora-music://signed-in?code=0123456789abcdef");
    assert.equal(page.a.hidden, false);
    assert.match(page.small.textContent, /type 01234 56789$/);
    assert.equal(page.output, undefined);
  }
  for (const page of [await open("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0", 10), await open(linux)]) {
    assert.equal(page.location.href, "");
    assert.equal(page.a.hidden, true);
    assert.match(page.p.textContent, /Type this code in Sora on your computer/);
    assert.deepEqual([page.output.textContent, page.output.hidden, page.button.hidden], ["01234 56789", false, false]);
    await page.button.onclick();
    assert.deepEqual([page.copied, page.button.textContent], [["01234 56789"], "Copied"]);
  }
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
