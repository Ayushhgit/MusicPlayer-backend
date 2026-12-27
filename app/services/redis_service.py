"""
Cache service backed by Redis, with an in-process fallback.

If Redis is missing or fails, values are kept in memory instead so search and
stream lookups stay fast on a single instance.
"""

import time

import redis.asyncio as redis

from app.utils.config import REDIS_URL
from app.utils.logger import get_logger

logger = get_logger(__name__)

redis_client: redis.Redis | None = None

_MEMORY_LIMIT = 500
_memory: dict[str, tuple[float, str]] = {}


async def init_redis() -> None:
    """Initialize a global async Redis client."""
    global redis_client
    logger.info("Initializing connection to Redis...")
    client = None
    try:
        client = redis.from_url(REDIS_URL, decode_responses=True, socket_connect_timeout=5)
        await client.ping()
        redis_client = client
        logger.info("Successfully connected to Redis.")
    except Exception as exc:
        logger.error("Failed to connect to Redis, using in-memory cache: %s", exc)
        redis_client = None
        if client is not None:
            await client.aclose()


async def close_redis() -> None:
    """Close the global Redis client connection."""
    global redis_client
    if redis_client:
        logger.info("Closing Redis connection...")
        await redis_client.aclose()
        redis_client = None


def _memory_get(key: str) -> str | None:
    entry = _memory.get(key)
    if entry is None:
        return None
    if entry[0] < time.monotonic():
        _memory.pop(key, None)
        return None
    return entry[1]


def _memory_set(key: str, value: str, expire: int) -> None:
    if len(_memory) >= _MEMORY_LIMIT and key not in _memory:
        # Drop whichever entry expires soonest.
        _memory.pop(min(_memory, key=lambda k: _memory[k][0]), None)
    _memory[key] = (time.monotonic() + expire, value)


async def get_cache(key: str) -> str | None:
    """Retrieve a cached string value."""
    if redis_client:
        try:
            return await redis_client.get(key)
        except Exception as exc:
            logger.error("Redis GET error for key %s: %s", key, exc)
    return _memory_get(key)


async def set_cache(key: str, value: str, expire: int = 3600) -> None:
    """Cache a string value for `expire` seconds."""
    if redis_client:
        try:
            await redis_client.set(key, value, ex=expire)
            return
        except Exception as exc:
            logger.error("Redis SET error for key %s: %s", key, exc)
    _memory_set(key, value, expire)


async def delete_cache(key: str) -> None:
    """Remove a cached value."""
    _memory.pop(key, None)
    if redis_client:
        try:
            await redis_client.delete(key)
        except Exception as exc:
            logger.error("Redis DELETE error for key %s: %s", key, exc)
