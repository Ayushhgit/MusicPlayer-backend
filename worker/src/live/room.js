import { toSong } from "../library.js";

const SILENT_AFTER = 100 * 1000; // ms; apps say "ping" about every 38 seconds
const LATE_AFTER = 50 * 1000;
export const LONGEST_LIST = 2000;
const LARGEST_MESSAGE = 1024 * 1024;

export const clip = (value, max) => (["string", "number"].includes(typeof value) ? String(value).slice(0, max) : "");
export const number = (value, least, most, otherwise = least) =>
  Number.isFinite(value) ? Math.min(Math.max(value, least), most) : otherwise;

/** Entries of a queue as an app sent them, see queue.js. Those without a song are left out. */
export function readEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const read = [];
  for (const entry of entries.slice(0, LONGEST_LIST)) {
    try {
      read.push({
        ...toSong(entry),
        qid: clip(entry.qid, 60),
        order: number(entry.order, 0, 1e6),
        list: entry.list ? clip(entry.list, 60) : null,
        ...(entry.picked && { picked: true }),
        ...(entry.chosen && { chosen: true }),
      });
    } catch {
      // not a song
    }
  }
  return read;
}

export const readSongs = (songs) =>
  readEntries(songs).map(({ qid, order, list, chosen, ...song }) => song);

/** Where the one at `index` is among those that `readEntries` keeps. */
export function placeIn(entries, index) {
  if (!Array.isArray(entries)) return 0;
  return number(readEntries(entries.slice(0, number(index, 0, LONGEST_LIST))).length, 0, Math.max(0, readEntries(entries).length - 1));
}

/** A whole queue: what was played, what plays and what comes next, in one list with a place in it. */
export function readQueue({ list, index, shuffle, repeat }) {
  const entries = readEntries(list);
  const at = placeIn(list, index);
  return {
    current: entries[at] ?? null,
    queue: entries.slice(at + 1),
    history: entries.slice(0, at),
    shuffle: Boolean(shuffle),
    repeat: ["all", "track"].includes(repeat) ? repeat : "off",
  };
}

/**
 * Devices that are connected to each other. Every room is a Durable Object: it sleeps while
 * nobody says anything, and what it knows about each connection is kept with that connection.
 * Subclasses have `load`, `hear` and `left`, which is told when the device was gone, and
 * whether it said goodbye.
 */
export class Room {
  constructor(ctx) {
    this.ctx = ctx;
    // Answered by Cloudflare without waking the room up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** Let a device in. Who it belongs to was found out by the Worker. */
  accept(request) {
    if (request.headers.get("upgrade") !== "websocket") return new Response(null, { status: 426 });
    const { 0: theirs, 1: ours } = new WebSocketPair();
    this.ctx.acceptWebSocket(ours);
    const person = JSON.parse(decodeURIComponent(request.headers.get("x-person")));
    ours.serializeAttachment({ person, since: Date.now() });
    return new Response(null, { status: 101, webSocket: theirs });
  }

  async webSocketMessage(socket, text) {
    let message = null;
    try {
      if (text.length <= LARGEST_MESSAGE) message = JSON.parse(text);
    } catch {
      // not for us
    }
    if (!message || typeof message !== "object") return;
    await this.load();
    this.note(socket, { heard: Date.now() });
    await this.sweep();
    await this.hear(socket, message);
  }

  async webSocketClose(socket, code) {
    await this.load();
    const bye = code === 1000;
    await this.left(socket, { bye, at: bye ? Date.now() : this.goneAt(socket) });
  }

  webSocketError(socket) {
    return this.webSocketClose(socket);
  }

  /** What is known about a connection: { person, since, device } and more. */
  about(socket) {
    return socket.deserializeAttachment() ?? {};
  }

  note(socket, patch) {
    socket.serializeAttachment({ ...this.about(socket), ...patch });
  }

  /** Connections of devices that said who they are, the first to come first. */
  sockets(except) {
    return this.ctx
      .getWebSockets()
      .filter((socket) => socket !== except && socket.readyState === 1 && this.about(socket).device)
      .sort((a, b) => this.about(a).since - this.about(b).since);
  }

  find(id, except) {
    return this.sockets(except).find((socket) => this.about(socket).device.id === id);
  }

  /** The device says who it is. It may have lost a connection that still looks open from here. */
  async introduce(socket, { device }) {
    const id = clip(device?.id, 60);
    if (!id) return false;
    const before = this.find(id, socket);
    if (before && this.about(before).person.id !== this.about(socket).person.id) {
      // Friends in a jam know each other's ids, and that must not be enough. It may try again later.
      socket.close(4002, "Taken");
      return false;
    }
    this.note(socket, {
      device: { id, name: clip(device.name, 60) || "Device", kind: device.kind === "computer" ? "computer" : "phone" },
      ...(before && { since: this.about(before).since }),
    });
    if (before) {
      before.serializeAttachment(null);
      before.close(4001, "Connected again");
    }
    return true;
  }

  /** When there was a sign of life last. */
  heardAt(socket) {
    const ping = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
    const { since = 0, heard = 0 } = this.about(socket);
    return Math.max(ping, since, heard);
  }

  /** Mostly a break is known at once. But it can take minutes, when a computer fell asleep. */
  goneAt(socket) {
    const heard = this.heardAt(socket);
    return Date.now() - heard > LATE_AFTER ? heard : Date.now();
  }

  /** Computers that fall asleep and phones in tunnels don't say goodbye. */
  async sweep() {
    for (const socket of this.sockets()) {
      const heard = this.heardAt(socket);
      if (Date.now() - heard < SILENT_AFTER) continue;
      socket.close(4002, "Too quiet");
      await this.left(socket, { at: heard });
    }
  }

  send(socket, message) {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // it is closing
    }
  }

  tell(message, except) {
    const text = JSON.stringify(message);
    for (const socket of this.sockets(except)) {
      try {
        socket.send(text);
      } catch {
        // it is closing
      }
    }
  }
}
