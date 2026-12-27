"""Lyrics API routes."""

from fastapi import APIRouter, Query

from app.services.lyrics_service import EMPTY, find_lyrics
from app.services.ytdlp_client import parse_duration
from app.utils.logger import get_logger

logger = get_logger(__name__)

router = APIRouter(tags=["Lyrics"])


@router.get("/lyrics")
async def get_lyrics(
    title: str = Query(..., max_length=500, description="Song title"),
    artist: str = Query("", max_length=200, description="Artist or channel name"),
    duration: str = Query("", max_length=10, description="Song length as m:ss"),
):
    """
    Fetch lyrics for a song.
    Returns time-synced lines if available, otherwise plain lyrics.
    """
    try:
        return await find_lyrics(title, artist, parse_duration(duration))
    except Exception as exc:
        logger.error("Lyrics fetch error: %s", exc)
        return EMPTY
