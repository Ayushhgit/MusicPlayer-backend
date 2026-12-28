const SDK = "https://www.gstatic.com/firebasejs/12.7.0";
// Not secrets: every web page that uses Firebase shows these. What protects the project is
// its list of authorized domains.
const FIREBASE = {
  apiKey: "AIzaSyD5okuq6YUE6oIGm_hV69N-3X3NCy78QDg",
  authDomain: "sora-music-4d739.firebaseapp.com",
  projectId: "sora-music-4d739",
  appId: "1:172992982761:web:f50bf103fad61c9eba0a78",
};
const APP = { scheme: "sora-music", package: "com.anonymous.mobile" };

const script = (login) => `
import { initializeApp } from "${SDK}/firebase-app.js";
import { browserPopupRedirectResolver, GoogleAuthProvider, inMemoryPersistence, initializeAuth, signInWithPopup }
  from "${SDK}/firebase-auth.js";

// Nobody stays signed in to this page; only the app does.
const auth = initializeAuth(initializeApp(${JSON.stringify(FIREBASE)}), {
  persistence: inMemoryPersistence, popupRedirectResolver: browserPopupRedirectResolver,
});
const google = new GoogleAuthProvider();
google.setCustomParameters({ prompt: "select_account" });

const button = document.querySelector("button");
const message = document.querySelector("p");
const say = (text) => { message.textContent = text; };
let back = null;

async function signIn() {
  button.disabled = true;
  say("Choose your account in the window that opens.");
  try {
    const { user } = await signInWithPopup(auth, google);
    say("One moment.");
    const response = await fetch("/auth/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: ${JSON.stringify(login)}, token: await user.getIdToken() }),
    });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.detail);
    // Named by package, so that no other app can take the code.
    back = "intent://signed-in?code=" + answer.code + "#Intent;scheme=${APP.scheme};package=${APP.package};end";
    button.textContent = "Open Sora";
    say("You're signed in. Go back to Sora.");
    location.href = back;
  } catch (error) {
    const known = {
      "auth/popup-closed-by-user": "The window was closed before you chose an account.",
      "auth/cancelled-popup-request": "The window was closed before you chose an account.",
      "auth/popup-blocked": "Your browser blocked the window. Allow pop-ups for this page, then try again.",
      "auth/network-request-failed": "No connection to Google. Check your internet and try again.",
    };
    say(known[error.code] || (error.code ? "Google sign-in failed (" + error.code + "). Try again." : error.message));
  } finally {
    button.disabled = false;
  }
}

button.addEventListener("click", () => { if (back) location.href = back; else signIn(); });
button.disabled = false;
`;

/** The page the app opens in the browser. `login` comes from the address, so it is checked. */
export function signInPage(login) {
  const valid = /^[0-9a-f]{64}$/.test(login ?? "");
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Sora</title>
<style nonce="${nonce}">
  html { background: #8fc3ee; color: #10263a; font: 18px/1.45 system-ui, sans-serif; }
  body { min-height: 100dvh; margin: 0; padding: 0 28px 14dvh; box-sizing: border-box; display: flex; flex-direction: column;
    justify-content: flex-end; max-width: 460px; margin-inline: auto; }
  h1 { font-size: 44px; line-height: 1.05; letter-spacing: -0.02em; margin: 0 0 12px; }
  p { margin: 0 0 28px; min-height: 2.9em; }
  button { font: inherit; font-weight: 700; color: #8fc3ee; background: #10263a; border: 0; border-radius: 32px; min-height: 64px; }
  button:disabled { opacity: 0.45; }
  button:focus-visible { outline: 3px solid #fff3d6; outline-offset: 3px; }
</style>
</head>
<body>
<h1>Sign in to Sora</h1>
${
  valid
    ? `<p role="status">Your songs, playlists and stats stay with your Google account.</p>
<button disabled>Continue with Google</button>
<script type="module" nonce="${nonce}">${script(login)}</script>`
    : `<p>This link doesn't work by itself. Open Sora and tap Continue with Google there.</p>`
}
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}' https://www.gstatic.com/firebasejs/ https://apis.google.com`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.gstatic.com",
        `frame-src https://${FIREBASE.authDomain}`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}
