import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { findLyrics } from "../src/lyrics.js";
import { moveLines, readTiming, timingWithout } from "../src/videoTiming.js";

const at = (...times) => times.map((time) => ({ time, text: `at ${time}` }));
const timesOf = (lines) => lines.map((line) => line.time);

test("moves lines by the video's intro, and past a scene in the middle", () => {
  // 20 s of intro, and the song stops for 10 s after its first minute.
  const timing = readTiming("0,20,60;60,90,120", "180");
  assert.deepEqual(timesOf(moveLines(at(0, 30, 59.9, 60, 100), timing)), [20, 50, 89.9, 90, 130]);
  // The video leaves out the second verse.
  assert.deepEqual(timesOf(moveLines(at(10, 70, 130), readTiming("0,5,60;120,65,60", "180"))), [15, 75]);
  // The video starts later than the song.
  assert.deepEqual(timesOf(moveLines(at(5, 40), readTiming("30,0,100", "130"))), [0, 10]);
  for (const bad of ["", "a,b,c", "0,1", "0,-1,5"]) assert.equal(readTiming(bad, "180"), null);
  assert.equal(readTiming("0,1,5", undefined), null);
});

test("works out the song from the parts that aren't music", () => {
  assert.deepEqual(timingWithout([[200, 210], [0, 20]], 210), { length: 180, pieces: [{ song: 0, video: 20, length: 180 }] });
  assert.deepEqual(timingWithout([[0, 10], [5, 12], [50, 60]], 100).pieces, [
    { song: 0, video: 12, length: 38 }, { song: 38, video: 60, length: 40 },
  ]);
  assert.equal(timingWithout([[0, 210]], 210), null);
});

test("puts lyrics in step with a music video", async (t) => {
  const words = ["one", "two", "three", "four", "five", "six"];
  const lrc = (shift) => words.map((word, i) => `[00:${String(10 + i * 5 + shift).padStart(2, "0")}.00]${word}`).join("\n");
  const entry = (id, duration, shift = 0) => ({ id, trackName: "Song", artistName: "Artist", duration, syncedLyrics: lrc(shift) });
  const id = "abcdefghijk";
  const hash = createHash("sha256").update(id).digest("hex");
  let entries = [];
  let marked = null;
  let down = false;
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(String(url));
    if (!String(url).startsWith("https://sponsor.ajay.app/")) return Response.json(entries);
    assert.ok(String(url).includes(`/${hash.slice(0, 5)}?`)); // never the ID itself
    if (down) return new Response("", { status: 503 });
    return marked ? Response.json([{ videoID: "other", segments: [] }, { videoID: id, segments: marked }]) : new Response("", { status: 404 });
  });
  const find = (more) => findLyrics("Artist - Song (Official Video)", "Artist", "3:30", { far: true, video: id, ...more });

  // An entry with the video's length that was copied from the song's timing: early by the intro.
  entries = [entry(1, 210), entry(2, 180)];
  assert.deepEqual([(await find()).lines[0].time, (await find()).sure], [10, false]);
  // Nothing marked is an answer. No answer may mean the lyrics are early.
  assert.equal((await find()).partial, undefined);
  t.mock.method(console, "error", () => {});
  down = true;
  assert.deepEqual([(await find()).lines[0].time, (await find()).partial], [10, true]);
  assert.equal((await find({ song: "180", map: "0,25,180" })).partial, undefined);
  down = false;
  marked = [{ segment: [0, 20], votes: 2, videoDuration: 210 }, { segment: [200, 210], votes: 0, videoDuration: 0 }];
  assert.deepEqual([(await find()).lines[0].time, (await find()).sure], [30, true]);
  marked[0].videoDuration = 150; // marked for another cut
  marked[1].votes = -2;
  assert.equal((await find()).lines[0].time, 10);

  // What the app knows comes first, and nobody else is asked.
  asked.length = 0;
  const known = await find({ song: "180", map: "0,25,180" });
  assert.deepEqual([known.lines[0].time, known.sure], [35, true]);
  assert.ok(asked.every((url) => !url.includes("sponsor")));

  // Lyrics that were timed for this video stay as they are.
  marked = null;
  entries = [entry(1, 210, 20), entry(2, 180)];
  assert.deepEqual([(await find()).lines[0].time, (await find()).sure], [30, true]);
});
