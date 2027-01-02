/**
 * Stands in for Cloudflare's Durable Objects with WebSockets that sleep: runs the real rooms
 * in Node, in memory. Also used by the fake server that the apps are tested with.
 */
const copy = (value) => structuredClone(value);

globalThis.WebSocketRequestResponsePair ??= class {
  constructor(request, response) {
    Object.assign(this, { request, response });
  }
};

/** One end of a connection. What one end sends arrives at the other, in order and a moment later. */
class End {
  readyState = 1;
  attachment = null;
  hears = () => {};
  closes = () => {};

  send(text) {
    if (this.readyState !== 1) throw new TypeError("Can't send after close");
    if (text.length > 32 * 1024 * 1024) throw new TypeError("Too large");
    setImmediate(() => this.other.hears(text));
  }
  close(code = 1000, reason = "") {
    if (this.readyState !== 1) return;
    this.readyState = this.other.readyState = 3;
    setImmediate(() => this.other.closes(code, reason));
  }
  serializeAttachment(value) {
    if (JSON.stringify(value).length > 16384) throw new Error("The attachment is too large");
    this.attachment = copy(value);
  }
  deserializeAttachment() {
    return copy(this.attachment);
  }
}
globalThis.WebSocketPair ??= class {
  constructor() {
    const [a, b] = [new End(), new End()];
    Object.assign(a, { other: b });
    Object.assign(b, { other: a });
    Object.assign(this, { 0: a, 1: b });
  }
};

// Node's has no connections in answers.
const NodeResponse = globalThis.Response;
globalThis.Response = class Response extends NodeResponse {
  constructor(body, { webSocket, ...init } = {}) {
    super(body, webSocket ? {} : init);
    if (webSocket) {
      Object.defineProperty(this, "status", { value: 101 });
      this.webSocket = webSocket;
    }
  }
};

class Context {
  sockets = [];
  pings = new Map();
  alarmAt = null;
  saved = new Map();
  constructor() {
    const { saved } = this;
    this.storage = {
      get: async (key) =>
        Array.isArray(key)
          ? new Map(key.filter((k) => saved.has(k)).map((k) => [k, copy(saved.get(k))]))
          : copy(saved.get(key)),
      put: async (key, value) => {
        const entries = typeof key === "string" ? [[key, value]] : Object.entries(key);
        for (const [name, content] of entries) saved.set(name, copy(content));
      },
      deleteAll: async () => saved.clear(),
      setAlarm: async (at) => { this.alarmAt = at; },
      deleteAlarm: async () => { this.alarmAt = null; },
    };
  }
  acceptWebSocket(socket) {
    this.sockets.push(socket);
  }
  getWebSockets() {
    return this.sockets.filter((socket) => socket.readyState === 1);
  }
  setWebSocketAutoResponse(pair) {
    this.automatic = pair;
  }
  getWebSocketAutoResponseTimestamp(socket) {
    return this.pings.get(socket) ?? null;
  }
}

/** Every room of one class. `getByName` is what Cloudflare has; the rest is for tests. */
class Rooms {
  rooms = new Map();
  constructor(Room) {
    this.Room = Room;
  }

  open(name) {
    if (!this.rooms.has(name)) this.rooms.set(name, { ctx: new Context(), object: null, last: Promise.resolve() });
    return this.rooms.get(name);
  }

  /** One thing at a time, in a room that may have slept. */
  run(name, action) {
    const room = this.open(name);
    const result = room.last.then(() => action((room.object ??= new this.Room(room.ctx, {})), room.ctx));
    room.last = result.catch((error) => console.error("A room failed:", error));
    return result;
  }

  getByName(name) {
    return {
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const response = await this.run(name, (object) => object.fetch(request));
        if (response.webSocket) this.listen(name, response.webSocket.other);
        return response;
      },
    };
  }

  listen(name, socket) {
    socket.hears = (text) => {
      const { ctx } = this.open(name);
      if (text === ctx.automatic?.request) {
        ctx.pings.set(socket, new Date());
        socket.other.readyState === 1 && socket.send(ctx.automatic.response);
        return;
      }
      this.run(name, (object) => object.webSocketMessage(socket, text));
    };
    socket.closes = (code, reason) => this.run(name, (object) => object.webSocketClose(socket, code, reason, true));
  }

  /** Alarms that are due go off. */
  async ring() {
    for (const [name, { ctx }] of this.rooms) {
      if (ctx.alarmAt === null || ctx.alarmAt > Date.now()) continue;
      ctx.alarmAt = null;
      await this.run(name, (object) => object.alarm());
    }
  }

  /** Cloudflare takes a quiet room out of memory. Connections stay. */
  sleep() {
    for (const room of this.rooms.values()) room.object = null;
  }
}

export const makeRooms = (classes) => Object.fromEntries(Object.entries(classes).map(([name, Room]) => [name, new Rooms(Room)]));
