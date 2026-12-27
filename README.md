# Ayrax backend

**The app now uses the Cloudflare Worker in [`worker/`](worker/README.md).** The Python server below is the earlier version. It still works, but YouTube blocks it on most hosts, including Render.

FastAPI server for the Ayrax app: YouTube search and audio, playlists, history, lyrics and AI picks.

## Run it locally

```
python -m venv .venv
.venv\Scripts\activate          # macOS/Linux: source .venv/bin/activate
pip install -r requirements-dev.txt
copy .env.example .env          # then fill in what you need
uvicorn app.main:app --reload --host 0.0.0.0
```

Everything in `.env` is optional. Without `DATABASE_URL` it uses a local SQLite file, and without Redis it caches in memory.

Run the tests with `pytest`. They use temporary storage and make no network requests.

## Deploy

Start command: `uvicorn app.main:app --host 0.0.0.0 --port $PORT`. Health check path: `/health`.

- **Set `APP_API_KEY`.** Without it, anyone who finds the URL can read and change your library. Build the app with the same value as `EXPO_PUBLIC_API_KEY`.
- **Redeploy with a cleared build cache if songs stop playing.** YouTube changes often, and only the newest yt-dlp keeps up.
- **If the log says "confirm you're not a bot"**, YouTube is refusing the server's IP address. Set `YTDLP_COOKIES_FILE` or `YTDLP_PROXY` (see `.env.example`).
