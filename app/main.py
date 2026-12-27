"""
FastAPI main application entry point.
Sets up middleware, routers and database initialization.
"""

from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.ai_routes import router as ai_router
from app.api.custom_playlist_routes import router as custom_playlist_router
from app.api.history_routes import router as history_router
from app.api.lyrics_routes import router as lyrics_router
from app.api.playlist_routes import router as playlist_router
from app.api.search_routes import router as search_router
from app.api.stream_routes import router as stream_router
from app.database.db import engine, init_db
from app.services.redis_service import close_redis, init_redis
from app.utils.auth import ApiKeyMiddleware
from app.utils.config import APP_API_KEY
from app.utils.logger import get_logger

logger = get_logger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifespan: initialize DB and Redis on startup."""
    logger.info("Initializing database and Redis...")
    await init_db()
    await init_redis()
    if not APP_API_KEY:
        logger.warning("APP_API_KEY is not set: anyone with this server's URL can use it.")
    logger.info("Server is ready.")
    yield
    logger.info("Server shutting down.")
    await close_redis()
    await engine.dispose()


app = FastAPI(
    title="Auralux Streaming API",
    description="A full-featured music streaming backend powered by YouTube, Redis, and Postgres.",
    version="2.1.0",
    lifespan=lifespan,
)

# ── Middleware ──────────────────────────────────────────────────────────────
# The last one added runs first, so CORS preflights are answered before the
# key check.
if APP_API_KEY:
    app.add_middleware(ApiKeyMiddleware, api_key=APP_API_KEY)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(Exception)
async def unhandled_error(request: Request, exc: Exception):
    """Log anything the routes didn't handle, without leaking details."""
    logger.error("Unhandled error on %s %s", request.method, request.url.path, exc_info=exc)
    return JSONResponse({"detail": "Something went wrong on the server."}, status_code=500)


# ── Routers ─────────────────────────────────────────────────────────────────
app.include_router(search_router)
app.include_router(stream_router)
app.include_router(playlist_router)
app.include_router(custom_playlist_router)
app.include_router(history_router)
app.include_router(lyrics_router)
app.include_router(ai_router)


@app.get("/", include_in_schema=False)
async def root():
    return {"name": app.title, "version": app.version, "status": "ok"}


@app.get("/health", tags=["Health"])
async def health():
    """Cheap liveness check, for uptime monitors and Render health checks."""
    return {"status": "ok"}
