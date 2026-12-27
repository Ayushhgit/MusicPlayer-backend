/**
 * How the app introduces itself to YouTube.
 *
 * The phone searches and fetches audio from YouTube itself, because YouTube turns
 * down most requests from Cloudflare's addresses. It gets these details from here, so
 * when YouTube changes something, deploying a fix is enough: no app update needed.
 * yt-dlp keeps current values in yt_dlp/extractor/youtube/_base.py.
 */
export const YOUTUBE_CLIENTS = {
  // The mobile site, whose answers are a quarter of the size of the desktop one's.
  search: { clientName: "MWEB", clientVersion: "2.20260708.05.00", hl: "en" },
  // YouTube Music, for songs that go with other songs (its "radio"). The app has a copy of
  // this in mobile/src/lib/youtube.js, for when it can't reach the server.
  music: {
    api: "https://music.youtube.com/youtubei/v1",
    id: 67,
    client: {
      clientName: "WEB_REMIX",
      clientVersion: "1.20260707.12.00",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
      hl: "en",
    },
    radio: {
      params: "wAEB",
      enablePersistentPlaylistPanel: true,
      isAudioOnly: true,
      tunerSettingValue: "AUTOMIX_SETTING_NORMAL",
    },
  },
  // Apps whose audio links work as they are, best first.
  players: [
    {
      id: 92,
      client: {
        clientName: "IOS_PRODUCER",
        clientVersion: "0.147.945",
        deviceMake: "Apple",
        deviceModel: "iPhone16,2",
        osName: "iPhone",
        osVersion: "18.3.2.22D82",
        userAgent: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        hl: "en",
      },
    },
    {
      id: 101,
      client: {
        clientName: "VISIONOS",
        clientVersion: "1.02",
        deviceMake: "Apple",
        deviceModel: "RealityDevice17,1",
        osName: "visionOS",
        osVersion: "26.5.23O471",
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
        hl: "en",
      },
    },
  ],
};
