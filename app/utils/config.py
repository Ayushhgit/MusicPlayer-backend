"""
Centralized configuration for the music streaming backend.
All paths, settings, and constants are defined here.
"""

import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()


def _int_env(name: str, default: int) -> int:
    """Read an integer env var, falling back to the default if unset or invalid."""
    try:
        return int(os.getenv(name, "") or default)
    except ValueError:
        return default


# ── Base Paths ──────────────────────────────────────────────────────────────
# Root of the backend package (backend/)
BASE_DIR = Path(__file__).resolve().parent.parent.parent

# Directory for log files
LOGS_DIR = Path(os.getenv("LOGS_DIR") or BASE_DIR / "logs")
LOGS_DIR.mkdir(parents=True, exist_ok=True)

# ── Database ────────────────────────────────────────────────────────────────
# Set DATABASE_URL in .env for Neon Postgres; falls back to local SQLite for dev
DATABASE_URL = os.getenv("DATABASE_URL") or f"sqlite+aiosqlite:///{BASE_DIR / 'music_cache.db'}"

# Verify the Postgres server's TLS certificate. Only turn this off for a
# database that uses a self-signed certificate.
DATABASE_SSL_VERIFY = os.getenv("DATABASE_SSL_VERIFY", "true").lower() not in ("0", "false", "no")

# ── Access control ──────────────────────────────────────────────────────────
# When set, every request except / and /health must send it as X-API-Key.
APP_API_KEY = os.getenv("APP_API_KEY", "")

# ── YouTube / yt-dlp ────────────────────────────────────────────────────────
MAX_SEARCH_RESULTS = _int_env("MAX_SEARCH_RESULTS", 15)

# YouTube often blocks datacenter IPs ("confirm you're not a bot"). Either of
# these can get past that: a Netscape-format cookies file, or an outbound proxy.
YTDLP_COOKIES_FILE = os.getenv("YTDLP_COOKIES_FILE", "")
YTDLP_PROXY = os.getenv("YTDLP_PROXY", "")

# ── Server ──────────────────────────────────────────────────────────────────
HOST = os.getenv("HOST", "0.0.0.0")
PORT = _int_env("PORT", 8000)


# ── Redis ───────────────────────────────────────────────────────────────────
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")

# ── Spotify ─────────────────────────────────────────────────────────────────
SPOTIFY_CLIENT_ID = os.getenv("SPOTIFY_CLIENT_ID", "")
SPOTIFY_CLIENT_SECRET = os.getenv("SPOTIFY_CLIENT_SECRET", "")

# ── AI / Gemini ─────────────────────────────────────────────────────────────
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
GEMINI_MODEL = os.getenv("GEMINI_MODEL") or "gemini-2.5-flash"
