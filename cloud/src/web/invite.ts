import { escapeHtml, page } from "./shell.ts";
import { uninvited } from "./landing.ts";

export const INVITE_SCRIPT = "/site/invite.js";

export const inviteScript = `const form = document.querySelector("#invite-form");
const input = document.querySelector("#invite-secret");
const note = document.querySelector("#invite-note");
const button = document.querySelector("#invite-continue");
const secret = location.hash.startsWith("#") ? location.hash.slice(1) : "";
history.replaceState(null, "", location.pathname + location.search);
if (form instanceof HTMLFormElement && input instanceof HTMLInputElement) {
  if (/^[A-Za-z0-9_-]{43}$/.test(secret)) {
    input.value = secret;
    if (button instanceof HTMLButtonElement) button.disabled = false;
    if (note) note.textContent = "Opening sign-in…";
    form.submit();
  } else if (note) {
    note.textContent = "This invite link is incomplete. Ask the person who invited you for a new link.";
  }
}
`;

const copyKey = (target: string) =>
  `<button class="key" type="button" data-copy="${escapeHtml(target)}"><span>Copy</span></button>`;

export const inviteHome = () =>
  page({
    title: "You're invited · Forge",
    description: "Accept a Forge Cloud invite with Clerk sign-in.",
    script: INVITE_SCRIPT,
    main: `<section class="device"><h1 class="h-lg">You're invited</h1><p class="lede">Forge Cloud is opening your invite. Sign in with the account you use for Forge Cloud.</p><form id="invite-form" method="post" action="/invite"><input id="invite-secret" type="hidden" name="secret"><button id="invite-continue" class="primary" type="submit" disabled>Continue</button></form><p class="note" id="invite-note">Reading your invite…</p><noscript><p class="note">JavaScript is needed to open this invite.</p></noscript></section>`,
  });

export const inviteSuccess = () =>
  page({
    title: "You're in · Forge",
    description: "Your Forge Cloud membership is active.",
    main: `<section class="device"><h1 class="h-lg">You're in</h1><p class="lede">Your Forge Cloud membership is active. Install Forge on your machine, then sign in.</p><div class="pill"><code id="install">npm i -g @southbrick/forge</code>${copyKey("install")}</div><p class="note">Then sign in:</p><div class="pill"><code id="login">forge auth login</code>${copyKey("login")}</div><p class="note">If login asks for your cloud origin or project, use the values from the project that invited you.</p></section>`,
  });

export const inviteRefusal = (reason: string) => uninvited(reason);
