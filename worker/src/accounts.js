import { HttpError } from "./http.js";

/**
 * Signing in with Google, through the browser of the phone or computer:
 *   1. The app starts a login and gets its ID and a secret.
 *   2. The browser opens /sign-in with the ID, which leads to Google and back to /signed-in.
 *   3. That page has Firebase confirm who this is, trades its proof for a code, and opens
 *      the app with it. On a computer it shows the code, to type in the app.
 *   4. The app trades the code and its secret for a session.
 * The code alone is useless to whoever sees it, and so is a login link sent to someone
 * else, since the code goes to the browser that signed in.
 */
const PROJECT = "sora-music-4d739";
const LOGIN_TIME = 15 * 60 * 1000;
const KEYS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const MAX_TRIES = 10; // wrong codes
const EXPIRED = "This sign-in took too long. Start again in Sora.";
const WRONG_CODE = "That code isn't right. Check it and try again.";

const toHex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const newToken = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const hash = async (text) => toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const fromBase64Url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// ── Firebase's proof ────────────────────────────────────────────────────────

let keys = { list: [], until: 0 };

async function findKey(kid) {
  if (Date.now() > keys.until || !keys.list.some((key) => key.kid === kid)) {
    const response = await fetch(KEYS);
    if (!response.ok) throw new HttpError(502, "Google didn't answer. Try again.");
    const age = Number(response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1] ?? 300);
    keys = { list: (await response.json()).keys, until: Date.now() + age * 1000 };
  }
  return keys.list.find((key) => key.kid === kid);
}

/** Check that an ID token is from Firebase, for this app and still valid. Returns { id, email, name, picture }. */
export async function readIdToken(token, now = Date.now()) {
  const refuse = () => new HttpError(401, "Google's answer wasn't valid. Try again.");
  const [head, body, signature] = String(token).split(".");
  let header, claims, signed;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64Url(head)));
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(body)));
    signed = fromBase64Url(signature);
  } catch {
    throw refuse();
  }
  if (header.alg !== "RS256") throw refuse();
  const jwk = await findKey(header.kid);
  if (!jwk) throw refuse();
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e }, algorithm, false, ["verify"]);
  const seconds = now / 1000;
  const id = claims.firebase?.identities?.["google.com"]?.[0]; // Google's own, not Firebase's
  const valid =
    (await crypto.subtle.verify(algorithm, key, signed, new TextEncoder().encode(`${head}.${body}`))) &&
    claims.aud === PROJECT &&
    claims.iss === `https://securetoken.google.com/${PROJECT}` &&
    claims.exp > seconds &&
    claims.iat <= seconds + 60 &&
    claims.firebase?.sign_in_provider === "google.com" && id &&
    claims.email_verified === true && claims.email;
  if (!valid) throw refuse();
  return { id: String(id), email: claims.email, name: claims.name, picture: claims.picture };
}

// ── Signing in ──────────────────────────────────────────────────────────────

export async function startLogin(db) {
  const id = newToken();
  const secret = newToken();
  await db.batch([
    db.prepare("DELETE FROM logins WHERE created_at < ?").bind(Date.now() - LOGIN_TIME),
    db.prepare("INSERT INTO logins (id, secret_hash, created_at) VALUES (?, ?, ?)").bind(id, await hash(secret), Date.now()),
  ]);
  return { id, secret };
}

/** The person's account: theirs already, waiting for their email, or new. */
async function findUser(db, { id, email, name = "", picture = "" }) {
  const details = [email.toLowerCase(), String(name).slice(0, 200), String(picture).slice(0, 1000)];
  const update = (where, value) =>
    db.prepare(`UPDATE users SET google_id = ?, email = ?, name = ?, picture = ? WHERE ${where} RETURNING id`)
      .bind(id, ...details, value).first();
  return (
    (await update("google_id = ?", id)) ??
    (await update("google_id IS NULL AND email = ?", details[0])) ??
    db.prepare("INSERT INTO users (google_id, email, name, picture) VALUES (?, ?, ?, ?) RETURNING id")
      .bind(id, ...details).first()
  );
}

/**
 * Called by the page once Google has answered. Returns the code for the app. Someone may
 * start over in another browser, so until the app has used one, the latest code counts.
 */
export async function approveLogin(db, { login, token }, verify = readIdToken) {
  const person = await verify(token);
  const waiting = await db
    .prepare("SELECT 1 FROM logins WHERE id = ? AND created_at > ?")
    .bind(String(login), Date.now() - LOGIN_TIME).first();
  if (!waiting) throw new HttpError(410, EXPIRED);
  const user = await findUser(db, person);
  const code = newToken();
  const { meta } = await db
    .prepare("UPDATE logins SET user_id = ?, code_hash = ? WHERE id = ?")
    .bind(user.id, await hash(shortCode(code)), String(login)).run();
  if (!meta.changes) throw new HttpError(410, EXPIRED);
  return { code };
}

/** People may have to type the code. The start is plenty for the few minutes it works. */
const shortCode = (code) => String(code).toLowerCase().replace(/[^0-9a-z]/g, "").slice(0, 10);

/** Called by the app. Works once, and ends after too many wrong codes. Only the app with the secret can use those up. */
export async function finishLogin(db, { login, secret, code }) {
  const waiting = "id = ? AND secret_hash = ? AND created_at > ?";
  const which = [String(login), await hash(String(secret)), Date.now() - LOGIN_TIME];
  // Together, so that guessing many at once doesn't get around the limit.
  const [right, wrong] = await db.batch([
    db.prepare(`DELETE FROM logins WHERE ${waiting} AND code_hash = ? RETURNING user_id`).bind(...which, await hash(shortCode(code))),
    db.prepare(`UPDATE logins SET tries = tries + 1 WHERE ${waiting} RETURNING tries`).bind(...which),
    db.prepare("DELETE FROM logins WHERE id = ? AND tries >= ?").bind(String(login), MAX_TRIES),
  ]);
  const done = right.results[0];
  if (!done) {
    const tries = wrong.results[0]?.tries;
    if (!tries) throw new HttpError(410, EXPIRED);
    throw new HttpError(410, tries < MAX_TRIES ? WRONG_CODE : "Too many wrong codes. Start again in Sora.");
  }
  const token = newToken();
  await db.prepare("INSERT INTO sessions (token_hash, user_id) VALUES (?, ?)").bind(await hash(token), done.user_id).run();
  const user = await db.prepare("SELECT id, email, name, picture FROM users WHERE id = ?").bind(done.user_id).first();
  return { token, user };
}

// ── Afterwards ──────────────────────────────────────────────────────────────

const tokenOf = (request) => request.headers.get("authorization")?.match(/^Bearer (\w+)$/)?.[1];

/** The ID of whoever sent this request, or null. */
export async function whoIs(db, request) {
  const token = tokenOf(request);
  if (token) {
    const session = await db.prepare("SELECT user_id FROM sessions WHERE token_hash = ?").bind(await hash(token)).first();
    return session?.user_id ?? null;
  }
  if (request.headers.has("x-accounts")) return null;
  // Apps from before accounts know no one. They keep working for the first person's
  // songs until that person signs in, and never after.
  return (await db.prepare("SELECT id FROM users WHERE id = 1 AND google_id IS NULL").first())?.id ?? null;
}

export const signOut = async (db, request) =>
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await hash(tokenOf(request) ?? "")).run();

/** Delete someone and everything that is theirs. */
export const deleteAccount = (db, user) =>
  db.batch(
    [
      "DELETE FROM playlist_songs WHERE playlist_id IN (SELECT id FROM playlists WHERE user_id = ?)",
      ...["playlists", "liked", "history", "listening", "listening_batches", "tastes", "sessions", "logins"].map(
        (table) => `DELETE FROM ${table} WHERE user_id = ?`
      ),
      "DELETE FROM users WHERE id = ?",
    ].map((sql) => db.prepare(sql).bind(user))
  );
