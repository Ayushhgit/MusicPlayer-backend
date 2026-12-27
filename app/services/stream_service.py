"""
Stream service.
Finds something playable for a video: a recently resolved URL, or a fresh one from
yt-dlp. Audio itself is never stored on the server.
"""

import asyncio
import json
import time
from typing import Any
from urllib.parse import parse_qs, urlparse

import httpx

from app.services.redis_service import delete_cache, get_cache, set_cache
from app.services.ytdlp_client import extract_audio, run_ytdlp
from app.utils.config import YTDLP_PROXY
from app.utils.logger import get_logger

logger = get_logger(__name__)

_DEFAULT_TTL = 3000
_MAX_TTL = 5 * 3600

# Extractions in progress. Concurrent requests for one song share the result.
_in_flight: dict[str, asyncio.Task] = {}

# Limits how much background warming competes with songs being played now
_warm_slots = asyncio.Semaphore(2)


class StreamUnavailable(Exception):
    """Raised when no audio could be found for a video."""


def _cache_key(video_id: str) -> str:
    return f"audio:{video_id}"


def url_ttl(url: str) -> int:
    """How long to cache a stream URL, based on the expiry YouTube puts in it."""
    try:
        expires_at = int(parse_qs(urlparse(url).query)["expire"][0])
    except (KeyError, ValueError):
        return _DEFAULT_TTL
    # Leave ten minutes of slack so a URL doesn't die partway through a song.
    return max(60, min(int(expires_at - time.time()) - 600, _MAX_TTL))


async def _extract_and_cache(video_id: str) -> dict[str, Any]:
    try:
        audio = await run_ytdlp(extract_audio, video_id)
    except Exception as exc:
        logger.error("Failed to extract audio for %s: %s", video_id, exc)
        if "not a bot" in str(exc):
            raise StreamUnavailable("YouTube is blocking this server") from exc
        raise StreamUnavailable(f"Could not extract audio for video {video_id}") from exc
    await set_cache(_cache_key(video_id), json.dumps(audio), expire=url_ttl(audio["url"]))
    logger.info("Stream URL extracted and cached for %s", video_id)
    return audio


async def _resolve(video_id: str) -> tuple[str, dict[str, Any]]:
    """Return (source, audio info) for a video."""
    cached = await get_cache(_cache_key(video_id))
    if cached:
        return "redis", json.loads(cached)

    task = _in_flight.get(video_id)
    if task is None:
        task = asyncio.create_task(_extract_and_cache(video_id))
        _in_flight[video_id] = task
        task.add_done_callback(lambda _: _in_flight.pop(video_id, None))
    # Shielded so one client hanging up doesn't cancel it for the others.
    return "youtube", await asyncio.shield(task)


async def get_stream_info(video_id: str) -> dict[str, Any]:
    """
    Get a playable URL for a video.

    Returns `source` ("redis" or "youtube"), `url` and `title`.
    """
    source, audio = await _resolve(video_id)
    return {"source": source, "url": audio["url"], "title": audio["title"]}


async def open_audio(video_id: str, range_header: str | None) -> httpx.Response:
    """
    Open the upstream audio for proxying. The caller must close the response
    with `close_audio`.
    """
    # A Range is always sent: without one YouTube throttles to about 32 KB/s.
    headers = {"Range": range_header or "bytes=0-", "Accept-Encoding": "identity"}

    for attempt in range(2):
        _, audio = await _resolve(video_id)
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(20, read=60),
            follow_redirects=True,
            proxy=YTDLP_PROXY or None,
        )
        try:
            response = await client.send(
                client.build_request("GET", audio["url"], headers=headers), stream=True
            )
        except BaseException as exc:
            await client.aclose()
            if isinstance(exc, httpx.HTTPError):
                raise StreamUnavailable("Could not reach the audio source") from exc
            raise
        response.extensions["owner"] = client
        if response.status_code < 400 or response.status_code == 416:
            return response

        logger.warning("Upstream returned %d for %s", response.status_code, video_id)
        await close_audio(response)
        # The URL has gone stale. Forget it and try once with a new one.
        await delete_cache(_cache_key(video_id))

    raise StreamUnavailable("The audio source refused the request")


async def close_audio(response: httpx.Response) -> None:
    """Close a response from `open_audio` along with its client."""
    await response.aclose()
    await response.extensions["owner"].aclose()


async def forget_stream(video_id: str) -> None:
    """Drop the cached URL for a video."""
    await delete_cache(_cache_key(video_id))


async def is_warm(video_id: str) -> bool:
    return await get_cache(_cache_key(video_id)) is not None


async def warm_streams(video_ids: list[str]) -> None:
    """Resolve stream URLs ahead of time, a couple at a time."""

    async def warm(video_id: str) -> None:
        async with _warm_slots:
            try:
                await _resolve(video_id)
            except StreamUnavailable:
                pass  # already logged

    await asyncio.gather(*(warm(video_id) for video_id in video_ids))
