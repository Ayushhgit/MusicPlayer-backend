import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { makeRooms } from "./rooms.mjs";
import { Devices, Jam, createJam, joinJam } from "../src/live/index.js";

const song = (id, more) => ({ video_id: id.padEnd(11, "_"), title: `Song ${id}`, channel: "Artist", thumbnail: "", duration: "3:00", ...more });
const entry = (id, more) => ({ ...song(id), qid: `q${id}`, order: 0, list: null, ...more });
const ids = (list) => list.map((item) => item.video_id.replace(/_+$/, "")).join("");

/** Until every message on its way has arrived. */
const settled = async () => { for (let i = 0; i < 12; i++) await new Promise((done) => setImmediate(done)); };

/** Someone's device in a room. It keeps what it is told. */
async function connect(rooms, name, device, person = { id: 1, name: "Mia" }) {
  const headers = { Upgrade: "websocket", "X-Person": encodeURIComponent(JSON.stringify(person)) };
  const { webSocket: socket } = await rooms.getByName(name).fetch(new Request("https://room/", { headers }));
  const heard = [];
  socket.hears = (text) => heard.push(text === "pong" ? text : JSON.parse(text));
  socket.closes = (code) => heard.push({ t: "closed", code });
  const self = {
    socket, heard,
    say: async (t, more) => { socket.send(JSON.stringify({ t, ...more })); await settled(); },
    press: (action, more) => self.say("do", { do: action, ...more }),
    last: (t) => heard.filter((message) => message.t === t).at(-1),
    count: (t) => heard.filter((message) => message.t === t).length,
    leave: async () => { socket.close(); await settled(); },
    drop: async () => { socket.close(1006); await settled(); },
  };
  if (device) await self.say("hello", { device: { id: device, name: `The ${device}`, kind: device === "laptop" ? "computer" : "phone" } });
  return self;
}

const playing = (more) => ({ playing: true, position: 10, duration: 180, for: 0, index: 1, list: [entry("a"), entry("b"), entry("c")], ...more });

// ── Someone's own devices ───────────────────────────────────────────────────

test("devices find each other and see what the other plays", async () => {
  const { Devices: rooms } = makeRooms({ Devices });
  const laptop = await connect(rooms, "1", "laptop");
  assert.deepEqual(laptop.last("hello"), { t: "hello", devices: [{ id: "laptop", name: "The laptop", kind: "computer" }], active: null, state: null });
  await laptop.say("state", playing());
  rooms.sleep();
  const phone = await connect(rooms, "1", "phone");
  const { devices, active, state } = phone.last("hello");
  assert.equal(active, "laptop");
  assert.deepEqual(devices.map(({ id }) => id), ["laptop", "phone"]);
  assert.equal(laptop.last("devices").devices.length, 2);
  assert.equal(ids(state.list), "abc");
  assert.ok(state.playing && state.index === 1 && state.position === 10 && state.age >= 0 && state.name === "The laptop");

  await laptop.say("state", { ...playing({ index: 2, position: 0 }), list: undefined });
  const next = phone.last("state");
  assert.ok(next.index === 2 && !("list" in next), "the list is only sent when it changed");
  const stranger = await connect(rooms, "2", "tablet", { id: 2 });
  assert.equal(stranger.last("hello").state, null);
});

test("whoever starts to play makes the other stop", async () => {
  const { Devices: rooms } = makeRooms({ Devices });
  const laptop = await connect(rooms, "1", "laptop");
  const phone = await connect(rooms, "1", "phone");
  await laptop.say("state", playing());
  await phone.say("state", { playing: false, index: 0, list: [entry("z")] });
  assert.equal(laptop.count("state"), 0, "a phone that only shows its songs changes nothing");

  await phone.say("state", { ...playing({ position: 11 }), list: undefined });
  assert.equal(phone.count("again"), 1, "the room needs to know what it plays");
  assert.equal(laptop.count("yield"), 1);
  await phone.say("state", playing({ position: 11 }));
  assert.deepEqual(laptop.last("yield").to, { id: "phone", name: "The phone", kind: "phone" });
  assert.equal(laptop.last("state").from, "phone");
  assert.equal(laptop.last("devices").active, "phone");
  await laptop.say("state", { ...playing(), playing: false });
  assert.equal(phone.last("devices").active, "phone");

  // Paused, so now the laptop's own changes count.
  await phone.say("state", playing({ playing: false }));
  await laptop.say("state", { playing: false, index: 0, list: [entry("x")] });
  assert.equal(phone.last("state").from, "laptop");
  assert.equal(phone.count("yield"), 0);
});

test("a device that comes back gives way to one that started later", async () => {
  const { Devices: rooms } = makeRooms({ Devices });
  const laptop = await connect(rooms, "1", "laptop");
  await laptop.say("state", playing());
  await laptop.leave(); // it plays on, without a connection
  const phone = await connect(rooms, "1", "phone");
  assert.equal(phone.last("hello").state.playing, false);
  await phone.say("state", playing());
  const again = await connect(rooms, "1", "laptop");
  await again.say("state", playing({ for: 60_000 }));
  assert.equal(again.last("yield").to.id, "phone");
  assert.equal(phone.count("yield"), 0);
  await again.say("state", playing({ for: 0 }));
  assert.equal(phone.last("yield").to.id, "laptop");
});

test("a device that had to stop doesn't win again with what it still plays", async () => {
  const { Devices: rooms } = makeRooms({ Devices });
  const laptop = await connect(rooms, "1", "laptop");
  const phone = await connect(rooms, "1", "phone");
  await phone.say("state", playing());
  await laptop.say("state", playing()); // at almost the same moment
  assert.equal(phone.count("yield"), 1);
  await phone.say("state", playing({ index: 2 })); // it didn't know yet
  assert.deepEqual([phone.count("yield"), laptop.count("yield")], [2, 0]);
  assert.equal(phone.last("devices").active, "laptop");
});

test("what a closed device played can go on elsewhere, at the same second", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { Devices: rooms } = makeRooms({ Devices });
    const laptop = await connect(rooms, "1", "laptop");
    const phone = await connect(rooms, "1", "phone");
    await laptop.say("state", playing());
    mock.timers.tick(5000);
    await laptop.leave();
    const { playing: on, position, from, name } = phone.last("state");
    assert.deepEqual({ on, position, from, name }, { on: false, position: 15, from: "laptop", name: "The laptop" });
    assert.deepEqual(phone.last("devices").devices.map(({ id }) => id), ["phone"]);
    await phone.leave();
    rooms.sleep();
    mock.timers.tick(3_600_000);
    const later = await connect(rooms, "1", "phone");
    assert.ok(later.last("hello").state.age === 3_600_000 && ids(later.last("hello").state.list) === "abc");
  } finally {
    mock.timers.reset();
  }
});

test("buttons are passed on to another device", async () => {
  const { Devices: rooms } = makeRooms({ Devices });
  const laptop = await connect(rooms, "1", "laptop");
  const phone = await connect(rooms, "1", "phone");
  await phone.press("seek", { device: "laptop", to: 90 });
  assert.deepEqual(laptop.last("do"), { t: "do", from: { id: "phone", name: "The phone", kind: "phone" }, do: "seek", to: 90 });
  await phone.press("volume", { device: "laptop", level: 0.5 });
  assert.equal(laptop.last("do").level, 0.5);
  await phone.press("next", { device: "nobody" });
  assert.equal(phone.last("gone").device, "nobody");
});

test("quiet connections are let go, and a new one replaces the old", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { Devices: rooms } = makeRooms({ Devices });
    const laptop = await connect(rooms, "1", "laptop");
    const phone = await connect(rooms, "1", "phone");
    await laptop.say("state", playing());
    for (let i = 0; i < 5; i++) {
      mock.timers.tick(30_000);
      phone.socket.send("ping");
      await settled();
    }
    assert.ok(phone.heard.includes("pong"));
    await phone.say("do", { do: "next", device: "nobody" });
    assert.equal(laptop.last("closed").code, 4002);
    const { playing: plays, position, age } = phone.last("state");
    assert.deepEqual([plays, position, age], [false, 10, 150_000], "it was there last when it said so");
    assert.equal(phone.last("devices").devices.length, 1);

    const again = await connect(rooms, "1", "phone");
    assert.equal(phone.last("closed").code, 4001);
    assert.equal(again.last("hello").devices.length, 1);
  } finally {
    mock.timers.reset();
  }
});

test("whoever speaks after a long silence is still there", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { Devices: rooms } = makeRooms({ Devices });
    const laptop = await connect(rooms, "1", "laptop");
    mock.timers.tick(150_000);
    await laptop.say("state", playing());
    assert.equal(laptop.count("closed"), 0);
    assert.equal((await connect(rooms, "1", "phone")).last("hello").active, "laptop");
  } finally {
    mock.timers.reset();
  }
});

test("two devices in one jam don't stop each other, and one speaks for both", async () => {
  const { Devices: rooms } = makeRooms({ Devices });
  const laptop = await connect(rooms, "1", "laptop");
  const phone = await connect(rooms, "1", "phone");
  const jam = { code: "abcdefgh", kind: "together" };
  await laptop.say("state", playing({ jam }));
  await phone.say("state", playing({ jam }));
  assert.equal(laptop.count("yield") + laptop.count("state"), 0);
  assert.equal(phone.last("state").from, "laptop");
  await phone.say("state", playing({ jam: { code: "other234", kind: "jam" } }));
  assert.equal(laptop.count("yield"), 1);
});

test("nonsense does no harm", async () => {
  const { Devices: rooms } = makeRooms({ Devices });
  const laptop = await connect(rooms, "1", "laptop");
  const phone = await connect(rooms, "1", null);
  for (const text of ["", "null", "[]", "{", '{"t":"hello"}', '{"t":"state","playing":true}', "x".repeat(2 ** 21)]) phone.socket.send(text);
  await settled();
  assert.equal(laptop.count("state"), 0);
  await laptop.say("state", playing({ position: "x", duration: null, volume: NaN, list: [{}, null, entry("a"), { video_id: "bad" }], index: 99, repeat: {} }));
  const other = await connect(rooms, "1", "phone");
  const { state } = other.last("hello");
  assert.ok(ids(state.list) === "a" && state.position === 0 && state.volume === null, JSON.stringify(state));
  const odd = await connect(rooms, "2", null);
  await odd.say("hello", { device: { id: { toString: 1 }, name: "x" } });
  assert.equal(odd.count("hello"), 0);
  await odd.say("hello", { device: { id: "x", name: { toString: 1 } } });
  assert.equal(odd.last("hello").devices[0].name, "Device");
});

test("deleting an account forgets its devices", async () => {
  const { Devices: rooms } = makeRooms({ Devices });
  const laptop = await connect(rooms, "1", "laptop");
  await laptop.say("state", playing());
  await rooms.getByName("1").fetch("https://room/", { method: "DELETE" });
  await settled();
  assert.equal(laptop.last("closed").code, 4003);
  const phone = await connect(rooms, "1", "phone");
  assert.deepEqual(phone.last("hello").state, null);
});

// ── Jams ────────────────────────────────────────────────────────────────────

const LEO = { id: 2, name: "Leo" };
const list = (text) => [...text].map((id) => entry(id));

/** Mia's phone, which played "b" of "abc" for 20 seconds, and Leo's laptop. */
async function jamming({ kind = "jam", start = {} } = {}) {
  const { Jam: rooms } = makeRooms({ Jam });
  await rooms.getByName("code").fetch("https://jam/", { method: "POST", body: JSON.stringify({ kind }) });
  const mia = await connect(rooms, "code", "phone");
  await mia.say("start", { playing: true, position: 20, at: Date.now(), list: list("abc"), index: 1, autoplay: true, ...start });
  const leo = await connect(rooms, "code", "laptop", LEO);
  const ready = async (...people) => { for (const one of people) await one.say("ready", { turn: one.last("jam").turn, lead: 60 }); };
  return { rooms, mia, leo, ready };
}
const shown = ({ list: all, index }) => `${ids(all.slice(0, index))}[${ids(all.slice(index, index + 1))}]${ids(all.slice(index + 1))}`;

test("a jam goes on with what its first member played, and others jump in", async () => {
  const { mia, leo } = await jamming();
  const jam = leo.last("jam");
  assert.equal(shown(jam), "a[b]c");
  assert.ok(jam.phase === "playing" && jam.position === 20 && Math.abs(jam.at - Date.now()) < 1000);
  assert.equal(mia.last("jam").list[1].qid, "qb", "the song that plays stays the same one");
  assert.deepEqual(leo.last("people"), {
    t: "people", host: "phone",
    people: [
      { id: "phone", name: "The phone", kind: "phone", person: "Mia", mine: false },
      { id: "laptop", name: "The laptop", kind: "computer", person: "Leo", mine: true },
    ],
  });
  await leo.say("clock", { c: 123 });
  assert.ok(leo.last("clock").c === 123 && Math.abs(leo.last("clock").s - Date.now()) < 1000);
  await leo.say("start", { playing: true, position: 1, list: list("z"), index: 0 });
  assert.equal(mia.count("jam"), 2, "only the first one brings songs"); // entering, and starting
});

test("the next song starts once everyone has it, at the same moment", async () => {
  const { rooms, mia, leo, ready } = await jamming();
  await leo.press("next");
  assert.deepEqual(mia.last("jam").by, { id: "laptop", name: "Leo", do: "next" });
  const { turn, phase, position } = mia.last("jam");
  assert.deepEqual({ phase, position }, { phase: "loading", position: 0 });
  await ready(mia);
  assert.equal(mia.last("jam").phase, "loading");
  rooms.sleep();
  await leo.say("ready", { turn: turn - 1 }); // about the song before
  assert.equal(mia.last("jam").phase, "loading");
  await leo.say("ready", { turn, lead: 400 });
  const start = mia.last("jam");
  const lead = start.at - Date.now();
  assert.ok(start.phase === "playing" && lead > 400 && lead <= 550, `starts in ${lead} ms`);
  assert.equal(leo.last("jam").at, start.at);

  await mia.say("ended", { turn });
  await leo.say("ended", { turn }); // both notice, but it ends once
  assert.equal(mia.last("jam").phase, "paused", "there is nothing after c");
  assert.ok(mia.last("jam").dry);
});

test("a song that ended for one while another went back in it goes on", async () => {
  const { mia, leo } = await jamming();
  const { turn, at } = mia.last("jam");
  await leo.press("seek", { to: 30 });
  await mia.say("ended", { turn, at });
  assert.deepEqual([leo.last("jam").turn, leo.last("jam").phase, leo.last("jam").position], [turn, "playing", 30]);
  await mia.say("ended", { turn, at: leo.last("jam").at });
  assert.equal(leo.last("jam").index, 2);
});

test("someone with a slow connection doesn't hold up the others for long", async () => {
  const { mia, leo, ready } = await jamming();
  await mia.press("next");
  await ready(mia);
  await mia.say("go", { turn: mia.last("jam").turn });
  assert.equal(leo.last("jam").phase, "playing");
});

test("leaving while others wait lets the song start", async () => {
  const { mia, leo, ready } = await jamming();
  await mia.press("next");
  await ready(mia);
  await leo.leave();
  assert.equal(mia.last("jam").phase, "playing");
  assert.equal(mia.last("people").people.length, 1);
});

test("everyone can pause, play, seek and skip", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { mia, leo, ready } = await jamming();
    await ready(mia, leo); // tells how far away they are
    mock.timers.tick(4000);
    await leo.press("pause");
    assert.deepEqual([mia.last("jam").phase, mia.last("jam").position], ["paused", 24]);
    mock.timers.tick(9000);
    await mia.press("play");
    assert.deepEqual([leo.last("jam").phase, leo.last("jam").position, leo.last("jam").at - Date.now()], ["playing", 24, 250]);
    await leo.press("seek", { to: 100 });
    assert.deepEqual([mia.last("jam").position, mia.last("jam").turn], [100, leo.last("jam").turn]);
    mock.timers.tick(2000);
    await leo.press("previous");
    assert.equal(mia.last("jam").position, 0, "first back to the start of the song");
    await leo.press("previous");
    assert.equal(mia.last("jam").phase, "loading");
    await ready(mia, leo);
    await mia.press("pause");
    await mia.press("next");
    await mia.press("pause"); // while it loads
    await ready(mia, leo);
    assert.equal(leo.last("jam").phase, "paused");
    await leo.press("play");
    assert.equal(mia.last("jam").phase, "playing");
  } finally {
    mock.timers.reset();
  }
});

test("everyone can change the list", async () => {
  const { mia, leo } = await jamming();
  const see = () => shown({ ...mia.last("jam"), list: mia.heard.filter((m) => m.list).at(-1).list });
  await leo.press("addToQueue", { songs: [song("d")] });
  assert.equal(see(), "a[b]cd");
  assert.deepEqual(mia.last("jam").by, { id: "laptop", name: "Leo", do: "addToQueue", title: "Song d", count: 1 });
  await leo.press("playNext", { song: song("e") });
  assert.equal(see(), "a[b]ecd");
  await leo.press("move", { qid: "qc", to: 0 });
  assert.equal(see(), "a[b]ced");
  await mia.press("remove", { qid: "qc" });
  assert.equal(see(), "a[b]ed");
  await leo.press("playNow", { song: song("f") });
  assert.equal(see(), "ab[f]ed");
  await leo.press("step", { by: 2 });
  assert.equal(see(), "abfe[d]");
  await leo.press("playList", { songs: [song("x"), song("y")], index: 1 });
  assert.equal(see(), "x[y]");
  await leo.press("clear");
  await leo.press("repeat", { mode: "all" });
  assert.equal(see(), "x[y]x");
  const before = mia.count("jam");
  for (const action of ["jumpTo", "nonsense", "__proto__", "constructor"]) await leo.press(action, { qid: "gone" });
  await leo.press("playNow", { song: { video_id: "bad" } });
  await leo.press("playList", { songs: [] });
  assert.equal(see(), "x[y]x");
  assert.ok(mia.count("jam") >= before);
});

test("songs that are found for an empty list play at once", async () => {
  const { mia, leo, ready } = await jamming({ start: { index: 2 } });
  await mia.say("ended", { turn: mia.last("jam").turn });
  assert.ok(leo.last("jam").dry);
  await mia.press("suggest", { anchor: "other", songs: [song("s")] });
  assert.ok(leo.last("jam").dry, "these were for another list");
  await mia.press("suggest", { anchor: "qc", songs: [song("s"), song("t")] });
  const jam = leo.last("jam");
  assert.deepEqual([shown(jam), jam.phase, jam.list[3].picked], ["abc[s]t", "loading", true]);
  await ready(mia, leo);
  assert.equal(leo.last("jam").phase, "playing");
  await leo.press("autoplay", { on: false });
  assert.equal(shown(leo.last("jam")), "abc[s]");
});

test("a list that is over starts again with its last song", async () => {
  const { mia, leo, ready } = await jamming({ start: { index: 2, autoplay: false } });
  const { turn } = mia.last("jam");
  await mia.say("ended", { turn });
  assert.deepEqual([leo.last("jam").phase, leo.last("jam").position, leo.last("jam").dry], ["paused", 0, false]);
  await leo.press("play");
  assert.deepEqual([mia.last("jam").phase, mia.last("jam").turn, shown(mia.heard.filter((m) => m.list).at(-1))], ["loading", turn + 1, "ab[c]"]);
  await ready(mia, leo);
  assert.equal(mia.last("jam").phase, "playing");
});

test("skipping the last song goes on with it until there is another", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    for (const patience of [5000, 60_000]) {
      const { mia, leo } = await jamming({ start: { index: 2 } });
      await leo.press("next");
      assert.equal(leo.last("note").text, "Finding more songs");
      assert.deepEqual([mia.last("jam").phase, mia.last("jam").dry, mia.count("note")], ["playing", true, 0]);
      mock.timers.tick(patience);
      await mia.press("suggest", { anchor: "qc", songs: [song("s")] });
      // Not if they only came when nobody thought of it any more.
      assert.equal(shown(leo.last("jam")), patience < 20_000 ? "abc[s]" : "ab[c]s");
      assert.equal(leo.last("jam").dry, false);
    }
    const { leo } = await jamming({ start: { index: 2, autoplay: false } });
    await leo.press("next");
    assert.equal(leo.last("note").text, "Nothing else in the queue");
    assert.equal(leo.last("jam").phase, "playing");
  } finally {
    mock.timers.reset();
  }
});

test("buttons for a song do nothing before there is one", async () => {
  const { Jam: rooms } = makeRooms({ Jam });
  await rooms.getByName("code").fetch("https://jam/", { method: "POST", body: "{}" });
  const mia = await connect(rooms, "code", "phone");
  for (const action of ["next", "previous", "play", "pause", "seek"]) await mia.press(action, { to: 5 });
  assert.deepEqual([mia.last("jam").phase, mia.count("note")], ["empty", 0]);
  await mia.press("addToQueue", { songs: [song("a"), song("b")] });
  assert.deepEqual([shown(mia.last("jam")), mia.last("jam").phase], ["[a]b", "loading"]);
});

test("what isn't a song doesn't move the place in a list", async () => {
  const { mia, leo } = await jamming({ start: { list: [{}, entry("a"), { video_id: "bad" }, entry("b"), entry("c")], index: 3 } });
  assert.equal(shown(leo.last("jam")), "a[b]c");
  await mia.press("playList", { songs: [null, song("x"), song("y")], index: 2 });
  assert.equal(shown(leo.last("jam")), "x[y]");
});

test("long lists stay small enough to be sent, and aren't for every song", async () => {
  const many = Array.from({ length: 1990 }, (_, i) => entry(`n${i}`));
  const { mia, leo } = await jamming({ start: { list: many, index: 0 } });
  await leo.press("addToQueue", { songs: Array.from({ length: 30 }, (_, i) => song(`m${i}`)) });
  assert.equal(leo.last("note").text, "The list is full");
  const lists = () => mia.heard.filter((message) => message.list).length;
  const before = lists();
  for (let i = 0; i < 320; i++) await leo.press("next");
  assert.deepEqual([lists() - before, mia.last("jam").index], [1, 219]);
  const { list: all } = mia.heard.filter((message) => message.list).at(-1);
  assert.equal(all[219].qid, "qn320");
});

test("one song that repeats starts over for everyone", async () => {
  const { mia, leo } = await jamming();
  await leo.press("repeat", { mode: "track" });
  const { turn } = mia.last("jam");
  await mia.say("ended", { turn });
  assert.deepEqual([mia.last("jam").index, mia.last("jam").turn, mia.last("jam").phase], [1, turn + 1, "loading"]);
  await leo.press("next");
  assert.equal(mia.last("jam").index, 2);
});

test("a song nobody can play is skipped, one that one person can't isn't", async () => {
  const { mia, leo, ready } = await jamming({ start: { list: list("abcdefgh") } });
  await mia.press("next");
  await leo.say("failed", { turn: leo.last("jam").turn });
  await ready(mia);
  assert.deepEqual([leo.last("jam").index, leo.last("jam").phase], [2, "playing"]);
  await mia.press("next");
  for (let i = 0; i < 3; i++) for (const one of [mia, leo]) await one.say("failed", { turn: one.last("jam").turn });
  assert.deepEqual([leo.last("jam").index, leo.last("jam").phase], [5, "paused"], "and it gives up in the end");
});

test("a song that whoever is left can't play waits for the one who could", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    for (const returns of [true, false]) {
      const { rooms, mia, leo, ready } = await jamming();
      await mia.press("next");
      await leo.say("failed", { turn: leo.last("jam").turn });
      await mia.drop();
      assert.deepEqual([leo.last("jam").phase, leo.last("jam").index], ["loading", 2]);
      mock.timers.tick(10_000);
      await rooms.ring();
      if (returns) {
        const back = await connect(rooms, "code", "phone");
        await ready(back);
        mock.timers.tick(10_000);
        await rooms.ring();
        await settled();
        assert.deepEqual([leo.last("jam").phase, leo.last("jam").index], ["playing", 2]);
      } else {
        mock.timers.tick(6000);
        await rooms.ring();
        await settled();
        assert.deepEqual([leo.last("jam").phase, leo.last("jam").index], ["paused", 2], "there is no other song");
        await leo.press("play");
        assert.equal(leo.last("jam").phase, "loading", "it gets another try");
      }
    }
  } finally {
    mock.timers.reset();
  }
});

test("a song that whoever is left can't play is over when the one who could leaves", async () => {
  const { mia, leo, ready } = await jamming({ start: { index: 0 } });
  await mia.press("next");
  await leo.say("failed", { turn: leo.last("jam").turn });
  await ready(mia);
  assert.deepEqual([leo.last("jam").phase, leo.last("jam").index], ["playing", 1]);
  await mia.leave();
  assert.deepEqual([leo.last("jam").phase, leo.last("jam").index], ["loading", 2]);
});

test("going on alone stops one's other devices, but never friends", async () => {
  for (const kind of ["together", "jam"]) {
    const { mia, leo } = await jamming({ kind });
    await leo.say("end");
    assert.deepEqual(mia.last("over"), kind === "together" ? { t: "over", by: "laptop" } : undefined);
    assert.equal(leo.count("over"), 0);
  }
});

test("nobody can take the place of someone else's device", async () => {
  const { rooms, mia } = await jamming();
  const ann = await connect(rooms, "code", "phone", { id: 3, name: "Ann" });
  assert.deepEqual([ann.last("closed").code, mia.count("closed")], [4002, 0]);
  assert.deepEqual(mia.last("people").people.map(({ person }) => person), ["Mia", "Leo"]);
});

test("a jam waits for people to come back, and ends if nobody does", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { rooms, mia, leo } = await jamming();
    await leo.leave();
    mock.timers.tick(3000);
    await mia.leave();
    rooms.sleep();
    mock.timers.tick(3_600_000);
    const back = await connect(rooms, "code", "phone");
    assert.deepEqual([back.last("jam").phase, back.last("jam").position, shown(back.last("jam"))], ["paused", 23, "a[b]c"]);
    await rooms.run("code", (jam) => jam.alarm());
    assert.equal(back.count("over"), 0, "someone is here");
    await back.leave();
    await rooms.run("code", (jam, ctx) => { assert.equal(ctx.alarmAt - Date.now(), 21_600_000); return jam.alarm(); });
    const late = await connect(rooms, "code", "phone");
    assert.equal(late.count("over"), 1);
    assert.equal(late.last("closed").code, 4004);
  } finally {
    mock.timers.reset();
  }
});

test("a jam goes on for those whose connection broke, until the song is over", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { rooms, mia, leo } = await jamming();
    const later = async (ms) => { rooms.sleep(); mock.timers.tick(ms); await rooms.ring(); };
    const place = ({ phase, position, at, play }) => [phase, position, at, play];
    await mia.drop();
    await later(2000);
    await leo.drop();
    await later(155_000);
    const back = await connect(rooms, "code", "phone");
    assert.deepEqual(place(back.last("jam")), ["playing", 20, 1_000_000, true], "as if nothing had happened");

    // It is 177 seconds into a song of 3 minutes, and everyone gets some time to come back.
    await back.drop();
    await later(59_000);
    const again = await connect(rooms, "code", "phone");
    assert.equal(again.last("jam").phase, "playing");
    await again.press("seek", { to: 30 });
    await again.drop();
    await later(160_000);
    const late = await connect(rooms, "code", "phone");
    assert.deepEqual(place(late.last("jam")).slice(0, 2), ["paused", 30]);
    await late.press("play");
    await late.drop();
    await later(200_000);
    await later(21_500_000);
    assert.equal((await connect(rooms, "code", "phone")).count("over"), 0);
  } finally {
    mock.timers.reset();
  }
});

test("a computer that fell asleep in a jam finds the song where it was", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { rooms, mia, leo } = await jamming();
    await leo.leave();
    mock.timers.tick(30_000);
    mia.socket.send("ping");
    await settled();
    // Nobody notices until it is back.
    mock.timers.tick(3_600_000);
    const back = await connect(rooms, "code", "phone");
    assert.equal(mia.last("closed").code, 4002);
    assert.deepEqual([back.last("jam").phase, back.last("jam").position], ["paused", 50]);
  } finally {
    mock.timers.reset();
  }
});

test("others hear who left on purpose", async () => {
  const { rooms, mia, leo } = await jamming();
  const ann = await connect(rooms, "code", "tablet", { id: 3, name: "Ann" });
  await leo.drop();
  assert.ok(!("bye" in mia.last("people")));
  await ann.leave();
  assert.deepEqual([mia.last("people").bye, mia.last("people").people.length], ["tablet", 1]);
});

test("jams have codes that are hard to guess, and friends see only first names", async () => {
  const rooms = makeRooms({ Jam });
  const { code } = await createJam({ rooms, body: { kind: "jam" } });
  assert.match(code, /^[a-hjkmnp-z2-9]{8}$/);
  const db = { prepare: () => ({ bind: () => ({ first: async () => ({ name: "आयुष राज" }) }) }) };
  const request = new Request(`https://x/jams/${code}`, { headers: { Upgrade: "websocket", Authorization: "Bearer secret" } });
  const { webSocket: socket } = await joinJam({ rooms, db, request, user: 7 }, code);
  const heard = [];
  socket.hears = (text) => heard.push(JSON.parse(text));
  socket.send(JSON.stringify({ t: "hello", device: { id: "p", name: "P", kind: "phone" } }));
  await settled();
  assert.equal(heard.find(({ t }) => t === "people").people[0].person, "आयुष");
});
