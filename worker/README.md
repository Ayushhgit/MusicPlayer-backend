# Sora on Cloudflare

The app's server: a Cloudflare Worker with a D1 database. Both fit the free plan.

It keeps liked songs, playlists and history, and handles lyrics, Spotify playlists, AI picks and the AI DJ. It never touches audio. YouTube refuses most requests from Cloudflare, so the phone searches and streams from YouTube itself, using the client details in `src/youtube.js`.

## If songs stop playing

YouTube probably changed something. Update `src/youtube.js` from yt-dlp's `yt_dlp/extractor/youtube/_base.py` and run `npm run deploy`. Phones pick it up on the next launch.

## If suggestions stop working

They come from YouTube Music, also asked by the phone. Its details are under `music` in `src/youtube.js`; yt-dlp has the current version under `web_music`. Without them the app falls back to Gemini, through `/ai/autoplay`.

## Deploy

```
npm install
npx cf auth login
npm test
npm run deploy
```

Secrets stay on Cloudflare between deploys. To set or change them, put them in a JSON file named `.env.secrets.json` (ignored by git) and deploy with it:

```
npx cf deploy --secrets-file .env.secrets.json
```

- `APP_API_KEY`: must match `EXPO_PUBLIC_API_KEY` in the app. Without it the server refuses everyone.
- `GEMINI_API_KEY`: for the DJ, and for song ideas when YouTube Music doesn't answer.
- `YOUTUBE_API_KEY`: YouTube Data API v3, for the backup search (100 a day) when YouTube refuses the phone's own.

After adding a file to `migrations/`, run `npx cf d1 migrations apply <database id>`. `npx cf d1 list` shows the ID.
