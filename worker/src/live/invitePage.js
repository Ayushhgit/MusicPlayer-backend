import { page } from "../page.js";

/** The code is easier to read and type in two halves. */
const spaced = (code) => `${code.slice(0, 4)} ${code.slice(4)}`.toUpperCase();

const script = (code) => `
const onPhone = /Android|iPhone|iPad/.test(navigator.userAgent) || (/Linux/.test(navigator.userAgent) && navigator.maxTouchPoints > 0);
const message = document.querySelector("p");
const output = document.querySelector("output");
const note = document.querySelector("small");
output.textContent = ${JSON.stringify(spaced(code))};
if (onPhone) {
  const link = document.querySelector("a");
  link.textContent = "Join in Sora";
  link.href = "sora-music://jam?code=${code}";
  link.hidden = false;
  note.textContent = "Nothing happens? You need the Sora app. Get it from the friend who sent you this, sign in, then tap again.";
} else {
  const copy = document.querySelector("button");
  message.textContent = "Open Sora on this computer, click the devices button, then Join a jam, and type this code.";
  output.hidden = copy.hidden = false;
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(output.textContent);
      copy.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(output);
      note.textContent = "Couldn't copy the code. It's selected now, so press Ctrl+C.";
    }
  };
}
`;

/** Where the link someone sends to a friend leads. */
export const invitePage = (code) =>
  page({
    title: "Join the jam",
    text: "A friend wants to listen to music with you. You both hear the same song at the same time.",
    script: script(code),
  });
