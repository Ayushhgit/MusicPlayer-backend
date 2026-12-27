import time

import pytest

from app.database.db import normalize_database_url
from app.services.ai_service import parse_recommendations
from app.services.lyrics_service import parse_lrc, pick_best, split_title
from app.services.spotify_import_service import parse_spotify_url
from app.services.stream_service import url_ttl
from app.services.ytdlp_client import format_duration, parse_duration


@pytest.mark.parametrize(
    "title, channel, expected",
    [
        ("Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)", "Rick Astley",
         ("Rick Astley", "Never Gonna Give You Up")),
        ("Someone Like You", "AdeleVEVO", ("Adele", "Someone Like You")),
        ("Blinding Lights", "The Weeknd - Topic", ("The Weeknd", "Blinding Lights")),
        ("Drake - One Dance ft. Wizkid & Kyla [Lyrics]", "Some Lyrics Channel", ("Drake", "One Dance")),
        ("Love Story (Taylor's Version) [Official Lyric Video]", "Taylor Swift",
         ("Taylor Swift", "Love Story (Taylor's Version)")),
        ("Kesariya - Arijit Singh", "Arijit Singh", ("Arijit Singh", "Kesariya")),
        ("Tum Hi Ho | Aashiqui 2 | Full Song", "T-Series", ("T-Series", "Tum Hi Ho")),
        ("Video Killed The Radio Star", "The Buggles", ("The Buggles", "Video Killed The Radio Star")),
        ("Lyrics", "", ("", "Lyrics")),
    ],
)
def test_split_title(title, channel, expected):
    assert split_title(title, channel) == expected


def test_parse_lrc_handles_repeats_and_order():
    lines = parse_lrc("[ar:Someone]\n[00:10.50][01:00.00]Chorus\n[00:05]First\n[00:07.123]\n")
    assert lines == [
        {"time": 5.0, "text": "First"},
        {"time": 10.5, "text": "Chorus"},
        {"time": 60.0, "text": "Chorus"},
    ]


def test_pick_best_prefers_synced_of_matching_length():
    live = {"syncedLyrics": "x", "duration": 400}
    plain = {"plainLyrics": "x", "duration": 200}
    studio = {"syncedLyrics": "x", "duration": 202}
    assert pick_best([live, plain, studio], 200) is studio
    assert pick_best([{"duration": 200}], 200) is None


@pytest.mark.parametrize(
    "url, expected",
    [
        ("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc", ("playlist", "37i9dQZF1DXcBWIGoYBM5M")),
        ("https://open.spotify.com/intl-de/album/4aawyAB9vmqN3uQ7FjRGTy", ("album", "4aawyAB9vmqN3uQ7FjRGTy")),
    ],
)
def test_parse_spotify_url(url, expected):
    assert parse_spotify_url(url) == expected


@pytest.mark.parametrize("url", ["", "https://evil.com/playlist/abc", "https://open.spotify.com/track/abc"])
def test_parse_spotify_url_rejects(url):
    with pytest.raises(ValueError):
        parse_spotify_url(url)


def test_durations():
    assert format_duration(3725) == "1:02:05"
    assert format_duration(65.9) == "1:05"
    assert format_duration(None) == "0:00"
    assert parse_duration("1:02:05") == 3725
    assert parse_duration("N/A") == 0


def test_url_ttl_stops_before_the_url_expires():
    assert 2990 <= url_ttl(f"https://x/?expire={int(time.time()) + 3600}") <= 3000
    assert url_ttl("https://x/") == 3000
    assert url_ttl(f"https://x/?expire={int(time.time()) - 5}") == 60


def test_parse_recommendations_ignores_markdown():
    assert parse_recommendations('```json\n["A - B", " C - D ", 5]\n```') == ["A - B", "C - D"]
    with pytest.raises(ValueError):
        parse_recommendations("Sorry, I can't")


def test_database_url_from_provider_console():
    url = normalize_database_url("postgres://u:p%40ss@h.neon.tech/db?sslmode=require&channel_binding=require")
    assert url.render_as_string(hide_password=False) == "postgresql+asyncpg://u:p%40ss@h.neon.tech/db"
