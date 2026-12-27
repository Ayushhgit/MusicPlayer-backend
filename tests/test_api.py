import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.services import stream_service, youtube_service
from app.utils.auth import ApiKeyMiddleware


def song(n: int, **extra) -> dict:
    return {"video_id": f"video{n:06d}", "title": f"Song {n}", "channel": "Artist",
            "thumbnail": f"https://img/{n}.jpg", "duration": "3:00", **extra}


def new_playlist(client, name="Mix") -> int:
    return client.post("/collections", json={"name": name}).json()["collection"]["id"]


def video_ids(response) -> list[str]:
    return [s["video_id"] for s in response.json()["results"]]


def test_root_and_health(client):
    assert client.get("/").json()["status"] == "ok"
    assert client.get("/health").status_code == 200


def test_liked_songs_keep_duration(client):
    assert client.post("/playlist", json=song(1)).status_code == 200
    client.post("/playlist", json=song(1))
    liked = client.get("/playlist").json()["results"]
    assert [s["duration"] for s in liked if s["video_id"] == "video000001"] == ["3:00"]
    client.delete("/playlist/video000001")
    assert "video000001" not in video_ids(client.get("/playlist"))


def test_history_counts_and_order(client):
    for n in (11, 12, 11, 13):
        assert client.post("/history", json=song(n)).status_code == 200
    assert video_ids(client.get("/history/recent"))[:3] == ["video000013", "video000011", "video000012"]
    top = client.get("/history/most-played").json()["results"]
    assert (top[0]["video_id"], top[0]["play_count"]) == ("video000011", 2)
    stats = client.get("/history/stats").json()
    assert stats["total_plays"] == stats["unique_songs"] + 1


def test_history_query_is_valid_postgres():
    # Postgres rejects grouped queries that select ungrouped columns; SQLite doesn't.
    from sqlalchemy.dialects import postgresql
    from app.api.history_routes import _plays_per_song

    sql = str(_plays_per_song.select().compile(dialect=postgresql.dialect()))
    assert "GROUP BY listening_history.video_id" in sql
    assert "listening_history.title" not in sql


def test_playlist_lifecycle(client):
    pid = new_playlist(client)
    for n, duration in ((21, "10:00"), (22, "2:00"), (23, "9:59")):
        client.post(f"/collections/{pid}/songs", json=song(n, duration=duration))
    assert client.post(f"/collections/{pid}/songs", json=song(21)).json()["duplicate"] is True

    detail = client.get(f"/collections/{pid}").json()
    assert (detail["song_count"], detail["cover_url"]) == (3, "https://img/21.jpg")

    songs = f"/collections/{pid}/songs"
    assert video_ids(client.get(songs)) == ["video000021", "video000022", "video000023"]
    assert video_ids(client.get(f"{songs}?sort_by=duration")) == ["video000022", "video000023", "video000021"]

    order = ["video000023", "video000021", "video000022"]
    client.put(f"{songs}/reorder", json={"order": order})
    assert video_ids(client.get(songs)) == order

    client.patch(f"/collections/{pid}", json={"name": "Renamed"})
    assert client.get(f"/collections/{pid}").json()["name"] == "Renamed"

    assert client.delete(f"{songs}/video000021").status_code == 200
    assert client.delete(f"{songs}/video000021").status_code == 404
    client.delete(f"/collections/{pid}")
    assert client.get(f"/collections/{pid}").status_code == 404
    assert video_ids(client.get(songs)) == []


def test_move_song_goes_to_the_end(client):
    source, target = new_playlist(client, "A"), new_playlist(client, "B")
    client.post(f"/collections/{source}/songs", json=song(31))
    for n in (32, 33):
        client.post(f"/collections/{target}/songs", json=song(n))
    client.post(f"/collections/{target}/songs/move/video000031/from/{source}")
    assert video_ids(client.get(f"/collections/{target}/songs"))[-1] == "video000031"
    assert video_ids(client.get(f"/collections/{source}/songs")) == []


def test_spotify_import_saves_songs(client, monkeypatch):
    async def fake_import(*_):
        return {"playlist_name": "Hits", "total_tracks": 3, "matched_tracks": 2, "songs": [song(41), song(42)]}

    monkeypatch.setattr("app.api.custom_playlist_routes.run_spotify_import", fake_import)
    body = client.post("/collections/import-spotify", json={"url": "x"}).json()
    assert (body["matched"], body["total"]) == (2, 3)
    assert video_ids(client.get(f"/collections/{body['collection_id']}/songs")) == ["video000041", "video000042"]


def test_bad_spotify_link_is_a_400(client):
    response = client.post("/collections/import-spotify", json={"url": "https://example.com"})
    assert response.status_code == 400


@pytest.mark.parametrize("path", ["/stream/short", "/stream/file%3A%2F%2Fetc", "/stream/proxy/--exec-x"])
def test_invalid_video_ids_never_reach_ytdlp(client, monkeypatch, path):
    monkeypatch.setattr(stream_service, "extract_audio", lambda _: pytest.fail("yt-dlp was called"))
    assert client.get(path).status_code in (404, 422)


def test_stream_is_cached(client, monkeypatch):
    calls = []

    def fake(video_id):
        calls.append(video_id)
        return {"url": "https://audio/x", "title": "T", "ext": "m4a", "duration": "3:00"}

    monkeypatch.setattr(stream_service, "extract_audio", fake)
    assert client.get("/stream/video000051").json()["source"] == "youtube"
    assert client.get("/stream/video000051").json() == {"source": "redis", "url": "https://audio/x", "title": "T"}
    assert len(calls) == 1


def test_stream_failure_is_a_404(client, monkeypatch):
    def blocked(_):
        raise RuntimeError("Sign in to confirm you're not a bot")

    monkeypatch.setattr(stream_service, "extract_audio", blocked)
    response = client.get("/stream/video000052")
    assert (response.status_code, response.json()["detail"]) == (404, "YouTube is blocking this server")


def _fake_upstream(monkeypatch, handler):
    real = httpx.AsyncClient
    monkeypatch.setattr(
        stream_service.httpx, "AsyncClient",
        lambda **kw: real(transport=httpx.MockTransport(handler), timeout=5),
    )


def test_proxy_ranges_and_stale_urls(client, monkeypatch):
    audio = bytes(range(200))
    urls = iter(["https://audio/stale", "https://audio/good"])
    monkeypatch.setattr(stream_service, "extract_audio",
                        lambda _: {"url": next(urls), "title": "", "ext": "m4a", "duration": ""})

    def upstream(request):
        if request.url.path == "/stale":
            return httpx.Response(403)
        start, end = request.headers["range"].removeprefix("bytes=").split("-")
        start, end = int(start), int(end or len(audio) - 1)

        async def chunks():
            yield audio[start:end + 1]

        return httpx.Response(206, content=chunks(), headers={
            "Content-Length": str(end + 1 - start),
            "Content-Type": "audio/mp4", "Content-Range": f"bytes {start}-{end}/{len(audio)}"})

    _fake_upstream(monkeypatch, upstream)

    full = client.get("/stream/proxy/video000053")
    assert (full.status_code, full.content, full.headers["content-length"]) == (200, audio, "200")
    assert "content-range" not in full.headers

    part = client.get("/stream/proxy/video000053", headers={"Range": "bytes=10-19"})
    assert (part.status_code, part.content) == (206, audio[10:20])
    assert part.headers["content-range"] == "bytes 10-19/200"


def test_proxy_reports_refused_audio(client, monkeypatch):
    monkeypatch.setattr(stream_service, "extract_audio",
                        lambda _: {"url": "https://audio/x", "title": "", "ext": "m4a", "duration": ""})
    _fake_upstream(monkeypatch, lambda _: httpx.Response(403))
    assert client.get("/stream/proxy/video000054").status_code == 404


def test_search_is_cached_case_insensitively(client, monkeypatch):
    calls = []
    monkeypatch.setattr(youtube_service, "search_youtube", lambda q, n: calls.append(q) or [song(71)])
    monkeypatch.setattr("app.api.search_routes.warm_streams", _noop)
    assert video_ids(client.get("/search?q=Hello World")) == ["video000071"]
    client.get("/search?q=hello  world")
    assert len(calls) == 1


async def _noop(*_):
    return None


def test_ai_routes_without_a_key(client):
    assert client.get("/ai/status").json() == {"enabled": False}
    assert client.post("/ai/autoplay", json={"recent_songs": [song(1)]}).status_code == 503


def test_api_key_middleware():
    app = FastAPI()
    app.add_middleware(ApiKeyMiddleware, api_key="secret")
    app.get("/health")(lambda: "ok")
    app.get("/private")(lambda: "ok")
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    assert client.get("/private").status_code == 401
    assert client.get("/private", headers={"X-API-Key": "nope"}).status_code == 401
    assert client.get("/private", headers={"X-API-Key": "secret"}).status_code == 200
