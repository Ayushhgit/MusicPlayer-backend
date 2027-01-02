import { Room, clip, number, readEntries } from "./room.js";

const LATER = 1000; // ms; anything closer together counts as the same moment

/**
 * One person's own devices. At most one of them plays: whichever started last. The others
 * show what it plays, can control it, and can go on with it themselves.
 *
 * From a device:
 *   hello { device: { id, name, kind } }
 *   state { playing, loading, position, duration, volume, for, ago, index, shuffle, repeat, autoplay, sleep, jam, list }
 *     about its own player. `for` is how many ms ago it began to play, and `ago` how long it
 *     hasn't been used. `list` is only there if it changed: everything that was played,
 *     plays and comes next, see readQueue.
 *   do { device, do, ... }   press a button on another device, known by its id
 * To a device:
 *   hello { devices, active, state }   state as below, with `list`; null if nothing was ever played
 *   devices { devices, active }
 *   state { from, name, age, ... }     what the active device said, `age` ms ago
 *   yield { to }                       another device plays now, so stop
 *   again                              the list is needed too
 *   do { from, do, ... }
 *   gone { device }                    the one for the last `do` isn't there
 */
export class Devices extends Room {
  async fetch(request) {
    if (request.method === "DELETE") {
      for (const socket of this.ctx.getWebSockets()) {
        socket.serializeAttachment(null); // whatever it still says doesn't count
        socket.close(4003, "Account deleted");
      }
      this.state = this.list = null;
      await this.ctx.storage.deleteAll();
      return new Response(null, { status: 204 });
    }
    return this.accept(request);
  }

  async load() {
    if (this.state !== undefined) return;
    const saved = await this.ctx.storage.get(["state", "list"]);
    this.state = saved.get("state") ?? null;
    this.list = saved.get("list") ?? [];
  }

  async hear(socket, message) {
    if (message.t === "hello") {
      if (!(await this.introduce(socket, message))) return;
      this.send(socket, { t: "hello", ...this.devices(), state: this.state && { ...this.now(), list: this.list } });
      this.tell({ t: "devices", ...this.devices() }, socket);
      return;
    }
    const { device } = this.about(socket);
    if (!device) return;
    if (message.t === "state") await this.update(socket, device, message);
    if (message.t === "do") this.pass(socket, device, message);
  }

  devices() {
    return { devices: this.sockets().map((socket) => this.about(socket).device), active: this.state?.active ?? null };
  }

  now() {
    const { active, at, since, over, ...rest } = this.state;
    return { from: active, age: Date.now() - at, ...rest };
  }

  async update(socket, device, message) {
    const { state } = this;
    const now = Date.now();
    const since = now - number(message.for, 0, 1e9);
    const jam = message.jam?.code ? { code: clip(message.jam.code, 20), kind: clip(message.jam.kind, 20) } : null;
    const mine = state?.active === device.id;
    const other = !mine && state && this.find(state.active);
    if (other && jam && jam.code === state.jam?.code) return; // they play the same, and one speaks for both
    let over = mine ? state.over : null; // the one that had to stop for this one, and when it had begun
    if (other && state.playing) {
      if (!message.playing) return; // it only shows its own songs, while the music is elsewhere
      // A device may not know yet that it has to stop, or was away when another was started.
      const isOver = state.over?.id === device.id && state.over.since > since - LATER;
      if (isOver || state.since > since + LATER) return this.send(socket, { t: "yield", to: this.about(other).device });
      this.send(other, { t: "yield", to: device });
      over = { id: state.active, since: state.since };
    }
    if (!message.list && (!mine || !this.list.length)) return this.send(socket, { t: "again" });

    this.state = {
      active: device.id,
      name: device.name,
      kind: device.kind,
      since: message.playing ? since : (mine && state.since) || now,
      over,
      at: message.playing ? now : now - number(message.ago, 0, 1e10),
      playing: Boolean(message.playing),
      loading: Boolean(message.loading),
      position: number(message.position, 0, 1e6),
      duration: number(message.duration, 0, 1e6),
      volume: number(message.volume, 0, 1, null),
      index: number(message.index, 0, 1e4),
      shuffle: Boolean(message.shuffle),
      repeat: clip(message.repeat, 10),
      autoplay: Boolean(message.autoplay),
      sleep: message.sleep ? { endOfTrack: Boolean(message.sleep.endOfTrack), left: number(message.sleep.left, 0, 1e9) } : null,
      jam,
    };
    const fresh = message.list && readEntries(message.list);
    if (fresh) this.list = fresh;
    this.tell({ t: "state", ...this.now(), ...(fresh && { list: fresh }) }, socket);
    if (!mine) this.tell({ t: "devices", ...this.devices() });
    await this.ctx.storage.put({ state: this.state, ...(fresh && { list: fresh }) });
  }

  pass(socket, from, { t, device, ...message }) {
    const target = this.find(device);
    if (target) this.send(target, { ...message, t, from });
    else this.send(socket, { t: "gone", device });
  }

  /** What a device played stays, so that another can go on with it. */
  async left(socket, { at }) {
    const { device } = this.about(socket);
    if (!device) return;
    socket.serializeAttachment(null);
    const { state } = this;
    if (state?.active === device.id && state.playing) {
      const heard = state.loading ? 0 : Math.max(0, at - state.at) / 1000;
      const end = state.duration || Infinity;
      this.state = { ...state, playing: false, loading: false, position: Math.min(state.position + heard, end), at: Math.max(at, state.at) };
      this.tell({ t: "state", ...this.now() });
      await this.ctx.storage.put("state", this.state);
    }
    this.tell({ t: "devices", ...this.devices() });
  }
}
