"""
Stream & Cache Management API routes.
Provides streaming and stream URL caching. No audio is stored on the server.
"""

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.params import VideoId
from app.database.db import get_session
from app.database.models import CollectionItem, Playlist
from app.services.stream_service import (
    StreamUnavailable,
    close_audio,
    forget_stream,
    get_stream_info,
    is_warm,
    open_audio,
    warm_streams,
)
from app.utils.logger import get_logger
from app.utils.tasks import spawn

logger = get_logger(__name__)

router = APIRouter(tags=["Stream & Cache"])

# Most library songs to warm per request; more gets the server rate limited
PRECACHE_LIMIT = 20


# ── Streaming ─────────────────────────────────────────────────────────────────

@router.get("/stream/{video_id}")
async def stream(video_id: VideoId):
    """Get a playable URL for a song."""
    try:
        return await get_stream_info(video_id)
    except StreamUnavailable as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@router.get("/stream/proxy/{video_id}")
async def proxy_stream(video_id: VideoId, request: Request):
    """
    Stream a song's audio through this server, with seeking support.
    Used for downloads, and for playback when the direct URL is refused.
    """
    client_range = request.headers.get("range")
    try:
        upstream = await open_audio(video_id, client_range)
    except StreamUnavailable as exc:
        raise HTTPException(status_code=404, detail=str(exc))

    async def body():
        try:
            async for chunk in upstream.aiter_raw():
                yield chunk
        finally:
            await close_audio(upstream)

    headers = {"Accept-Ranges": "bytes"}
    if "content-length" in upstream.headers:
        headers["Content-Length"] = upstream.headers["content-length"]

    status_code = upstream.status_code
    if client_range is None:
        # We asked for the range, not the client, so present it as a full file.
        status_code = 200
    elif "content-range" in upstream.headers:
        headers["Content-Range"] = upstream.headers["content-range"]

    return StreamingResponse(
        body(),
        status_code=status_code,
        media_type=upstream.headers.get("content-type", "audio/mp4"),
        headers=headers,
    )


# ── Cache Management ──────────────────────────────────────────────────────────

@router.delete("/cache/{video_id}")
async def clear_cache(video_id: VideoId):
    """Forget the cached stream URL for a song."""
    await forget_stream(video_id)
    return {"status": "cleared"}


@router.post("/cache/precache-library")
async def precache_library(db: AsyncSession = Depends(get_session)):
    """
    Resolve stream URLs for the most recently added library songs, so they
    start instantly. Does not download any audio.
    """
    video_ids: dict[str, None] = {}  # a dict keeps order and drops duplicates
    for model in (Playlist, CollectionItem):
        rows = await db.scalars(select(model.video_id).order_by(model.added_at.desc()))
        video_ids.update(dict.fromkeys(rows))

    cold = []
    already_cached = 0
    for video_id in list(video_ids)[:PRECACHE_LIMIT]:
        if await is_warm(video_id):
            already_cached += 1
        else:
            cold.append(video_id)

    spawn(warm_streams(cold))
    return {
        "total_library_songs": len(video_ids),
        "already_cached": already_cached,
        "warming_started": len(cold),
        "message": f"Warming {len(cold)} stream URLs in background.",
    }
