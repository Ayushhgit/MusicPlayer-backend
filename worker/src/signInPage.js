// Not secrets: every web page that uses Firebase and Google shows these. What protects them
// is Google's list of addresses it may send people back to.
const API_KEY = "AIzaSyD5okuq6YUE6oIGm_hV69N-3X3NCy78QDg";
const CLIENT_ID = "172992982761-knl6uic1qrgcjsi0nf92ue01a6m41roq.apps.googleusercontent.com";
const FIREBASE = "https://identitytoolkit.googleapis.com";
const RETURN_PATH = "/signed-in";

/**
 * Runs once Google sends the browser back, with its answer after the # in the address.
 * Google may be asked from any browser, since nothing is remembered in this one.
 */
const script = `
const answer = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, "", location.pathname);
const login = answer.get("state") ?? "";
const message = document.querySelector("p");
const link = document.querySelector("a");
const note = document.querySelector("small");
// Phones asking for desktop pages say they are Linux, but have a touch screen.
const onPhone = /Android|iPhone|iPad/.test(navigator.userAgent) || (/Linux/.test(navigator.userAgent) && navigator.maxTouchPoints > 0);
const show = (text, label, href) => {
  message.textContent = text;
  link.textContent = label;
  link.href = href;
  link.hidden = false;
};

function showCode(text) {
  const code = document.querySelector("output");
  const copy = document.querySelector("button");
  message.textContent = "You're signed in. Type this code in Sora on your computer.";
  code.textContent = text;
  code.hidden = copy.hidden = false;
  note.textContent = "Only type it in Sora. Don't send it to anyone.";
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(code);
      note.textContent = "Couldn't copy the code. It's selected now, so press Ctrl+C.";
    }
  };
}

async function post(url, body, problem) {
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }).catch(() => { throw new Error("No connection. Check your internet and try again."); });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(problem ? problem + " (" + (result.error?.message ?? response.status) + ")" : result.detail);
  return result;
}

try {
  if (!answer.get("access_token")) throw new Error("You didn't choose an account.");
  const { idToken } = await post("${FIREBASE}/v1/accounts:signInWithIdp?key=${API_KEY}", {
    postBody: new URLSearchParams({ access_token: answer.get("access_token"), providerId: "google.com" }).toString(),
    requestUri: location.origin,
    returnSecureToken: true,
  }, "Google sign-in failed");
  const { code } = await post("/auth/approve", { login, token: idToken });
  const short = code.slice(0, 5).toUpperCase() + " " + code.slice(5, 10).toUpperCase();
  if (onPhone) {
    // Useless to any other app that would take it, see accounts.js.
    const back = "sora-music://signed-in?code=" + code;
    show("You're signed in.", "Open Sora", back);
    note.textContent = "If Sora doesn't open, tap Enter code there and type " + short;
    location.href = back; // some browsers wait for a tap
  } else {
    showCode(short);
  }
} catch (error) {
  show(error.message, "Try again", "/sign-in?login=" + encodeURIComponent(login));
}
`;

function page(text, code) {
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
  a, button { font: inherit; font-weight: 700; text-align: center; text-decoration: none; border: 0; border-radius: 32px; line-height: 64px;
    color: #8fc3ee; background: #10263a; cursor: pointer; }
  output { font: 700 44px/1.2 ui-monospace, Consolas, monospace; margin: 0 0 28px; user-select: all; }
  small { font-size: 16px; min-height: 3em; margin-top: 20px; }
  [hidden] { display: none; }
  a:focus-visible, button:focus-visible { outline: 3px solid #fff3d6; outline-offset: 3px; }
</style>
</head>
<body>
<h1>Sign in to Sora</h1>
<p role="status">${text}</p>
<output hidden></output>
<button type="button" hidden>Copy</button>
<a hidden></a>
<small></small>
${code ? `<script type="module" nonce="${nonce}">${code}</script>` : ""}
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
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        `connect-src 'self' ${FIREBASE}`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}

/** What the app opens in the browser: Google's list of accounts. */
export function askGoogle(login, origin) {
  if (!/^[0-9a-f]{64}$/.test(login ?? "")) {
    return page("This link doesn't work by itself. Open Sora and tap Continue with Google there.");
  }
  const query = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: origin + RETURN_PATH,
    response_type: "token",
    scope: "openid email profile",
    prompt: "select_account",
    state: login,
  });
  return new Response(null, {
    status: 302,
    headers: { Location: `https://accounts.google.com/o/oauth2/v2/auth?${query}`, "Cache-Control": "no-store" },
  });
}

/** Where Google sends the browser afterwards. */
export const returnPage = () => page("One moment.", script);
