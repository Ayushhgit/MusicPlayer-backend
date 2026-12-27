"""
Listening History API routes.
Tracks play events and provides recently played, most played, and user stats.
"""

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database.db import get_session
from app.database.models import ListeningHistory

router = APIRouter(prefix="/history", tags=["History"])


class PlayEventRequest(BaseModel):
    video_id: str = Field(pattern=r"^[A-Za-z0-9_-]{11}$")
    title: str = Field(max_length=500)
    channel: str | None = Field(default="Unknown", max_length=200)
    thumbnail: str | None = Field(default="", max_length=1000)
    duration: str | None = Field(default="0:00", max_length=20)


# One row per song: its play count, and its latest play to take details from
_plays_per_song = (
    select(
        func.max(ListeningHistory.id).label("latest_id"),
        func.count(ListeningHistory.id).label("play_count"),
    )
    .group_by(ListeningHistory.video_id)
    .subquery()
)


def _song(entry: ListeningHistory) -> dict:
    return {
        "video_id": entry.video_id,
        "title": entry.title,
        "channel": entry.channel,
        "thumbnail": entry.thumbnail,
        "duration": entry.duration,
    }


@router.post("")
async def log_play_event(req: PlayEventRequest, db: AsyncSession = Depends(get_session)):
    """Log a new play event to listening history."""
    db.add(ListeningHistory(**req.model_dump()))
    await db.commit()
    return {"status": "ok", "message": "Play event logged"}


@router.get("/recent")
async def get_recently_played(
    limit: int = Query(default=20, ge=1, le=50),
    db: AsyncSession = Depends(get_session),
):
    """Get the last N unique songs played, most recent first."""
    entries = await db.scalars(
        select(ListeningHistory)
        .join(_plays_per_song, ListeningHistory.id == _plays_per_song.c.latest_id)
        .order_by(desc(ListeningHistory.id))
        .limit(limit)
    )
    return {"results": [{**_song(e), "played_at": e.played_at.isoformat()} for e in entries]}


@router.get("/most-played")
async def get_most_played(
    limit: int = Query(default=20, ge=1, le=50),
    db: AsyncSession = Depends(get_session),
):
    """Get top songs by play count."""
    rows = await db.execute(
        select(ListeningHistory, _plays_per_song.c.play_count)
        .join(_plays_per_song, ListeningHistory.id == _plays_per_song.c.latest_id)
        .order_by(desc(_plays_per_song.c.play_count), desc(ListeningHistory.id))
        .limit(limit)
    )
    return {
        "results": [
            {**_song(entry), "play_count": count, "last_played": entry.played_at.isoformat()}
            for entry, count in rows
        ]
    }


@router.get("/stats")
async def get_user_stats(db: AsyncSession = Depends(get_session)):
    """Get aggregate user listening statistics."""
    row = await db.execute(
        select(
            func.count(ListeningHistory.id),
            func.count(func.distinct(ListeningHistory.video_id)),
        )
    )
    total_plays, unique_songs = row.one()
    return {"total_plays": total_plays, "unique_songs": unique_songs}
