import { HttpError } from "../http.js";

export { Devices } from "./devices.js";
export { Jam } from "./jam.js";

// Without letters and digits that look alike.
const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
export const CODE = `([${LETTERS}]{8})`;

const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => LETTERS[byte % LETTERS.length]).join("");

/** Connect a device to a room, as the person the Worker found it belongs to. */
function connect(room, request, person) {
  if (request.headers.get("upgrade") !== "websocket") throw new HttpError(426, "Expected a live connection");
  const headers = { Upgrade: "websocket", "X-Person": encodeURIComponent(JSON.stringify(person)) };
  return room.fetch(new Request(request.url, { headers }));
}

/** The room where someone's own devices find each other. */
export const joinDevices = ({ rooms, request, user }) => connect(rooms.Devices.getByName(String(user)), request, { id: user });

export async function joinJam({ rooms, db, request, user }, code) {
  const { name } = await db.prepare("SELECT name FROM users WHERE id = ?").bind(user).first();
  // First names are enough among friends.
  return connect(rooms.Jam.getByName(code), request, { id: user, name: name?.trim().split(/\s+/)[0] || "Someone" });
}

export async function createJam({ rooms, body }) {
  const code = newCode();
  const answer = await rooms.Jam.getByName(code).fetch("https://jam/", {
    method: "POST",
    body: JSON.stringify({ kind: body.kind }),
  });
  if (!answer.ok) throw new HttpError(503, "Couldn't start a jam. Try again.");
  return { code };
}

export const forgetDevices = ({ rooms, user }) => rooms.Devices.getByName(String(user)).fetch("https://devices/", { method: "DELETE" });
