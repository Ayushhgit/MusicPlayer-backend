/**
 * A page with a title, a line of text and room for a link, a code to copy and a note, which
 * its `script` fills in. It may only talk to this server and to `friend`.
 */
export function page({ title, text, script, friend = "" }) {
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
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
<h1>${title}</h1>
<p role="status">${text}</p>
<output hidden></output>
<button type="button" hidden>Copy</button>
<a hidden></a>
<small></small>
${script ? `<script type="module" nonce="${nonce}">${script}</script>` : ""}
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
        `connect-src 'self' ${friend}`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}
