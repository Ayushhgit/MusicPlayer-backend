"""
Spotify Playlist Import Service.
Extracts tracks from Spotify via:
  1. Official Spotify API (requires Premium on dev account)
  2. Embed page scraping (no auth needed, works for public playlists)
Then searches YouTube for each track.
"""

import asyncio
import json
import re
from typing import Any

import httpx

from app.services.ytdlp_client import run_ytdlp, search_youtube
from app.utils.logger import get_logger

logger = get_logger(__name__)

# YouTube searches to run at once during an import
_MATCH_CONCURRENCY = 5

# Largest playlist to import. Matching runs at a few songs per second.
_MAX_TRACKS = 300

_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/120.0.0.0 Safari/537.36"
    )
}


def parse_spotify_url(url: str) -> tuple[str, str]:
    """Return ("playlist" or "album", ID) for a Spotify link."""
    match = re.match(
        r"https?://(?:open\.)?spotify\.com/(?:intl-[a-z-]+/)?(?:embed/)?(playlist|album)/([a-zA-Z0-9]+)",
        url.strip(),
        re.I,
    )
    if not match:
        raise ValueError("That isn't a Spotify playlist or album link")
    return match.group(1).lower(), match.group(2)


# ── Method 1: Official Spotify API (needs Premium) ─────────────────────────

async def _get_spotify_token(client_id: str, client_secret: str) -> str:
    """Fetch an ephemeral access token using Spotify Client Credentials Flow."""
    auth_url = "https://accounts.spotify.com/api/token"
    auth_data = {
        "grant_type": "client_credentials",
        "client_id": client_id,
        "client_secret": client_secret,
    }

    async with httpx.AsyncClient() as client:
        res = await client.post(
            auth_url,
            data=auth_data,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=10.0,
        )
        if res.status_code != 200:
            raise ValueError(f"Spotify auth failed ({res.status_code}): {res.text}")

        token = res.json().get("access_token")
        if not token:
            raise ValueError("Spotify API did not return an access token.")
        return token


def _api_track(track: dict[str, Any]) -> dict[str, str]:
    artist = ", ".join(a.get("name", "") for a in track.get("artists", []))
    title = track.get("name", "")
    return {"title": title, "artist": artist, "query": f"{artist} - {title}" if artist else title}


async def _extract_via_api(kind: str, spotify_id: str, token: str) -> dict[str, Any]:
    """Extract tracks from the Spotify Web API (requires Premium)."""
    tracks: list[dict[str, str]] = []

    async with httpx.AsyncClient(headers={"Authorization": f"Bearer {token}"}, timeout=10.0) as client:
        res = await client.get(f"https://api.spotify.com/v1/{kind}s/{spotify_id}")
        if res.status_code != 200:
            raise ValueError(f"Spotify API Error: {res.status_code} - {res.text}")
        data = res.json()
        page = data.get("tracks") or {}

        # Results come 50 to 100 at a time; follow the links to the rest.
        while True:
            for item in page.get("items", []):
                track = item.get("track") if kind == "playlist" else item
                if track and track.get("name"):
                    tracks.append(_api_track(track))
            if not page.get("next") or len(tracks) >= _MAX_TRACKS:
                break
            res = await client.get(page["next"])
            if res.status_code != 200:
                logger.warning("Spotify paging stopped early: %s", res.status_code)
                break
            page = res.json()

    return {"playlist_name": data.get("name") or "Spotify Import", "tracks": tracks}


# ── Method 2: Embed page scraping (no auth needed) ─────────────────────────

async def _extract_via_embed(kind: str, spotify_id: str) -> dict[str, Any]:
    """
    Scrape the public Spotify embed page to extract track data.
    Works for any public playlist or album without API keys or Premium,
    but Spotify only lists the first 100 tracks there.
    """
    embed_url = f"https://open.spotify.com/embed/{kind}/{spotify_id}"

    async with httpx.AsyncClient(follow_redirects=True) as client:
        res = await client.get(embed_url, headers=_HEADERS, timeout=15.0)
        if res.status_code != 200:
            raise ValueError(f"Embed page returned {res.status_code}")

    html = res.text

    # Try __NEXT_DATA__ JSON blob first
    next_match = re.search(
        r'<script[^>]*id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.DOTALL
    )
    if next_match:
        try:
            blob = json.loads(next_match.group(1))
            return _parse_next_data(blob)
        except Exception as e:
            logger.warning("Failed to parse __NEXT_DATA__: %s", e)

    # Fallback: extract track names from raw HTML patterns
    tracks = _parse_embed_html(html)
    if tracks:
        return {"playlist_name": "Spotify Import", "tracks": tracks}

    raise ValueError("Could not extract track data from embed page.")


def _parse_next_data(blob: dict) -> dict[str, Any]:
    """Parse the __NEXT_DATA__ JSON blob from the embed page."""
    # Navigate through the Next.js data structure
    props = blob.get("props", {}).get("pageProps", {})

    # The structure may vary; try common paths
    state = props.get("state", {})
    data = state.get("data", {}) if state else props

    # Try to find entity directly
    entity = data.get("entity", {})
    if not entity:
        # Try alternate path
        for key in data:
            if isinstance(data[key], dict) and "name" in data[key]:
                entity = data[key]
                break

    playlist_name = entity.get("name", "Spotify Import")

    # Extract tracks from the entity
    raw_tracks = []
    track_list = entity.get("trackList", [])
    if track_list:
        raw_tracks = track_list
    else:
        # Try items path
        items = entity.get("tracks", {}).get("items", []) if isinstance(entity.get("tracks"), dict) else []
        raw_tracks = items

    tracks = []
    for t in raw_tracks:
        # Handle different data shapes
        if isinstance(t, dict):
            title = t.get("title", t.get("name", ""))
            subtitle = t.get("subtitle", "")
            artist = subtitle if subtitle else t.get("artist", "")

            tracks.append({
                "title": title,
                "artist": artist,
                "query": f"{artist} - {title}" if artist else title,
            })

    if not tracks:
        raise ValueError("No tracks found in __NEXT_DATA__")

    return {"playlist_name": playlist_name, "tracks": tracks}


def _parse_embed_html(html: str) -> list[dict[str, Any]]:
    """Fallback: extract track names from embed HTML using regex."""
    # Look for track title patterns in the HTML
    track_matches = re.findall(
        r'"name"\s*:\s*"([^"]+)"[^}]*?"artists"[^}]*?"name"\s*:\s*"([^"]+)"',
        html,
    )
    tracks = []
    seen = set()
    for title, artist in track_matches:
        key = f"{artist}-{title}"
        if key in seen:
            continue
        seen.add(key)
        tracks.append({
            "title": title,
            "artist": artist,
            "query": f"{artist} - {title}",
        })
    return tracks


# ── YouTube matching ────────────────────────────────────────────────────────

async def _match_tracks(tracks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Find each track on YouTube, keeping the original order."""
    slots = asyncio.Semaphore(_MATCH_CONCURRENCY)

    async def match(track: dict[str, Any]) -> dict[str, Any] | None:
        async with slots:
            try:
                results = await run_ytdlp(search_youtube, track["query"], 3)
            except Exception as exc:
                logger.warning("Failed to match '%s': %s", track["query"], exc)
                return None
        return results[0] if results else None

    matches = await asyncio.gather(*(match(track) for track in tracks))
    # Two tracks can match the same video; a playlist only holds it once.
    return list({song["video_id"]: song for song in matches if song}.values())


# ── Main entry point ────────────────────────────────────────────────────────

async def import_spotify_playlist(
    url: str, client_id: str = "", client_secret: str = ""
) -> dict[str, Any]:
    """
    Import a Spotify playlist or album:
    1. Try the Spotify API (needs Premium dev account)
    2. Fallback: scrape the Spotify embed page (no auth)
    3. Search YouTube for each extracted track
    """
    kind, spotify_id = parse_spotify_url(url)
    data: dict[str, Any] | None = None

    if client_id and client_secret:
        try:
            token = await _get_spotify_token(client_id, client_secret)
            data = await _extract_via_api(kind, spotify_id, token)
        except Exception as exc:
            logger.warning("Spotify API failed: %s", exc)

    if not data or not data["tracks"]:
        try:
            data = await _extract_via_embed(kind, spotify_id)
        except Exception as exc:
            logger.warning("Embed scraping failed: %s", exc)

    if not data or not data["tracks"]:
        raise ValueError(
            "Could not read tracks from Spotify. "
            "The playlist might be private, or Spotify is temporarily unavailable."
        )

    tracks = data["tracks"][:_MAX_TRACKS]
    songs = await _match_tracks(tracks)
    if not songs:
        raise ValueError("None of those tracks could be found on YouTube.")
    logger.info("Matched %d/%d tracks from '%s'", len(songs), len(tracks), data["playlist_name"])

    return {
        "playlist_name": data["playlist_name"],
        "total_tracks": len(data["tracks"]),
        "matched_tracks": len(songs),
        "songs": songs,
    }
