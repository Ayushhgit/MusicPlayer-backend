"""
YouTube search service.
Wraps yt-dlp search and YouTube's autocomplete with caching.
"""

import json
from typing import Any

import httpx

from app.services.redis_service import get_cache, set_cache
from app.services.ytdlp_client import run_ytdlp, search_youtube
from app.utils.config import MAX_SEARCH_RESULTS
from app.utils.logger import get_logger

logger = get_logger(__name__)

_SUGGEST_URL = "https://suggestqueries.google.com/complete/search"


def _normalize(query: str) -> str:
    return " ".join(query.lower().split())


async def search_videos(query: str) -> list[dict[str, Any]]:
    """Search YouTube for songs. Results are cached for an hour."""
    cache_key = f"search:v2:{_normalize(query)}"
    cached = await get_cache(cache_key)
    if cached:
        return json.loads(cached)

    results = await run_ytdlp(search_youtube, query, MAX_SEARCH_RESULTS)
    logger.info("Found %d results for: %s", len(results), query)
    if results:
        await set_cache(cache_key, json.dumps(results), expire=3600)
    return results


async def get_suggestions(query: str) -> list[str]:
    """Autocomplete suggestions for a partial query."""
    cache_key = f"suggest:v2:{_normalize(query)}"
    cached = await get_cache(cache_key)
    if cached:
        return json.loads(cached)

    async with httpx.AsyncClient(timeout=5) as client:
        response = await client.get(
            _SUGGEST_URL,
            params={"client": "firefox", "ds": "yt", "ie": "utf-8", "oe": "utf-8", "q": query},
        )
        response.raise_for_status()
    # Response shape: ["query", ["suggestion", ...], ...]
    suggestions = [s for s in response.json()[1] if isinstance(s, str)][:8]
    await set_cache(cache_key, json.dumps(suggestions), expire=6 * 3600)
    return suggestions
