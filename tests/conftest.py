"""Point the app at throwaway storage before anything imports its config."""

import os
import tempfile
from pathlib import Path

_tmp = Path(tempfile.mkdtemp(prefix="auralux-tests-"))
os.environ.update(
    DATABASE_URL=f"sqlite+aiosqlite:///{(_tmp / 'test.db').as_posix()}",
    REDIS_URL="redis://127.0.0.1:1/0",  # nothing listens here: uses the memory cache
    LOGS_DIR=str(_tmp / "logs"),
    GEMINI_API_KEY="",
    SPOTIFY_CLIENT_ID="",
    SPOTIFY_CLIENT_SECRET="",
    APP_API_KEY="",
    YTDLP_COOKIES_FILE="",
    YTDLP_PROXY="",
)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402
from app.services import redis_service  # noqa: E402


@pytest.fixture(scope="session")
def client():
    with TestClient(app, raise_server_exceptions=False) as test_client:
        yield test_client


@pytest.fixture(autouse=True)
def clear_cache():
    redis_service._memory.clear()
