"""
Lyrics service.
Finds lyrics on LRCLIB (free, no API key) from messy YouTube video titles.
"""

import json
import re
from typing import Any

import httpx

from app.services.redis_service import get_cache, set_cache
from app.utils.logger import get_logger

logger = get_logger(__name__)

LRCLIB_SEARCH = "https://lrclib.net/api/search"
EMPTY: dict[str, Any] = {"synced": False, "lines": [], "plain": ""}

_NOISE_WORDS = (
    r"official|video|audio|lyrics?|visuali[sz]er|remaster(?:ed)?|hd|hq|4k|8k|uhd|m/?v|mv|"
    r"full song|explicit|clean|color coded|with lyrics|sub(?:titles|bed)?|prod\.?|out now"
)
_BRACKETED_NOISE = re.compile(rf"[\(\[\{{【][^\)\]\}}】]*\b(?:{_NOISE_WORDS})\b[^\)\]\}}】]*[\)\]\}}】]", re.I)
_FEATURING = re.compile(r"\s*[\(\[]?\b(?:feat|ft|featuring)\b\.?\s[^\)\]\-–|]*[\)\]]?", re.I)
_TRAILING_NOISE = re.compile(
    r"\s+(?:official\s+)?(?:(?:music|lyrics?|hd|4k)\s+)*(?:video|audio|visuali[sz]er|lyrics)\s*$", re.I
)
_TIMESTAMP = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")


def clean_title(title: str) -> str:
    """Strip "(Official Video)", "[4K]", "ft. X" and similar from a video title."""
    text = _BRACKETED_NOISE.sub("", title)
    text = text.split("|")[0]
    text = _FEATURING.sub("", text)
    text = _TRAILING_NOISE.sub("", text)
    text = re.sub(r"[\"“”]", "", text)
    text = re.sub(r"\s+", " ", text).strip(" -–—")
    return text or title.strip()


def clean_artist(channel: str) -> str:
    """Turn a channel name such as "AdeleVEVO" or "Adele - Topic" into an artist."""
    text = re.sub(r"\s*-\s*Topic$", "", channel, flags=re.I)
    text = re.sub(r"\s*VEVO$", "", text, flags=re.I)
    text = re.sub(r"\s+Official$", "", text, flags=re.I)
    text = text.strip()
    return "" if text.lower() == "unknown" else text


def split_title(title: str, channel: str = "") -> tuple[str, str]:
    """Work out (artist, track) from a video title and its channel."""
    cleaned = clean_title(title)
    artist = clean_artist(channel)
    parts = re.split(r"\s+[-–—]\s+", cleaned, maxsplit=1)
    if len(parts) == 2:
        left, right = parts
        # Some uploads put it the other way round: "Song - Artist"
        if artist and right.lower() == artist.lower():
            return right, left
        return left, right
    return artist, cleaned


def parse_lrc(text: str) -> list[dict[str, Any]]:
    """Parse LRC into time-sorted {time, text} lines."""
    lines = []
    for raw in text.splitlines():
        stamps = list(_TIMESTAMP.finditer(raw))
        if not stamps:
            continue
        words = raw[stamps[-1].end():].strip()
        if not words:
            continue
        # A repeated line can carry several timestamps.
        for stamp in stamps:
            minutes, seconds, fraction = stamp.groups()
            time = int(minutes) * 60 + int(seconds) + int((fraction or "0").ljust(3, "0")) / 1000
            lines.append({"time": round(time, 2), "text": words})
    return sorted(lines, key=lambda line: line["time"])


def pick_best(results: list[dict[str, Any]], duration: int) -> dict[str, Any] | None:
    """Prefer synced lyrics, then the version closest to the song's length."""
    usable = [r for r in results if r.get("syncedLyrics") or r.get("plainLyrics")]
    if not usable:
        return None

    def rank(item: dict[str, Any]) -> tuple:
        difference = abs((item.get("duration") or 0) - duration) if duration else 0
        synced = bool(item.get("syncedLyrics"))
        # Synced lyrics from a different cut would run out of step.
        return (not (synced and difference <= 10), not synced, difference)

    return min(usable, key=rank)


async def find_lyrics(title: str, channel: str = "", duration: int = 0) -> dict[str, Any]:
    """Find lyrics for a song. Returns empty lyrics when there are none."""
    artist, track = split_title(title, channel)
    cache_key = f"lyrics:v2:{artist.lower()}:{track.lower()}:{duration}"
    cached = await get_cache(cache_key)
    if cached:
        return json.loads(cached)

    # From most to least specific; stop at the first that finds anything.
    attempts = [{"q": track}]
    if artist:
        attempts = [
            {"track_name": track, "artist_name": artist},
            {"q": f"{artist} {track}"},
        ]

    best = None
    async with httpx.AsyncClient(timeout=10, headers={"User-Agent": "Auralux/2.1"}) as client:
        for params in attempts:
            response = await client.get(LRCLIB_SEARCH, params=params)
            response.raise_for_status()
            best = pick_best(response.json(), duration)
            if best:
                break

    result = dict(EMPTY)
    if best:
        lines = parse_lrc(best.get("syncedLyrics") or "")
        result = {"synced": bool(lines), "lines": lines, "plain": best.get("plainLyrics") or ""}
    await set_cache(cache_key, json.dumps(result), expire=24 * 3600 if best else 3600)
    return result
