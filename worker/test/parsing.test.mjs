import assert from "node:assert/strict";
import { test } from "node:test";

import { splitSpeech } from "../src/ai.js";
import { toSong } from "../src/library.js";
import { cleanTitle, parseDuration, parseLrc, pickBest, searchesFor, splitTitle } from "../src/lyrics.js";
import { romanize } from "../src/romanize.js";
import { formatDuration, searchSongs } from "../src/search.js";
import { parseEmbed, parseSpotifyUrl } from "../src/spotify.js";

test("cleans up video titles", () => {
  assert.equal(cleanTitle("Blinding Lights (Official Video) [4K]"), "Blinding Lights");
  assert.equal(cleanTitle("Starboy ft. Daft Punk (Official Video)"), "Starboy");
  assert.equal(cleanTitle("Kesariya | Brahmastra | Ranbir"), "Kesariya");
  assert.deepEqual(splitTitle("The Weeknd - Blinding Lights (Official Audio)", "TheWeekndVEVO"), ["The Weeknd", "Blinding Lights"]);
  assert.deepEqual(splitTitle("Hello - Adele", "Adele - Topic"), ["Adele", "Hello"]);
  assert.deepEqual(splitTitle("Hello", "AdeleVEVO"), ["Adele", "Hello"]);
});

test("parses synced lyrics", () => {
  assert.deepEqual(parseLrc("[ar:X]\n[00:12.50][01:02.5]Again\n[00:01]First\n[00:05.00]\n"), [
    { time: 1, text: "First" },
    { time: 12.5, text: "Again" },
    { time: 62.5, text: "Again" },
  ]);
});

test("prefers synced lyrics of the right length", () => {
  const synced = { syncedLyrics: "x", duration: 200 };
  const otherCut = { syncedLyrics: "x", duration: 300 };
  const plain = { plainLyrics: "x", duration: 200 };
  assert.equal(pickBest([plain, otherCut, synced], 201), synced);
  assert.equal(pickBest([otherCut, plain], 201), plain); // timings from another cut are no use
  assert.equal(pickBest([{ duration: 200 }], 200), null);
  assert.equal(parseDuration("1:02:03"), 3723);
  assert.equal(parseDuration("junk"), 0);
});

test("finds the song in messy titles", () => {
  const first = (title, channel) => searchesFor(title, channel)[0];
  assert.deepEqual(first("Raga x Seedhe Maut - Kuch Mat Kar (Video) | Prod. by Hashbas", "RAGA"), { track_name: "Kuch Mat Kar", artist_name: "Raga" });
  assert.equal(cleanTitle("4K Remastered - Chaiyya Chaiyya | Shahrukh Khan"), "Chaiyya Chaiyya");
  assert.equal(cleanTitle("Arabic Kuthu - Video Song | Beast"), "Arabic Kuthu");
  assert.ok(searchesFor("Tum Hi Ho | Arijit Singh | Aashiqui 2", "T-Series").some((s) => s.q === "Tum Hi Ho"));
  assert.ok(searchesFor("Apna Bana Le - Bhediya | Varun", "Zee Music").some((s) => s.q === "Apna Bana Le"));
});

test("writes other scripts in English letters", async (t) => {
  t.mock.method(console, "error", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json([[[null, null, null, "main ghar\nnāṉ"]]]));
  assert.deepEqual(await romanize({}, ["मैं घर", "hello", "நான்", "मैं घर"]), ["main ghar", "hello", "nan", "main ghar"]);
  assert.deepEqual(await romanize({}, ["only English – ok ♪"]), ["only English – ok ♪"]);
  assert.equal(fetch.mock.callCount(), 1);
  // Never shift the words: with the wrong number of lines, keep the original.
  assert.deepEqual(await romanize({}, ["मैं"]), ["मैं"]);
});

test("understands Spotify links and pages", () => {
  assert.deepEqual(parseSpotifyUrl(" https://open.spotify.com/intl-de/album/abc123?si=x"), { kind: "album", id: "abc123" });
  assert.throws(() => parseSpotifyUrl("https://evil.example/playlist/abc"), { status: 400 });
  const entity = { name: "Mix", trackList: [{ title: "Hello", subtitle: "Adele" }, { title: "Solo" }, {}] };
  const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script>`;
  assert.deepEqual(parseEmbed(page), { name: "Mix", queries: ["Adele - Hello", "Solo"] });
  assert.deepEqual(parseEmbed("<html>"), { name: "Spotify Import", queries: [] });
});

test("reads the official search", async (t) => {
  assert.equal(formatDuration("PT3M5S"), "3:05");
  assert.equal(formatDuration("PT1H2M"), "1:02:00");
  assert.equal(formatDuration("PT45S"), "0:45");
  assert.equal(formatDuration("P0D"), "");

  t.mock.method(console, "error", () => {});
  const video = (id, duration) => ({ id, snippet: { title: id, channelTitle: "C" }, contentDetails: { duration } });
  const answers = [
    { items: [{ id: { videoId: "b" } }, { id: { videoId: "live" } }, { id: { videoId: "a" } }] },
    { items: [video("a", "PT1M"), video("b", "PT2M"), video("live", "P0D")] },
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(answers.shift()));
  const songs = await searchSongs({ YOUTUBE_API_KEY: "secret" }, "x");
  assert.deepEqual(songs.map((s) => [s.video_id, s.duration]), [["b", "2:00"], ["a", "1:00"]]);
  assert.ok(fetch.mock.calls.every((c) => !c.arguments[0].includes("secret")));

  fetch.mock.mockImplementation(async () =>
    Response.json({ error: { errors: [{ reason: "quotaExceeded" }] } }, { status: 403 })
  );
  await assert.rejects(searchSongs({}, "x"), { status: 429 });
});

test("splits speech without losing words", () => {
  const text = "word ".repeat(100).trim();
  const pieces = splitSpeech(text);
  assert.ok(pieces.every((p) => p.length <= 180));
  assert.equal(pieces.join(" "), text);
});

test("rejects songs without a proper ID", () => {
  assert.throws(() => toSong({ video_id: "../../etc" }), { status: 422 });
  assert.throws(() => toSong(null), { status: 422 });
  assert.equal(toSong({ video_id: "aaaaaaaaaaa", title: "x".repeat(900) }).title.length, 500);
});
