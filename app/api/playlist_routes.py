"""
Liked Songs API routes.
"""

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.params import VideoId
from app.database.db import get_session
from app.database.models import Playlist

router = APIRouter(tags=["Liked Songs"])


class PlaylistAddRequest(BaseModel):
    video_id: str = Field(pattern=r"^[A-Za-z0-9_-]{11}$")
    title: str = Field(max_length=500)
    channel: str | None = Field(default="Unknown", max_length=200)
    thumbnail: str | None = Field(default="", max_length=1000)
    duration: str | None = Field(default="0:00", max_length=20)


@router.get("/playlist")
async def get_playlist(session: AsyncSession = Depends(get_session)):
    """Fetch all liked songs, newest first."""
    songs = await session.scalars(select(Playlist).order_by(Playlist.added_at.desc()))
    return {
        "results": [
            {
                "video_id": s.video_id,
                "title": s.title,
                "channel": s.channel,
                "thumbnail": s.thumbnail,
                "duration": s.duration or "0:00",
            }
            for s in songs
        ]
    }


@router.post("/playlist")
async def add_to_playlist(req: PlaylistAddRequest, session: AsyncSession = Depends(get_session)):
    """Like a song."""
    existing = await session.scalar(select(Playlist.id).where(Playlist.video_id == req.video_id))
    if existing is not None:
        return {"status": "success", "message": "Song already liked."}
    session.add(Playlist(**req.model_dump()))
    await session.commit()
    return {"status": "success", "message": f"Added {req.title} to Liked Songs."}


@router.delete("/playlist/{video_id}")
async def remove_from_playlist(video_id: VideoId, session: AsyncSession = Depends(get_session)):
    """Unlike a song."""
    await session.execute(delete(Playlist).where(Playlist.video_id == video_id))
    await session.commit()
    return {"status": "success", "message": "Removed from Liked Songs."}
