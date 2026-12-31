import { askGemini } from "./ai.js";
import { getJson } from "./http.js";

// Everything from Greek up to the symbols, and from the CJK blocks up to Hangul.
const OTHER_SCRIPT = /[\u0370-\u1DFF\u2E80-\uD7FF]/;
const DEVANAGARI = /[\u0900-\u097F]/;

const withoutAccents = (text) => text.normalize("NFD").replace(/\p{M}/gu, "");

async function withGoogle(lines) {
  const body = new URLSearchParams({ q: lines.join("\n") });
  const language = lines.some((line) => DEVANAGARI.test(line)) ? "hi" : "auto";
  const data = await getJson(
    `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${language}&tl=en&dt=rm`,
    { method: "POST", body, headers: { "user-agent": "Mozilla/5.0" } }
  );
  const text = (data?.[0] ?? []).map((part) => part?.[3] ?? "").join("");
  return withoutAccents(text).split("\n").map((line) => line.trim());
}

async function withGemini(env, lines) {
  const reply = await askGemini(
    env,
    `Write each of these lines in English letters, the way people type them in chat (Hindi becomes Hinglish).
Do not translate. Keep English words in their usual spelling. Return one string per line, in the same order.
${JSON.stringify(lines)}`,
    { responseMimeType: "application/json", responseSchema: { type: "ARRAY", items: { type: "STRING" } } }
  );
  return JSON.parse(reply);
}

/** Write lines from other scripts in English letters, leaving the rest as they are. */
export async function romanize(env, lines) {
  const foreign = [...new Set(lines.filter((line) => OTHER_SCRIPT.test(line)))];
  if (!foreign.length) return lines;
  for (const convert of [withGoogle, (batch) => withGemini(env, batch)]) {
    try {
      const converted = await convert(foreign);
      // A different number of lines would put words at the wrong moment.
      if (converted.length !== foreign.length || converted.some((line) => !line)) throw new Error("lines don't match");
      const table = new Map(foreign.map((line, index) => [line, converted[index]]));
      return lines.map((line) => table.get(line) ?? line);
    } catch (error) {
      console.error("Romanizing failed:", error.message);
    }
  }
  return lines;
}

/** The same for lyrics as findLyrics returns them. */
export async function romanizeLyrics(env, lyrics) {
  const plain = lyrics.plain.split("\n");
  const texts = [...lyrics.lines.map((line) => line.text), ...plain];
  const converted = await romanize(env, texts);
  // Unchanged although there was something to convert, so worth another try later.
  const failed = converted === texts && texts.some((text) => OTHER_SCRIPT.test(text));
  return {
    ...lyrics,
    ...(failed && { partial: true }),
    lines: lyrics.lines.map((line, index) => ({ ...line, text: converted[index] })),
    plain: converted.slice(lyrics.lines.length).join("\n"),
  };
}
