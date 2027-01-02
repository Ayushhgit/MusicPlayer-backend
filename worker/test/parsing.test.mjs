import assert from "node:assert/strict";
import { test } from "node:test";

import { recommend, recommendPrompt } from "../src/ai.js";
import { toSong } from "../src/library.js";
import {
  cleanTitle, findLyrics, parseDuration, parseLrc, pickBest, searchesFor, splitTitle, withoutWordTimes,
} from "../src/lyrics.js";
import { romanize } from "../src/romanize.js";
import { formatDuration, searchSongs } from "../src/search.js";
import worker from "../src/index.js";
import { parseEmbed, parseSpotifyUrl } from "../src/spotify.js";
import { YOUTUBE_CLIENTS } from "../src/youtube.js";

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

test("leaves out when each word is sung, and by whom", () => {
  const karaoke = [
    "[ti:Song]",
    "[01:29.52]v1: <01:29.529>कि <01:30.014>मैं <01:30.373>भी <01:33.941>",
    "[01:59.56]v2:<01:59.561>to<02:00.393>day <02:00.802>we <02:01.097> go",
    "[bg: <02:03.10>ooh <02:03.50>ooh]",
    "[02:05.00][02:15.00]F: <02:05.00>again",
    "[02:20.00]v1: <02:20.00>",
    "[02:30.00]Mia: it's <3 and [x]",
  ].join("\n");
  assert.deepEqual(parseLrc(withoutWordTimes(karaoke)), [
    { time: 89.52, text: "कि मैं भी" },
    { time: 119.56, text: "today we go" },
    { time: 125, text: "again" },
    { time: 135, text: "again" },
    { time: 150, text: "Mia: it's <3 and [x]" },
  ]);
  assert.equal(withoutWordTimes("v1: <00:01.00>One <00:02.00>two\nv2: three"), "One two\nthree");
  const usual = "[00:12.50][01:02.5]F: Again <3\n\n[00:01]  First";
  assert.equal(withoutWordTimes(usual), usual);
  assert.equal(withoutWordTimes(null), null);
});

test("prefers synced lyrics of the right length", () => {
  const synced = { syncedLyrics: "x", duration: 200 };
  const otherCut = { syncedLyrics: "x", duration: 300 };
  const plain = { plainLyrics: "x", duration: 200 };
  assert.deepEqual(pickBest([plain, otherCut, synced], 201), { item: synced, synced: true, sure: true });
  // Timings from another cut only go to apps where the listener can move them.
  assert.deepEqual(pickBest([otherCut, plain], 201), { item: plain, synced: false, sure: false });
  assert.deepEqual(pickBest([otherCut, plain], 201, { far: true }), { item: otherCut, synced: true, sure: false });
  assert.equal(pickBest([{ syncedLyrics: "x", duration: 206 }], 200).sure, false);
  assert.equal(pickBest([synced], 0).sure, false); // the length isn't known
  assert.equal(pickBest([{ duration: 200 }], 200), null);
  assert.equal(parseDuration("1:02:03"), 3723);
  assert.equal(parseDuration("junk"), 0);
});

/** Lyrics with five different lines, the first after `start` seconds. */
const timed = (duration, start, id = `${duration}:${start}`) => ({
  id, duration, trackName: "Colors", artistName: "Black Pumas", plainLyrics: "plain",
  syncedLyrics: ["one", "two", "three", "four", "five"]
    .map((word, i) => `[00:${(start + i * 5).toFixed(2).padStart(5, "0")}]line ${word}`)
    .join("\n"),
});

test("picks the timing that fits", () => {
  // Most entries of this length agree, so the odd one out is wrong.
  const odd = timed(200, 9);
  const usual = timed(201, 12);
  assert.equal(pickBest([odd, usual, timed(201.5, 12.1)], 200).item, usual);

  // A video with an intro: entries of its length, some with the studio version's times.
  const studio = timed(180, 10);
  const copy = timed(200, 10);
  const own = timed(201, 15);
  const video = { video: true };
  assert.deepEqual(pickBest([copy, studio], 200, video), { item: copy, synced: true, sure: false });
  assert.deepEqual(pickBest([copy, studio], 200), { item: copy, synced: true, sure: true });
  assert.deepEqual(pickBest([copy, timed(200, 10, "again"), studio, own], 200, video), { item: own, synced: true, sure: true });
});

test("is only sure of lyrics when the artist and the title fit", async (t) => {
  let results = [];
  t.mock.method(globalThis, "fetch", async () => Response.json(results));
  const entry = (trackName, artistName, duration = 200) => ({ ...timed(duration, 10, `${trackName}:${artistName}:${duration}`), trackName, artistName, plainLyrics: `${trackName} by ${artistName}` });
  const find = async (title, channel, ...entries) => {
    results = entries;
    const { sure, plain } = await findLyrics(title, channel, "3:20");
    return [plain, sure];
  };

  // Songs that fit, from artists and labels.
  for (const [title, channel, track, artist] of [
    ["The Weeknd - Blinding Lights (Official Video)", "TheWeekndVEVO", "Blinding Lights", "The Weeknd"],
    ["Hello", "Adele - Topic", "Hello", "Adele"],
    ["Black Sabbath", "Black Sabbath - Topic", "Black Sabbath", "Black Sabbath"],
    ["The Who - My Generation", "Some Uploads", "My Generation", "The Who"],
    ["U2 - One (Official Music Video)", "U2VEVO", "One", "U2"],
    ["Tum Hi Ho | Arijit Singh | Aashiqui 2 | Mithoon", "T-Series", "Tum Hi Ho", "Mithoon, Arijit Singh"],
    ["Arijit Singh: Tum Hi Ho Full Video Song With Lyrics", "T-Series", "Tum Hi Ho", "Arijit Singh"],
    ["Khuda Jaane - Full Song | Bachna Ae Haseeno | KK | Shilpa Rao", "YRF", "Khuda Jaane", "KK"],
    ["Raataan Lambiyan Shershaah Sidharth Kiara Jubin Nautiyal", "Sony Music India", "Raataan Lambiyan", "Jubin Nautiyal"],
    ["Seedhe Maut - Nanchaku ft MC STΔN | Official Video", "Seedhe Maut", "Nanchaku", "Seedhe Maut"],
    ["KR$NA - Saza-E-Maut ft. Raftaar", "KR$NA", "Saza-E-Maut", "Krsna"],
    ["Brown Munde - AP Dhillon | Gurinder Gill", "Run-Up Records", "Brown Munde", "AP Dhillon"],
    ["तुम ही हो | अरिजीत सिंह", "T-Series", "तुम ही हो", "अरिजीत सिंह"],
  ]) {
    assert.deepEqual(await find(title, channel, entry(track, artist)), [`${track} by ${artist}`, true], title);
  }

  // Common words say nothing about the artist, and neither does a word of the title.
  assert.equal((await find("The Weeknd - Save Your Tears", "TheWeekndVEVO", entry("Save Your Tears", "The Killers")))[1], false);
  assert.equal((await find("Love Story", "Taylor Swift", entry("Love Story", "Love Unlimited")))[1], false);
  assert.equal((await find("Mere Gully Mein | Divine", "Zee Music", entry("Mere Gully Mein", "Roxy Music")))[1], false);
  // By its length alone, a song may be shown but not trusted.
  assert.deepEqual(await find("Kesariya | Brahmastra", "Sony", entry("Kesariya", "Pritam")), ["Kesariya by Pritam", false]);
  assert.deepEqual(await find("Can I Call You Tonight", "Dayglow", entry("You", "Someone")), ["", false]);
  // One word of the title isn't the title.
  assert.equal((await find("Dua Lipa - Love Again", "Dua Lipa", entry("Love", "Dua Lipa")))[1], false);
  assert.deepEqual(
    await find("Dua Lipa - Love Again", "Dua Lipa", entry("Love", "Dua Lipa"), entry("Love Again", "Dua Lipa", 201)),
    ["Love Again by Dua Lipa", true]
  );
  assert.deepEqual(
    await find("Dua Lipa - Love Again", "Dua Lipa", entry("Love Again", "Someone"), entry("Love Again", "Dua Lipa", 202)),
    ["Love Again by Dua Lipa", true]
  );
});

test("shows lyrics that are made for karaoke like any others", async (t) => {
  const item = {
    id: 1, trackName: "Colors", artistName: "Black Pumas", duration: 200,
    syncedLyrics: "[00:10.00]v1: <00:10.00>line <00:11.00>one\n[00:20.00]v2: <00:20.00>line <00:21.00>two",
    plainLyrics: "v1: <00:10.00>line <00:11.00>one\n\n[00:20.00] v2: <00:20.00>line <00:21.00>two",
  };
  t.mock.method(globalThis, "fetch", async () => Response.json([item]));
  const lyrics = await findLyrics("Black Pumas - Colors", "Black Pumas", "3:20");
  assert.deepEqual(lyrics, {
    synced: true, sure: true, lines: [{ time: 10, text: "line one" }, { time: 20, text: "line two" }], plain: "line one\n\nline two",
  });
});

test("copes when the lyrics site is busy", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const busy = () => new Response("", { status: 429 });
  const answers = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => answers.shift()?.() ?? busy());
  const find = async (...args) => {
    const result = findLyrics("Black Pumas - Colors (Official Music Video)", "Black Pumas", "3:20", ...args);
    result.catch(() => {});
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(1000);
    }
    return result;
  };

  answers.push(busy, () => Response.json([timed(200, 10), timed(180, 10)]));
  const lyrics = await find();
  assert.deepEqual([lyrics.synced, lyrics.sure, lyrics.lines.length, lyrics.partial], [true, false, 5, undefined]);
  assert.equal(fetch.mock.callCount(), 2);

  await assert.rejects(find(), { status: 503 }); // not "no lyrics"
  assert.equal(fetch.mock.callCount(), 4); // and it stopped asking

  const other = () => Response.json([timed(180, 10)]);
  answers.push(other, other, other, other);
  assert.equal((await find()).synced, false);
  answers.length = 0;
  answers.push(other, () => new Response("", { status: 500 }), other, other);
  assert.equal((await find()).partial, true); // there may be better ones
  answers.length = 0;
  answers.push(other, other, other, other);
  assert.deepEqual((await find({ far: true })).lines[0], { time: 10, text: "line one" });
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

test("rejects songs without a proper ID", () => {
  assert.throws(() => toSong({ video_id: "../../etc" }), { status: 422 });
  assert.throws(() => toSong(null), { status: 422 });
  assert.equal(toSong({ video_id: "aaaaaaaaaaa", title: "x".repeat(900) }).title.length, 500);
});

test("asks for songs that go with the current one", async (t) => {
  t.mock.method(console, "error", () => {});
  const songs = [{ title: "Nanchaku", channel: "Seedhe Maut" }, { title: "Too Sweet", channel: "Hozier" }];
  const prompt = recommendPrompt(songs, ["raga - aag"], 12);
  assert.ok(prompt.indexOf("Nanchaku by Seedhe Maut") < prompt.indexOf("genre"));
  assert.match(prompt, /context only:\n- Too Sweet by Hozier/);
  assert.match(prompt, /know already:\n- raga - aag/);
  assert.doesNotMatch(recommendPrompt([songs[0]], [], 5), /context only|know already/);

  const reply = (data) => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }] });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    reply({ vibe: "desi hip hop", songs: ["A - One", "A - One", "", 3, "B - Two", "C - Three"] })
  );
  assert.deepEqual(await recommend({}, songs, { count: 2 }), ["A - One", "B - Two"]);
  const [url, { body }] = fetch.mock.calls[0].arguments;
  assert.match(url, /gemini-3\.6-flash:/); // not the lite model behind gemini-2.5-flash
  assert.equal(JSON.parse(body).generationConfig.thinkingConfig.thinkingLevel, "low");
  fetch.mock.mockImplementation(async () => reply({ vibe: "nothing" }));
  await assert.rejects(recommend({}, songs, { count: 2 }), { status: 502 });
});

test("answers old and new versions of the app", async (t) => {
  const texts = [];
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    texts.push(JSON.parse(body).contents[0].parts[0].text);
    return Response.json({ candidates: [{ content: { parts: [{ text: '{"vibe":"x","songs":["A - One"]}' }] } }] });
  });
  // Cloudflare's own comparison, which Node doesn't have.
  crypto.subtle.timingSafeEqual ??= (a, b) => Buffer.from(a).equals(Buffer.from(b));
  const env = { APP_API_KEY: "key" };
  const ask = async (path, body) => {
    const options = { headers: { "x-api-key": "key" }, ...(body && { method: "POST", body: JSON.stringify(body) }) };
    return (await worker.fetch(new Request(`https://x${path}`, options), env)).json();
  };
  const recent_songs = [{ title: "Now", channel: "A" }, { title: "Before", channel: "B" }];
  assert.deepEqual(await ask("/ai/autoplay", { recent_songs, count: 5 }), { queries: ["A - One"] });
  assert.deepEqual(await ask("/ai/autoplay", { recent_songs, count: 5, avoid: ["b - x", 7] }), { queries: ["A - One"] });
  assert.match(texts[0], /starts from this song:\nNow by A/);
  assert.match(texts[1], /- b - x\n/);

  const { search, players, music } = await ask("/youtube-clients");
  assert.ok(search && players.length);
  assert.deepEqual(music, YOUTUBE_CLIENTS.music);
});
