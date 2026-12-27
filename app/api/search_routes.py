"""
Search API routes.
Provides /search, /search/suggestions, and /trending endpoints.
"""

from datetime import date

from fastapi import APIRouter, HTTPException, Query

from app.services.stream_service import warm_streams
from app.services.youtube_service import get_suggestions, search_videos
from app.utils.logger import get_logger
from app.utils.tasks import spawn

logger = get_logger(__name__)

router = APIRouter(tags=["Search"])


@router.get("/search")
async def search(q: str = Query(..., min_length=1, max_length=200, description="Search query")):
    """
    Search YouTube for songs.
    Resolves the top 2 results in the background so they start faster.
    """
    try:
        results = await search_videos(q)
    except Exception as exc:
        logger.error("Search endpoint error: %s", exc)
        raise HTTPException(status_code=502, detail="Search failed. Please try again.")

    spawn(warm_streams([song["video_id"] for song in results[:2]]))
    return {"results": results}


@router.get("/search/suggestions")
async def search_suggestions(q: str = Query(..., min_length=1, max_length=200)):
    """Return autocomplete suggestions for a partial query."""
    try:
        return {"suggestions": await get_suggestions(q)}
    except Exception as exc:
        logger.warning("Suggestions error: %s", exc)
        return {"suggestions": []}


@router.get("/trending")
async def get_trending():
    """Get popular music for the current year."""
    try:
        return {"results": await search_videos(f"trending songs {date.today().year} official video")}
    except Exception as exc:
        logger.error("Trending endpoint error: %s", exc)
        raise HTTPException(status_code=502, detail="Could not fetch trending")
