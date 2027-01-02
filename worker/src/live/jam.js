import * as Q from "./queue.js";
import { LONGEST_LIST, Room, clip, number, placeIn, readQueue, readSongs } from "./room.js";

const KEPT = 6 * 60 * 60 * 1000; // ms a jam waits for someone to come back
const SHORTEST_BREAK = 60 * 1000; // ms that it goes on when everyone has lost the connection
const LONGEST_BREAK = 10 * 60 * 1000;
const BACK_WITHIN = 15 * 1000; // ms that others wait for someone who lost the connection
const UNKNOWN_LENGTH = 5 * 60; // seconds
const SKIP_WITHIN = 20 * 1000; // ms in which songs have to be found for someone who pressed next
const RESTART_AFTER = 3; // "previous" restarts the song once past this many seconds
const SHORTEST_LEAD = 250; // ms between saying when to start and starting
const USUAL_LEAD = 200; // of a device that didn't say yet
const LONGEST_LEAD = 2500;
const MAX_FAILURES = 3; // songs in a row that nobody could play

const empty = (kind) => ({
  kind, // "jam" with others, or "together" for one person's own devices
  queue: Q.emptyQueue,
  autoplay: true,
  turn: 0,
  phase: "empty",
  play: true,
  position: 0,
  at: 0,
  dry: 0, // since when there is nothing to go on with, if that is so
  over: false, // this turn is done: playing the song again takes a new one
  failures: 0,
  missing: [], // those who lost the connection: { id, at }
});

/** Where the song is at `now`, in seconds. */
const placeOf = ({ phase, position, at }, now) => (phase === "playing" ? position + Math.max(0, now - at) / 1000 : position);

/** How long a song is, in seconds, from how it is shown: "3:20" or "1:02:03". */
const lengthOf = (song) => String(song?.duration ?? "").split(":").reduce((total, part) => total * 60 + Number(part), 0) || UNKNOWN_LENGTH;

/**
 * What can be done with the list: { action: (queue, details) => the queue afterwards }. Those
 * in CHANGES start another song, unless they return the same queue or nothing.
 */
const CHANGES = {
  playList: (queue, { songs, index }) => Q.playList(queue, readSongs(songs), Number.isInteger(index) ? placeIn(songs, index) : null),
  shuffleList: (queue, { songs }) => Q.playList({ ...queue, shuffle: true }, readSongs(songs)),
  playNow: (queue, { song }) => readSongs([song]).map((known) => Q.playNow(queue, known))[0],
  jumpTo: (queue, { qid }) => Q.jumpTo(queue, qid),
  step: (queue, { by }) => Q.step(queue, number(Math.trunc(by), -500, 500, 0)),
};
const EDITS = {
  addToQueue: (queue, { songs }) => Q.addToEnd(queue, readSongs(songs)),
  playNext: (queue, { song }) => readSongs([song]).map((known) => Q.addNext(queue, known))[0],
  remove: (queue, { qid }) => Q.remove(queue, qid),
  move: (queue, { qid, to }) => Q.move(queue, qid, number(to, 0, 1e4) - queue.queue.findIndex((entry) => entry.qid === qid)),
  clear: (queue) => Q.clear(queue),
  shuffle: (queue, { on }) => Q.setShuffle(queue, Boolean(on)),
  repeat: (queue, { mode }) => Q.setRepeat(queue, ["all", "track"].includes(mode) ? mode : "off"),
};

/**
 * A song list that several devices play at the same time, however far apart they are. Only
 * messages pass through here, never sound: each device gets the song by itself.
 *
 * A turn is one play of one song. It begins as "loading": every device gets the song ready
 * at `position` and says so. Once all are, it is "playing": the song is at `position` at the
 * moment `at` on this room's clock, which devices learn with "clock". The same goes for
 * playing on after a pause, and for seeking. Someone who comes later jumps in.
 *
 * From a device:
 *   hello { device }
 *   clock { c }                 what time is it? Answered with { c, s }
 *   start { position, at, playing, autoplay, list, index, shuffle, repeat }
 *                               what it played so far, for a jam that is still empty
 *   ready { turn, lead }        it can start. `lead` is how many ms before that it has to be
 *                               told, to be heard in time
 *   go { turn }                 it has waited long enough for the others
 *   ended { turn, at }          by the `at` it was told last
 *   failed { turn }             it can't play this song
 *   end                         it goes on alone, so one's other devices have to stop
 *   do { do, ... }              press a button, see CHANGES, EDITS and `press`
 * To a device:
 *   over { by }                 there is no such jam (any more). `by` is the device that ended it
 *   people { people, host, bye }   `host` finds songs when the list gets short. `bye` is
 *                               the device that just left, if it did so on purpose
 *   jam { kind, turn, phase, position, at, autoplay, index, shuffle, repeat, list, by }
 *                               `list` only if it changed, `by` is who did it and what
 *   note { text }
 */
export class Jam extends Room {
  async fetch(request) {
    await this.load();
    if (request.method === "POST") {
      if (this.jam) return new Response(null, { status: 409 });
      const { kind } = await request.json();
      this.jam = empty(kind === "together" ? "together" : "jam");
      await this.save();
      await this.ctx.storage.setAlarm(Date.now() + KEPT);
      return new Response(null, { status: 204 });
    }
    return this.accept(request);
  }

  async load() {
    if (this.jam === undefined) this.jam = (await this.ctx.storage.get("jam")) ?? null;
  }

  save() {
    return this.ctx.storage.put("jam", this.jam);
  }

  /** Nobody came back. */
  async alarm() {
    await this.load();
    if (!this.jam) return;
    if (this.sockets().length) {
      if (!this.settle()) return;
      await this.save();
      this.share();
      return;
    }
    if (this.jam.alone) {
      this.rest();
      await this.save();
      await this.ctx.storage.setAlarm(Date.now() + KEPT);
      return;
    }
    this.jam = null;
    await this.ctx.storage.deleteAll();
  }

  async hear(socket, message) {
    if (!this.jam) {
      this.send(socket, { t: "over" });
      socket.close(4004, "Over");
      return;
    }
    if (message.t === "clock") return this.send(socket, { t: "clock", c: message.c, s: Date.now() });
    if (message.t === "hello") return this.enter(socket, message);
    const { device } = this.about(socket);
    if (!device) return;

    const { jam } = this;
    if (message.t === "end") {
      if (jam.kind === "together") this.tell({ t: "over", by: device.id }, socket);
      return;
    }
    const current = message.turn === jam.turn;
    if (message.t === "start" && jam.phase === "empty") this.begin(message);
    else if (message.t === "do") await this.press(socket, message);
    else if (!current) return;
    else if (message.t === "ready" || message.t === "failed") {
      const isReady = message.t === "ready";
      this.note(socket, { ready: null, failed: null, [message.t]: jam.turn, ...(isReady && { lead: number(message.lead, 0, 5000) }) });
      if (isReady) jam.failures = 0;
      if (!this.settle()) return;
    } else if (message.t === "go" && jam.phase === "loading") this.start();
    // Unless someone went back in the song meanwhile.
    else if (message.t === "ended" && jam.phase === "playing" && Math.abs((message.at ?? jam.at) - jam.at) < 1) this.advance();
    else return;
    await this.save();
    this.share();
  }

  async enter(socket, message) {
    if (!(await this.introduce(socket, message))) return;
    const { jam } = this;
    const { device } = this.about(socket);
    if (jam.alone && Date.now() > jam.alone.until) this.rest();
    Object.assign(jam, { alone: null, missing: jam.missing.filter(({ id }) => id !== device.id) });
    await this.save();
    await this.ctx.storage.deleteAlarm();
    this.share({ to: socket });
    this.meet();
  }

  /** Tell everyone who is here, and who left on purpose. */
  meet({ bye } = {}) {
    const sockets = this.sockets();
    const host = sockets.length ? this.about(sockets[0]).device.id : null;
    for (const socket of sockets) {
      const me = this.about(socket).person.id;
      const people = sockets.map((other) => {
        const { device, person } = this.about(other);
        return { ...device, person: person.name, mine: person.id === me };
      });
      this.send(socket, { t: "people", people, host, ...(bye && { bye }) });
    }
  }

  async left(socket, { at, bye }) {
    const { device } = this.about(socket);
    if (!device) return;
    socket.serializeAttachment(null);
    const { jam } = this;
    if (!jam) return;
    if (!bye) jam.missing = [...jam.missing.filter((one) => one.id !== device.id && one.at > Date.now() - BACK_WITHIN), { id: device.id, at }];
    this.meet({ bye: bye && device.id });
    if (this.sockets(socket).length) {
      const changed = this.settle();
      await this.save();
      if (changed) this.share();
      return;
    }
    // Whoever lost the connection goes on hearing the song until it is over, and is often back
    // before that.
    const rest = (lengthOf(jam.queue.current) - placeOf(jam, at)) * 1000;
    jam.alone = { since: at, until: at + number(rest, SHORTEST_BREAK, LONGEST_BREAK) };
    if (bye && !this.awaited()) this.rest();
    await this.save();
    await this.ctx.storage.setAlarm(jam.alone?.until ?? Date.now() + KEPT);
  }

  /** Until when someone who lost the connection is waited for. 0 if nobody is. */
  awaited() {
    const until = Math.max(0, ...this.jam.missing.map(({ at }) => at + BACK_WITHIN));
    return until > Date.now() ? until : 0;
  }

  /** Whether none of those who are here can play this song. */
  nobodyCan() {
    const here = this.sockets().map((socket) => this.about(socket));
    return here.length > 0 && here.every(({ failed }) => failed === this.jam.turn);
  }

  /** The song waits for whoever comes back, where it was when the last one left. */
  rest() {
    const { jam } = this;
    Object.assign(jam, { position: placeOf(jam, jam.alone.since), play: false, alone: null, ...(jam.phase !== "empty" && { phase: "paused" }) });
  }

  // ── The song and the clock ────────────────────────────────────────────────

  /** Go on with what one device already played, without a break. */
  begin(message) {
    const now = Date.now();
    const queue = readQueue(message);
    if (!queue.current) return;
    const at = Math.round(number(message.at, now - 5000, now + 5000, now));
    Object.assign(this.jam, {
      queue,
      autoplay: Boolean(message.autoplay),
      turn: this.jam.turn + 1,
      phase: message.playing ? "playing" : "paused",
      play: Boolean(message.playing),
      position: number(message.position, 0, 1e6),
      at,
    });
    this.listChanged = true;
  }

  /** Have everyone get the current song ready. */
  turn(position = 0) {
    const { jam } = this;
    Object.assign(jam, { turn: jam.turn + 1, phase: jam.queue.current ? "loading" : "empty", position, dry: 0, over: false });
  }

  /**
   * Once nobody is left to wait for, the song starts. If nobody can play it, the next one does.
   * Says whether anything changed.
   */
  settle() {
    const { jam } = this;
    if (jam.phase !== "loading" && jam.phase !== "playing") return false;
    if (this.nobodyCan()) {
      const until = this.awaited(); // maybe that one can
      if (until) {
        this.ctx.storage.setAlarm(until);
        return false;
      }
      jam.failures += 1;
      if (jam.failures < MAX_FAILURES && jam.queue.queue.length) this.advance(true);
      else Object.assign(jam, { phase: "paused", position: placeOf(jam, Date.now()), play: false, failures: 0, over: true });
      return true;
    }
    if (jam.phase === "playing") return false;
    const here = this.sockets().map((socket) => this.about(socket));
    if (!here.length || here.some(({ ready, failed }) => ready !== jam.turn && failed !== jam.turn)) return false;
    this.start();
    return true;
  }

  start() {
    const { jam } = this;
    jam.phase = jam.play ? "playing" : "paused";
    jam.at = this.soon();
  }

  /** The earliest moment that everyone hears about in time. */
  soon() {
    const slowest = Math.max(0, ...this.sockets().map((socket) => this.about(socket).lead ?? USUAL_LEAD));
    return Date.now() + number(slowest + 150, SHORTEST_LEAD, LONGEST_LEAD);
  }

  /** Someone pressed next, or else the song is over. False if there is nothing to go on with. */
  advance(pressed = false) {
    const { jam } = this;
    const { queue } = jam;
    const next = queue.repeat === "track" && !pressed ? queue : Q.advance(queue);
    if (next) {
      // Mostly it is the same list, and only the place in it changes.
      if (queue.repeat === "all" || (next !== queue && next.history.length !== queue.history.length + 1)) this.listChanged = true;
      jam.queue = next;
      this.turn();
      return true;
    }
    // Songs may still be on their way, see `suggest`.
    jam.dry = jam.autoplay && queue.repeat === "off" ? Date.now() : 0;
    if (!pressed) Object.assign(jam, { phase: "paused", position: 0, over: true });
    return false;
  }

  // ── Buttons ───────────────────────────────────────────────────────────────

  async press(socket, message) {
    const { jam } = this;
    const now = Date.now();
    const action = message.do;
    const before = jam.queue;
    if (Object.hasOwn(CHANGES, action)) {
      const next = CHANGES[action](before, message);
      if (!next || next === before || !next.current) return;
      jam.queue = next;
      jam.play = true;
      this.listChanged = true;
      this.turn();
    } else if (Object.hasOwn(EDITS, action)) {
      const first = !before.current && ["addToQueue", "playNext"].includes(action);
      const next = EDITS[action](before, message);
      if (!next) return;
      const isFull = next.history.length + next.queue.length > LONGEST_LIST && next.queue.length > before.queue.length;
      if (isFull) return this.send(socket, { t: "note", text: "The list is full" });
      jam.queue = next;
      this.listChanged = true;
      if (first || (jam.dry && jam.phase !== "playing" && next.queue.length)) {
        jam.play = true;
        this.advance(true);
      } else if (next.queue.length) {
        jam.dry = 0;
      }
    } else if (action === "suggest") {
      // The host found these, for a list that may have changed meanwhile.
      if (!jam.autoplay || before.repeat !== "off" || Q.anchorOf(before)?.qid !== message.anchor) return;
      jam.queue = Q.addSuggestions(before, readSongs(message.songs));
      this.listChanged = true;
      if (jam.dry && jam.queue.queue.length) {
        if (jam.phase !== "playing" || now - jam.dry < SKIP_WITHIN) this.advance(true);
        else jam.dry = 0;
      }
    } else if (action === "autoplay") {
      jam.autoplay = Boolean(message.on);
      if (!jam.autoplay) jam.queue = Q.dropSuggestions(before);
      this.listChanged = true;
    } else if (action === "play") {
      if (!before.current || jam.phase === "playing") return;
      jam.play = true;
      if (jam.phase === "paused" && (jam.over || this.nobodyCan())) {
        this.turn(jam.position);
      } else if (jam.phase === "paused") {
        jam.phase = "playing";
        jam.at = this.soon();
      }
    } else if (action === "pause") {
      if (!before.current) return;
      jam.play = false;
      if (jam.phase === "playing") Object.assign(jam, { position: placeOf(jam, now), phase: "paused" });
      jam.at = now;
    } else if (action === "seek") {
      if (!before.current) return;
      jam.position = number(message.to, 0, 1e6);
      jam.at = jam.phase === "playing" ? this.soon() : now;
    } else if (action === "next") {
      if (!before.current) return;
      jam.play = true;
      if (!this.advance(true)) {
        this.send(socket, { t: "note", text: jam.dry ? "Finding more songs" : "Nothing else in the queue" });
      }
    } else if (action === "previous") {
      const target = placeOf(jam, now) > RESTART_AFTER ? null : Q.previous(before);
      if (target) {
        jam.queue = target;
        jam.play = true;
        this.listChanged = true;
        this.turn();
      } else {
        return this.press(socket, { do: "seek", to: 0 });
      }
    } else {
      return;
    }
    const { device, person } = this.about(socket);
    const title = message.song?.title ?? (message.songs?.length === 1 ? message.songs[0]?.title : null);
    this.by = {
      id: device.id, name: person.name, do: action,
      ...(title && { title: clip(title, 200) }), ...(Array.isArray(message.songs) && { count: message.songs.length }),
    };
  }

  /** Tell everyone where the jam is, or only `to`, who is new. */
  share({ to } = {}) {
    const { jam, by, listChanged } = this;
    const { queue, kind, turn, phase, play, position, at, autoplay, dry } = jam;
    const { current, history, shuffle, repeat } = queue;
    const message = { t: "jam", kind, turn, phase, play, position, at, autoplay, dry: Boolean(dry), shuffle, repeat, index: history.length };
    const list = [...history, ...(current ? [current] : []), ...queue.queue];
    if (to) return this.send(to, { ...message, list });
    this.tell({ ...message, ...(listChanged && { list }), ...(by && { by }) });
    this.by = null;
    this.listChanged = false;
  }
}
