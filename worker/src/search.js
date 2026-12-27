import { HttpError } from "./http.js";

/**
 * Search through YouTube's official API. The app uses it when YouTube turns down its own
 * search, because Google allows only about 100 of these a day.
 */
const API = "https://www.googleapis.com/youtube/v3";

async function call(env, path, params) {
  const response = await fetch(`${API}/${path}?${new URLSearchParams(params)}`, {
    headers: { "x-goog-api-key": env.YOUTUBE_API_KEY },
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json().catch(() => ({}));
  if (response.ok) return data;

  const reason = data.error?.errors?.[0]?.reason ?? data.error?.status;
  console.error(`YouTube API ${path}: ${response.status} ${reason}`);
  if (response.status === 429 || /quota|rateLimit|RESOURCE_EXHAUSTED/i.test(reason ?? "")) {
    throw new HttpError(429, "YouTube is refusing searches, and today's backup searches are used up. Try again later.");
  }
  throw new HttpError(502, "YouTube is refusing searches, and the backup search didn't answer.");
}

/** "PT1H2M3S" as "1:02:03". Empty for live streams, which have no length. */
export function formatDuration(iso = "") {
  const [, days = 0, hours = 0, minutes = 0, seconds = 0] =
    iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/) ?? [];
  const h = Number(days) * 24 + Number(hours);
  if (!h && !Number(minutes) && !Number(seconds)) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(minutes)}:${pad(seconds)}` : `${Number(minutes)}:${pad(seconds)}`;
}

export async function searchSongs(env, query) {
  const found = await call(env, "search", { part: "id", type: "video", maxResults: "20", q: query });
  const ids = (found.items ?? []).map((item) => item.id?.videoId).filter(Boolean);
  if (!ids.length) return [];

  // Search results leave out the length. Looking it up barely counts towards the limit.
  const details = await call(env, "videos", { part: "snippet,contentDetails", id: ids.join(",") });
  const byId = new Map((details.items ?? []).map((item) => [item.id, item]));
  return ids.flatMap((id) => {
    const item = byId.get(id);
    const duration = formatDuration(item?.contentDetails?.duration);
    if (!duration) return [];
    return {
      video_id: id,
      title: item.snippet?.title || "Unknown",
      channel: item.snippet?.channelTitle || "Unknown",
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      duration,
    };
  });
}
