import assert from "node:assert/strict";
import { test } from "node:test";

import { splitSpeech } from "../src/ai.js";
import { toSong } from "../src/library.js";
import { cleanTitle, parseDuration, parseLrc, pickBest, splitTitle } from "../src/lyrics.js";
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
  assert.equal(pickBest([plain, otherCut], 201), otherCut);
  assert.equal(pickBest([{ duration: 200 }], 200), null);
  assert.equal(parseDuration("1:02:03"), 3723);
  assert.equal(parseDuration("junk"), 0);
});

test("understands Spotify links and pages", () => {
  assert.deepEqual(parseSpotifyUrl(" https://open.spotify.com/intl-de/album/abc123?si=x"), { kind: "album", id: "abc123" });
  assert.throws(() => parseSpotifyUrl("https://evil.example/playlist/abc"), { status: 400 });
  const entity = { name: "Mix", trackList: [{ title: "Hello", subtitle: "Adele" }, { title: "Solo" }, {}] };
  const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script>`;
  assert.deepEqual(parseEmbed(page), { name: "Mix", queries: ["Adele - Hello", "Solo"] });
  assert.deepEqual(parseEmbed("<html>"), { name: "Spotify Import", queries: [] });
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
