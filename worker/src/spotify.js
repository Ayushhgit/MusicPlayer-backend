import { HttpError } from "./http.js";

export function parseSpotifyUrl(url) {
  const match = url
    .trim()
    .match(/^https?:\/\/(?:open\.)?spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(playlist|album)\/([a-z0-9]+)/i);
  if (!match) throw new HttpError(400, "That isn't a Spotify playlist or album link");
  return { kind: match[1].toLowerCase(), id: match[2] };
}

/** Read the name and tracks out of Spotify's embed page. */
export function parseEmbed(html) {
  const blob = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s);
  const entity = blob && JSON.parse(blob[1]).props?.pageProps?.state?.data?.entity;
  const queries = (entity?.trackList ?? [])
    .filter((track) => track.title)
    .map(({ title, subtitle }) => (subtitle ? `${subtitle} - ${title}` : title).replace(/\u00a0/g, " "));
  return { name: entity?.name || "Spotify Import", queries };
}

/** List a public playlist or album as searches. Spotify shows its first 100 songs. */
export async function readSpotify(url) {
  const { kind, id } = parseSpotifyUrl(url);
  const response = await fetch(`https://open.spotify.com/embed/${kind}/${id}`, {
    headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36" },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new HttpError(502, "Spotify didn't answer. Try again in a moment.");
  const result = parseEmbed(await response.text());
  if (!result.queries.length) throw new HttpError(404, "Couldn't read that playlist. It might be private.");
  return result;
}
