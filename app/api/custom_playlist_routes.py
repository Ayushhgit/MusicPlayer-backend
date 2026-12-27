"""
Custom Playlist Collection routes.
Full CRUD + Spotify import + reorder + duplicate detection + stats.
"""

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.params import VideoId
from app.database.db import get_session
from app.database.models import CollectionItem, PlaylistCollection
from app.services.spotify_import_service import import_spotify_playlist as run_spotify_import
from app.services.ytdlp_client import parse_duration
from app.utils.config import SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET
from app.utils.logger import get_logger

logger = get_logger(__name__)

router = APIRouter(prefix="/collections", tags=["Custom Playlists"])


# ── Request schemas ───────────────────────────────────────────────────────────

class CollectionCreate(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str | None = ""


class CollectionUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = None
    cover_url: str | None = Field(default=None, max_length=1000)


class CollectionItemCreate(BaseModel):
    video_id: str = Field(pattern=r"^[A-Za-z0-9_-]{11}$")
    title: str = Field(max_length=500)
    channel: str | None = Field(default=None, max_length=200)
    thumbnail: str | None = Field(default=None, max_length=1000)
    duration: str | None = Field(default="0:00", max_length=20)


class ReorderRequest(BaseModel):
    """List of video_ids in the desired order."""
    order: list[str]


class SpotifyImportRequest(BaseModel):
    url: str


# ── Helpers ───────────────────────────────────────────────────────────────────

async def _get_or_404(db: AsyncSession, collection_id: int) -> PlaylistCollection:
    collection = await db.get(PlaylistCollection, collection_id)
    if collection is None:
        raise HTTPException(status_code=404, detail="Playlist not found")
    return collection


async def _contains(db: AsyncSession, collection_id: int, video_id: str) -> bool:
    found = await db.scalar(
        select(func.count())
        .select_from(CollectionItem)
        .where(CollectionItem.collection_id == collection_id, CollectionItem.video_id == video_id)
    )
    return bool(found)


async def _next_sort_order(db: AsyncSession, collection_id: int) -> int:
    highest = await db.scalar(
        select(func.max(CollectionItem.sort_order)).where(CollectionItem.collection_id == collection_id)
    )
    return 0 if highest is None else highest + 1


def _collection(col: PlaylistCollection, song_count: int, cover: str | None) -> dict:
    return {
        "id": col.id,
        "name": col.name,
        "description": col.description or "",
        # Without a cover of its own, a playlist shows its first song's artwork.
        "cover_url": col.cover_url or cover or "",
        "created_at": col.created_at.isoformat() if col.created_at else None,
        "song_count": song_count,
    }


async def _summaries(db: AsyncSession, collection_ids: list[int]) -> dict[int, tuple[int, str | None]]:
    """Map each collection ID to (song count, first song's thumbnail)."""
    rows = await db.execute(
        select(CollectionItem.collection_id, CollectionItem.thumbnail)
        .where(CollectionItem.collection_id.in_(collection_ids))
        .order_by(CollectionItem.sort_order, CollectionItem.id)
    )
    summary: dict[int, tuple[int, str | None]] = {}
    for collection_id, thumbnail in rows:
        count, cover = summary.get(collection_id, (0, None))
        summary[collection_id] = (count + 1, cover or thumbnail)
    return summary


# ── Collection CRUD ───────────────────────────────────────────────────────────

@router.get("")
async def get_collections(
    sort_by: str = Query(default="recent", pattern="^(recent|name)$"),
    db: AsyncSession = Depends(get_session),
):
    """Fetch all collections with song counts and covers."""
    order = PlaylistCollection.name if sort_by == "name" else PlaylistCollection.created_at.desc()
    collections = (await db.scalars(select(PlaylistCollection).order_by(order))).all()
    summary = await _summaries(db, [col.id for col in collections])
    return {"results": [_collection(col, *summary.get(col.id, (0, None))) for col in collections]}


@router.get("/{collection_id}")
async def get_collection_detail(collection_id: int, db: AsyncSession = Depends(get_session)):
    """Get a single collection."""
    collection = await _get_or_404(db, collection_id)
    summary = await _summaries(db, [collection_id])
    return _collection(collection, *summary.get(collection_id, (0, None)))


@router.post("")
async def create_collection(data: CollectionCreate, db: AsyncSession = Depends(get_session)):
    """Create a new custom playlist."""
    collection = PlaylistCollection(name=data.name, description=data.description or "")
    db.add(collection)
    await db.commit()
    return {"message": "Playlist created", "collection": {"id": collection.id, "name": collection.name}}


@router.patch("/{collection_id}")
async def update_collection(
    collection_id: int, data: CollectionUpdate, db: AsyncSession = Depends(get_session)
):
    """Update playlist name, description, or cover image."""
    collection = await _get_or_404(db, collection_id)
    for field, value in data.model_dump(exclude_none=True).items():
        setattr(collection, field, value)
    await db.commit()
    return {"message": "Playlist updated"}


@router.delete("/{collection_id}")
async def delete_collection(collection_id: int, db: AsyncSession = Depends(get_session)):
    """Delete a custom playlist and all its songs."""
    collection = await _get_or_404(db, collection_id)
    await db.execute(delete(CollectionItem).where(CollectionItem.collection_id == collection_id))
    await db.delete(collection)
    await db.commit()
    return {"message": "Playlist deleted"}


# ── Collection Songs ──────────────────────────────────────────────────────────

@router.get("/{collection_id}/songs")
async def get_collection_songs(
    collection_id: int,
    sort_by: str = Query(default="order", pattern="^(order|recent|name|duration)$"),
    db: AsyncSession = Depends(get_session),
):
    """Fetch songs in a collection with sorting options."""
    order = {
        "name": (CollectionItem.title,),
        "recent": (CollectionItem.added_at.desc(),),
    }.get(sort_by, (CollectionItem.sort_order, CollectionItem.id))
    songs = (
        await db.scalars(
            select(CollectionItem).where(CollectionItem.collection_id == collection_id).order_by(*order)
        )
    ).all()
    if sort_by == "duration":
        # Stored as text, where "10:00" would sort before "2:00".
        songs = sorted(songs, key=lambda s: parse_duration(s.duration))

    return {
        "results": [
            {
                "id": s.id,
                "video_id": s.video_id,
                "title": s.title,
                "channel": s.channel,
                "thumbnail": s.thumbnail,
                "duration": s.duration,
                "sort_order": s.sort_order,
            }
            for s in songs
        ]
    }


@router.post("/{collection_id}/songs")
async def add_song_to_collection(
    collection_id: int, song: CollectionItemCreate, db: AsyncSession = Depends(get_session)
):
    """Add a song to a collection. Prevents duplicates."""
    await _get_or_404(db, collection_id)
    if await _contains(db, collection_id, song.video_id):
        return {"message": "Song already in this playlist", "duplicate": True}

    db.add(
        CollectionItem(
            collection_id=collection_id,
            sort_order=await _next_sort_order(db, collection_id),
            **song.model_dump(),
        )
    )
    await db.commit()
    return {"message": "Song added", "duplicate": False}


@router.delete("/{collection_id}/songs/{video_id}")
async def remove_song_from_collection(
    collection_id: int, video_id: VideoId, db: AsyncSession = Depends(get_session)
):
    """Remove a song from a collection."""
    result = await db.execute(
        delete(CollectionItem).where(
            CollectionItem.collection_id == collection_id, CollectionItem.video_id == video_id
        )
    )
    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail="Song not found")
    await db.commit()
    return {"message": "Song removed"}


@router.put("/{collection_id}/songs/reorder")
async def reorder_collection_songs(
    collection_id: int, data: ReorderRequest, db: AsyncSession = Depends(get_session)
):
    """Reorder songs within a collection by providing video_ids in desired order."""
    for index, video_id in enumerate(data.order):
        await db.execute(
            update(CollectionItem)
            .where(CollectionItem.collection_id == collection_id, CollectionItem.video_id == video_id)
            .values(sort_order=index)
        )
    await db.commit()
    return {"message": "Playlist reordered"}


@router.post("/{target_collection_id}/songs/move/{video_id}/from/{source_collection_id}")
async def move_song_between_collections(
    target_collection_id: int,
    video_id: VideoId,
    source_collection_id: int,
    db: AsyncSession = Depends(get_session),
):
    """Move a song from one collection to the end of another."""
    await _get_or_404(db, target_collection_id)
    item = await db.scalar(
        select(CollectionItem)
        .where(CollectionItem.collection_id == source_collection_id, CollectionItem.video_id == video_id)
        .limit(1)
    )
    if item is None:
        raise HTTPException(status_code=404, detail="Song not found in source playlist")
    if await _contains(db, target_collection_id, video_id):
        return {"message": "Song already exists in target playlist"}

    item.sort_order = await _next_sort_order(db, target_collection_id)
    item.collection_id = target_collection_id
    await db.commit()
    return {"message": "Song moved successfully"}


# ── Spotify Import ────────────────────────────────────────────────────────────

@router.post("/import-spotify")
async def import_spotify_playlist(data: SpotifyImportRequest, db: AsyncSession = Depends(get_session)):
    """
    Import a Spotify playlist or album by URL.
    Creates a new collection and populates it with YouTube-matched songs.
    """
    try:
        result = await run_spotify_import(data.url, SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.error("Spotify import failed: %s", exc)
        raise HTTPException(status_code=502, detail="Import failed. Check the URL and try again.")

    name, songs, total = result["playlist_name"], result["songs"], result["total_tracks"]
    collection = PlaylistCollection(
        name=name[:200],
        description=f"Imported from Spotify ({len(songs)}/{total} tracks matched)",
    )
    db.add(collection)
    await db.flush()  # assigns the ID, but saves nothing until the songs are in too
    db.add_all(
        CollectionItem(
            collection_id=collection.id,
            video_id=song["video_id"],
            title=song["title"][:500],
            channel=(song["channel"] or "")[:200],
            thumbnail=song["thumbnail"],
            duration=song["duration"],
            sort_order=index,
        )
        for index, song in enumerate(songs)
    )
    await db.commit()

    return {
        "message": f"Imported '{name}' with {len(songs)}/{total} tracks",
        "collection_id": collection.id,
        "playlist_name": name,
        "matched": len(songs),
        "total": total,
    }
