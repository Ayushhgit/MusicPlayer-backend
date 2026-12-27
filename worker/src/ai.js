import { getJson, HttpError } from "./http.js";

const MODEL = "gemini-2.5-flash";
const MAX_SPEECH = 180; // characters Google's speech service takes at once

async function askGemini(env, prompt, config = {}) {
  const data = await getJson(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST",
    timeout: 30000,
    headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      // These are simple requests, and thinking first makes them several times slower.
      generationConfig: { thinkingConfig: { thinkingBudget: 0 }, ...config },
    }),
  });
  return (data.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("").trim();
}

const describe = (song) =>
  `${String(song?.title || "Unknown").slice(0, 200)} by ${String(song?.channel || "Unknown").slice(0, 100)}`;

/** Songs that follow on from the given ones, as "Artist - Title". */
export async function recommend(env, songs, count) {
  const prompt = `You are an expert music curator. The user recently listened to these songs:
${songs.map((song) => `- ${describe(song)}`).join("\n")}

Recommend ${count} other songs that would follow well in a queue, matching their vibe, genre, language and tempo.
Do not recommend songs from the list above, and use each artist at most twice.
Format each one as "Artist - Title".`;
  try {
    const reply = await askGemini(env, prompt, {
      responseMimeType: "application/json",
      responseSchema: { type: "ARRAY", items: { type: "STRING" } },
    });
    return JSON.parse(reply).filter((s) => typeof s === "string" && s.trim()).slice(0, count);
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
