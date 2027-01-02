# Sora on Cloudflare

The app's server: a Cloudflare Worker with a D1 database. Both fit the free plan.

It keeps everyone's liked songs, playlists, history and listening stats, and handles lyrics, Spotify playlists and AI picks. Lyrics are from [LRCLIB](https://lrclib.net). Where a video's music starts comes from the app, or from [SponsorBlock](https://sponsor.ajay.app) ([CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)). It never touches audio. YouTube refuses most requests from Cloudflare, so the phone searches and streams from YouTube itself, using the client details in `src/youtube.js`.

## Accounts

People sign in with Google, through Firebase (project `sora-music-4d739`). The app opens `/sign-in` in a browser the listener picks. That leads to Google and back to `/signed-in`, which opens the app with a code; `src/accounts.js` has the steps. In a computer's browser the page shows the code instead, to type in Sora there. Ten wrong codes end a sign-in. The Google and Firebase details in `src/signInPage.js` are public by design. Google must be on under Authentication in the Firebase console, and `https://<this Worker>/signed-in` must be among the redirect URIs of the project's web client in the Google Cloud console.

Everything is stored per person in D1. The app key only says that a request comes from the app; the session token says who it is for.

What was saved before accounts existed belongs to person 1, and waits for them to sign in. To say who that is:

```
npx cf d1 query <database id> --sql "UPDATE users SET email = ? WHERE id = 1 AND google_id IS NULL" --params "you@example.com"
```

Until then, old versions of the app keep working with those songs.

## Live rooms

Devices that are on talk to each other through Durable Objects, over WebSockets. The messages are described at the top of `src/live/devices.js` and `src/live/jam.js`.

- `GET /live`: one room per person, for their own devices. It knows which one plays, tells the others, and passes button presses on. What was played last stays, so any device can go on with it.
- `POST /jams` makes a jam and returns its code, `GET /jams/<code>` joins it, and `GET /jam/<code>` is the page that an invite link opens. The room has the queue, and says where the song has to be at which moment of its own clock. When everyone loses the connection, as with every deploy, the song goes on, and nobody notices if they are back before it is over. A jam is gone six hours after the last one left.

Rooms never see audio. Everyone gets the songs with their own connection, and only small messages come through here. The rooms sleep between messages, and Cloudflare answers pings without waking them, so one person's devices use almost nothing of the free plan's 100,000 requests a day. `cloudflare.config.ts` has the two classes; they need no migration in D1.

## When an answer gets lost

Apps send things again when they didn't hear back, and one account may be used on two devices:

- `POST /listening` counts a batch once by its `id`, remembered for 30 days. Bad entries are left out; only something that isn't a batch gets a 422.
- `POST /collections` takes an optional `request_id`. The same one returns the playlist made the first time.
- `GET /lyrics` has `partial: true` when LRCLIB or SponsorBlock didn't answer everything. Don't keep those for more than an hour. The server itself keeps no lyrics.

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
- `GEMINI_API_KEY`: for song ideas when YouTube Music doesn't answer.
- `YOUTUBE_API_KEY`: YouTube Data API v3, for the backup search (100 a day) when YouTube refuses the phone's own.

After adding a file to `migrations/`, and before deploying the code that needs it, run `npx cf d1 migrations apply <database id>`. `npx cf d1 list` shows the ID.
