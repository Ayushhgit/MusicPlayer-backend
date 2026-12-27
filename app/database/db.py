"""
SQLAlchemy async database setup.
Supports Neon Postgres (asyncpg) in production and SQLite (aiosqlite) locally.
Provides engine, session factory, and table initialization.
"""

import ssl as _ssl
from collections.abc import AsyncIterator

import certifi
from sqlalchemy.engine import make_url
from sqlalchemy.engine.url import URL
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from app.utils.config import DATABASE_SSL_VERIFY, DATABASE_URL


def normalize_database_url(raw: str) -> URL:
    """
    Turn whatever the provider's console hands out into a URL asyncpg accepts.

    Providers give `postgres://…?sslmode=require&channel_binding=require`, but
    SQLAlchemy needs the +asyncpg driver and asyncpg rejects those parameters
    (TLS is configured through connect_args below).
    """
    if raw.startswith("postgres://"):
        raw = "postgresql://" + raw.removeprefix("postgres://")
    url = make_url(raw)
    if url.get_backend_name() == "postgresql":
        url = url.set(drivername="postgresql+asyncpg")
        url = url.difference_update_query(["sslmode", "channel_binding"])
    return url


_url = normalize_database_url(DATABASE_URL)
_engine_kwargs: dict = {"echo": False}

if _url.get_backend_name() == "postgresql":
    _ssl_ctx = _ssl.create_default_context(cafile=certifi.where())
    if not DATABASE_SSL_VERIFY:
        _ssl_ctx.check_hostname = False
        _ssl_ctx.verify_mode = _ssl.CERT_NONE
    _engine_kwargs.update(
        pool_size=5,
        max_overflow=10,
        pool_timeout=30,
        pool_recycle=300,  # recycle connections every 5 min (Neon drops idle ones)
        pool_pre_ping=True,
        connect_args={"ssl": _ssl_ctx},
    )

engine = create_async_engine(_url, **_engine_kwargs)

# Session factory
async_session = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


class Base(DeclarativeBase):
    """Declarative base for all ORM models."""


async def init_db() -> None:
    """Create all tables if they don't exist yet."""
    # Importing the models registers them on Base.metadata.
    from app.database import models  # noqa: F401

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


async def get_session() -> AsyncIterator[AsyncSession]:
    """Yield a database session for dependency injection."""
    async with async_session() as session:
        yield session
