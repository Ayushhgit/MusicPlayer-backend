"""
The single place that talks to yt-dlp: options, search, and audio extraction.
All functions here block, so call them through `run_ytdlp`.
"""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, TypeVar

import yt_dlp

from app.utils.config import YTDLP_COOKIES_FILE, YTDLP_PROXY
from app.utils.logger import get_logger

logger = get_logger(__name__)

T = TypeVar("T")

# m4a first: iOS cannot play the webm/opus streams YouTube rates as "best".
AUDIO_FORMAT = "bestaudio[ext=m4a]/bestaudio/best"

# Kept small on purpose. Bursts of parallel requests get the IP rate limited.
_executor = ThreadPoolExecutor(max_workers=6, thread_name_prefix="ytdlp")


async def run_ytdlp(func: Callable[..., T], *args: Any) -> T:
    """Run a blocking yt-dlp function without blocking the event loop."""
    return await asyncio.get_running_loop().run_in_executor(_executor, func, *args)


def ytdlp_options(**overrides: Any) -> dict[str, Any]:
    """Options shared by every yt-dlp call."""
    options: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 15,
        # YouTube needs a JavaScript runtime to unlock formats; use either.
        "js_runtimes": {"deno": {}, "node": {}},
    }
    if YTDLP_COOKIES_FILE:
        options["cookiefile"] = YTDLP_COOKIES_FILE
    if YTDLP_PROXY:
        options["proxy"] = YTDLP_PROXY
    options.update(overrides)
    return options


def format_duration(seconds: Any) -> str:
    """Format seconds as m:ss, or h:mm:ss for an hour and over."""
    if not isinstance(seconds, (int, float)) or seconds <= 0:
        return "0:00"
    minutes, secs = divmod(int(seconds), 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


def parse_duration(text: str | None) -> int:
    """Parse m:ss or h:mm:ss into seconds. Returns 0 when it can't be parsed."""
    total = 0
    try:
        for part in (text or "").split(":"):
            total = total * 60 + int(part)
    except ValueError:
        return 0
    return total


def format_views(count: Any) -> str:
    if not isinstance(count, (int, float)):
        return "N/A"
    if count >= 1_000_000_000:
        return f"{count / 1_000_000_000:.1f}B views"
    if count >= 1_000_000:
        return f"{count / 1_000_000:.1f}M views"
    if count >= 1_000:
        return f"{count / 1_000:.1f}K views"
    return f"{int(count)} views"


def _to_song(item: dict[str, Any]) -> dict[str, Any]:
    video_id = item["id"]
    return {
        "title": item.get("title") or "Unknown",
        "video_id": video_id,
        # Predictable, always a JPEG, and small enough for list rows.
        "thumbnail": f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        "channel": item.get("channel") or item.get("uploader") or "Unknown",
        "duration": format_duration(item.get("duration")),
        "views": format_views(item.get("view_count")),
    }


def search_youtube(query: str, limit: int) -> list[dict[str, Any]]:
    """Search YouTube and return songs. Skips channels, playlists and live streams."""
    options = ytdlp_options(skip_download=True, extract_flat=True)
    with yt_dlp.YoutubeDL(options) as ydl:
        info = ydl.extract_info(f"ytsearch{limit}:{query}", download=False)

    return [
        _to_song(item)
        for item in (info or {}).get("entries") or []
        if item and len(item.get("id") or "") == 11 and item.get("live_status") != "is_live"
    ]


def extract_audio(video_id: str) -> dict[str, Any]:
    """Resolve a video to a direct audio URL plus its metadata."""
    options = ytdlp_options(format=AUDIO_FORMAT, skip_download=True)
    with yt_dlp.YoutubeDL(options) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)

    if not info or not info.get("url"):
        raise ValueError("No audio stream available")
    return {
        "url": info["url"],
        "title": info.get("title") or "",
        "ext": info.get("ext") or "m4a",
        "duration": format_duration(info.get("duration")),
    }
