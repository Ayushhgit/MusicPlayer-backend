"""Shared request parameter types."""

from typing import Annotated

from fastapi import Path

# YouTube IDs are always 11 of these characters. Checking here keeps anything
# else from reaching yt-dlp or the filesystem.
VideoId = Annotated[str, Path(pattern=r"^[A-Za-z0-9_-]{11}$", description="YouTube video ID")]
