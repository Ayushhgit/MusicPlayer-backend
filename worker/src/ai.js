import { getJson, HttpError } from "./http.js";

// The second is for when the first is overloaded or out of free requests.
const MODELS = [
  { model: "gemini-2.5-flash", timeout: 12000 },
  { model: "gemini-flash-lite-latest", timeout: 12000 },
];
// Google now answers for gemini-2.5-flash with a lite model that makes up songs. This one
// knows music, but takes 10 to 20 seconds. The app waits 40 seconds or a little more.
const MUSIC_MODELS = [
  { model: "gemini-3.6-flash", timeout: 25000 },
  { model: "gemini-flash-lite-latest", timeout: 12000 },
];
const MAX_SPEECH = 180; // characters Google's speech service takes at once

export async function askGemini(env, prompt, config = {}, models = MODELS) {
  let failure;
  for (const { model, timeout } of models) {
    try {
      const reply = await askModel(model, env, prompt, config, timeout);
      if (reply) return reply;
      failure = new Error(`${model} gave an empty answer`);
    } catch (error) {
      failure = error;
    }
    console.error(`${model}:`, failure.message);
  }
  throw failure;
}

async function askModel(model, env, prompt, config, timeout) {
  const data = await getJson(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    timeout,
    headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      // Most of these are simple, and thinking first makes them several times slower.
      generationConfig: { thinkingConfig: { thinkingBudget: 0 }, ...config },
    }),
  });
  return (data.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("").trim();
}

const describe = (song) =>
  `${String(song?.title || "Unknown").slice(0, 200)} by ${String(song?.channel || "Unknown").slice(0, 100)}`;

/**
 * What to ask for songs that go with the first of `songs`. The others only give context:
 * weighing them all equally is what used to pull the answers away from the current song.
 */
export function recommendPrompt(songs, avoid, count) {
  const [current, ...others] = songs;
  const list = (items) => items.map((item) => `- ${item}`).join("\n");
  return `You are an expert music curator making a radio that starts from this song:
${describe(current)}

First work out its exact genre and subgenre, scene, era, mood, tempo and energy. Then recommend ${count} other songs
a fan of this very song would want to hear next.
- Genre, mood and energy must match the song. The language may differ if they do.
- Look beyond the most famous songs: mix well known ones with lesser known ones from the same scene.
- Only name real, released songs you are sure exist, and use each artist at most twice.
${others.length ? `\nThe listener also enjoyed these in the same session, for context only:\n${list(others.map(describe))}\n` : ""}${
    avoid.length ? `\nDo not recommend any of these, which they know already:\n${list(avoid)}\n` : ""
  }
Give the description in "vibe" and the songs in "songs", each as "Artist - Title".`;
}

/** Songs that go with the first of the given ones, as "Artist - Title". */
export async function recommend(env, songs, { avoid = [], count }) {
  try {
    const reply = await askGemini(
      env,
      recommendPrompt(songs, avoid, count),
      {
        thinkingConfig: { thinkingLevel: "low" }, // more takes twice as long for similar picks
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: { vibe: { type: "STRING" }, songs: { type: "ARRAY", items: { type: "STRING" } } },
          required: ["vibe", "songs"],
          propertyOrdering: ["vibe", "songs"],
        },
      },
      MUSIC_MODELS
    );
    const picks = JSON.parse(reply).songs.filter((s) => typeof s === "string" && s.trim());
    return [...new Set(picks)].slice(0, count);
  } catch (error) {
    console.error("Recommendations failed:", error.message);
    throw new HttpError(502, "The AI didn't answer. Try again in a moment.");
  }
}

/** Split text at spaces into pieces the speech service accepts. */
export function splitSpeech(text, max = MAX_SPEECH) {
  const pieces = [""];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const longer = `${pieces.at(-1)} ${word.slice(0, max)}`.trim();
    if (longer.length <= max) pieces[pieces.length - 1] = longer;
    else pieces.push(word.slice(0, max));
  }
  return pieces.filter(Boolean);
}

/** Write a short radio-style link into the next song and speak it, as MP3. */
export async function djClip(env, previous, next) {
  let script = `Up next, ${next.title || "a great track"}.`;
  try {
    script =
      (await askGemini(
        env,
        `Act as a smooth, charismatic late-night radio DJ.
${previous ? `We just listened to: ${describe(previous)}.\n` : ""}Coming up next: ${describe(next)}.
Write exactly 2 short sentences connecting the two, ending by introducing the next song.
Leave out video-title clutter such as 'Official Video'.
Return only the spoken words, with no stage directions.`
      )) || script;
  } catch (error) {
    console.error("DJ script failed, using the plain one:", error.message);
  }

  const clips = await Promise.all(
    splitSpeech(script.slice(0, 700)).map(async (q) => {
      const params = new URLSearchParams({ client: "tw-ob", ie: "UTF-8", tl: "en", q });
      const response = await fetch(`https://translate.google.com/translate_tts?${params}`, {
        headers: { "user-agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new HttpError(502, "The DJ lost their voice. Try again in a moment.");
      return response.arrayBuffer();
    })
  );
  return new Response(new Blob(clips), { headers: { "content-type": "audio/mpeg" } });
}
