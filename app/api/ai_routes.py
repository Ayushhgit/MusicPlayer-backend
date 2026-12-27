"""
AI Routes.
Endpoints for Autoplay recommendations and DJ transitions.
"""

import asyncio

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.services.ai_service import (
    generate_autoplay_recommendations,
    generate_dj_transition_audio,
    is_ai_enabled,
)
from app.services.youtube_service import search_videos
from app.utils.logger import get_logger

logger = get_logger(__name__)

router = APIRouter(prefix="/ai", tags=["AI Features"])


class AutoplayRequest(BaseModel):
    # Dicts with 'title' and 'channel', and ideally 'video_id'
    recent_songs: list[dict] = Field(min_length=1, max_length=50)
    count: int = Field(default=5, ge=1, le=20)


class DJTransitionRequest(BaseModel):
    # Dicts with 'title' and 'channel'
    previous_song: dict | None = None
    next_song: dict


@router.get("/status")
async def get_ai_status():
    """Check if the Gemini DJ/Autoplay AI is enabled on the backend."""
    return {"enabled": is_ai_enabled()}


@router.post("/autoplay")
async def autoplay(request: AutoplayRequest):
    """Recommend songs to keep the queue going, resolved to real tracks."""
    if not is_ai_enabled():
        raise HTTPException(status_code=503, detail="AI is not configured (missing Gemini API Key).")

    queries = await generate_autoplay_recommendations(request.recent_songs, request.count)
    found = await asyncio.gather(*(search_videos(q) for q in queries), return_exceptions=True)

    seen = {song.get("video_id") for song in request.recent_songs}
    tracks = []
    for query, results in zip(queries, found):
        if isinstance(results, BaseException):
            logger.warning("Failed to resolve autoplay query '%s': %s", query, results)
            continue
        if results and results[0]["video_id"] not in seen:
            seen.add(results[0]["video_id"])
            tracks.append(results[0])
    return {"recommended_tracks": tracks}


@router.post("/dj-transition")
async def dj_transition(request: DJTransitionRequest):
    """Generate an MP3 of an AI DJ linking two songs."""
    if not is_ai_enabled():
        raise HTTPException(status_code=503, detail="AI is not configured (missing Gemini API Key).")

    try:
        audio = await generate_dj_transition_audio(request.previous_song, request.next_song)
    except Exception as exc:
        logger.error("DJ transition error: %s", exc)
        raise HTTPException(status_code=502, detail="Failed to generate DJ transition audio.")
    return StreamingResponse(audio, media_type="audio/mpeg")
