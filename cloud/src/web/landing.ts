import { escapeHtml, page } from "./shell.ts";

const esc = escapeHtml;
const INSTALL = "npm i -g @southbrick/forge";
const REPOSITORY = "https://github.com/harshanandak/forge";
const copyKey = (target: string) =>
  `<button class="key" type="button" data-copy="${esc(target)}"><span>Copy</span></button>`;
const block = (id: string, lines: string[]) =>
  `<div class="block"><pre id="${esc(id)}">${lines.map(esc).join("\n")}</pre>${copyKey(id)}</div>`;
const lane = (agent: string, issue: string, status: string, max: string) =>
  `<div class="lane${status === "CONFLICT" ? " bad" : ""}"><b>${esc(agent)}</b><code>${esc(issue)}</code><i class="meter" data-max="${esc(max)}" aria-hidden="true"></i><span class="st">${esc(status)}</span></div>`;
const entry = (at: string, tm: string, tag: string, kd: string, tx: string) =>
  `<li data-at="${esc(at)}"><time>${esc(tm)}</time><b class="tag ${esc(kd)}">${esc(tag)}</b>${esc(tx)}</li>`;

const demo = `<div class="term" id="demo" data-mode="without" role="group" aria-label="Illustration: three agents without and with Forge">
<div class="tbar"><span class="tt"><i class="dot bad" aria-hidden="true"></i><span class="wo">acme-web · 3 agents · nobody coordinating</span><span class="wi">acme-web · 3 agents · claims and receipts</span></span>
<span class="seg" role="group" aria-label="Demo mode"><button type="button" data-mode="without" aria-pressed="true">Without Forge</button><button type="button" data-mode="with" aria-pressed="false">With Forge</button></span></div>
<div class="lanes wo">${lane("agent-1", "demo-1", "editing", "1")}${lane("agent-2", "demo-1", "CONFLICT", "0.58")}${lane("agent-3", "demo-2", "editing", "1")}</div>
<div class="lanes wi">${lane("agent-1", "demo-1", "claimed", "1")}${lane("agent-2", "demo-2", "claimed", "1")}${lane("agent-3", "demo-3", "claimed", "1")}</div>
<div class="mem"><b>SHARED MEMORY</b><span class="wo">nothing shared · each agent starts from zero</span><span class="wi">shared · every agent reads the same notes</span></div>
<ol class="log wo">${entry("1", "10:02", "EDIT", "warn", "agent-1 and agent-2 both start demo-1")}${entry("4", "10:09", "CONFLICT", "bad", "agent-2 merge fails")}${entry("7", "10:21", "AGAIN", "bad", "agent-3 re-learns the auth flow")}${entry("10", "10:34", "OVERWRITTEN", "bad", "agent-1 changes lost")}</ol>
<ol class="log wi">${entry("1", "10:02", "CLAIMED", "ok", "agent-1 forge issue claim demo-1")}${entry("3", "10:02", "LEASE_HELD", "warn", "agent-2 same claim refused, takes demo-2")}${entry("7", "10:21", "RECEIPT", "ok", "agent-1 forge check run PASS")}${entry("10", "10:34", "LANDED", "ok", "3 of 3 changes merged")}</ol>
<div class="tfoot"><span class="wo"><i class="dot bad" aria-hidden="true"></i>landed 0 · wasted 1 h 38 min · broken merges 2</span><span class="wi"><i class="dot" aria-hidden="true"></i>landed 3 · wasted 0 min · broken merges 0</span><button class="key" type="button" id="pause">Pause</button></div>
</div>
<p class="cap">Flip the switch to compare. This is an illustration. Forge works with any coding agent that can run a command or call an MCP tool.</p>`;

const chapters = [
  [
    "Install it",
    "Git and Node first, then one npm command. Forge runs on your own machine.",
    [INSTALL, "forge --help"],
  ],
  [
    "Claim work before you start",
    "Import the delivery template, generate agent skills, then create and claim an issue; use the ID that issue create prints. A second agent that asks for the same issue is refused.",
    [
      "forge template import delivery",
      "forge skills sync",
      'forge issue create --title "First task" --kind task',
      "forge issue claim <id>",
      "forge issue ready",
    ],
  ],
  [
    "Share what you learn",
    "Save a note for the project and any agent can search it later.",
    [
      'forge memory add --level project "Run the release checklist before tagging"',
      'forge memory search "release checklist"',
    ],
  ],
  [
    "Land after your checks pass",
    "Checks run the commands your project declares or detects and record a receipt for the commit. The gate verifies a passing receipt for the pull request's current head.",
    ["forge check run", "forge check gate --pr 42"],
  ],
] as const;

const is = [
  "A local-first work ledger: issues, claims and check receipts live on your machine.",
  "A claim system: an issue held by one agent is refused to another.",
  "A check runner that records which commit it checked.",
  "A merge gate that wants a passing receipt for the current head.",
  "Open source under the MIT licence.",
];
const isnt = [
  "A coding agent. It works with the ones you already use.",
  "A replacement for your tests or CI. It runs the checks your project declares or detects.",
  "A hosted service you need. Forge Cloud is in private beta and experimental.",
  "A network service for local work. Local issue reads and memory searches send nothing anywhere.",
];
const list = (items: string[], cls = "") =>
  `<ul class="${esc(cls)}">${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`;

const hero = `<section class="wrap hero"><div>
<p class="eyebrow"><span class="badge">BETA</span>open source · MIT</p>
<h1 class="display">Many agents.<br><span>Zero collisions.</span></h1>
<p class="lede">Forge keeps your coding agents out of each other's way. Each one claims its work before it starts, shares what it learns, and lands only after your checks pass. It runs on your own machines, for free.</p>
<div class="head"><strong><i class="dot" aria-hidden="true"></i>Run it free on your own machine</strong>
<span class="seg" role="tablist" aria-label="Operating system"><button type="button" role="tab" data-os="mac" aria-selected="true">macOS</button><button type="button" role="tab" data-os="windows" aria-selected="false">Windows</button><button type="button" role="tab" data-os="linux" aria-selected="false">Linux</button></span></div>
<div class="pill"><code id="cmd">${INSTALL}</code>${copyKey("cmd")}</div>
<p class="note" id="open">Open Terminal, paste, press Enter.</p>
<p class="note">Needs Git and Node 24.15+ (or Node 26). If it says npm is not found, install Node from <a href="https://nodejs.org">nodejs.org</a> first.</p>
<p class="cloud">Forge Cloud is in private beta; testers get an invite link.</p>
</div><div>${demo}</div></section>`;

const main = `${hero}
<ul class="wrap chips"><li>Open source</li><li>Local-first</li><li>Any harness (CLI + MCP)</li><li>Free on your own devices</li></ul>
<section class="wrap sec"><h2 class="h-lg">From install to merge</h2>${chapters.map(([title, text, lines], index) => `<article class="chapter"><span class="no">0${index + 1}</span><div><h3 class="chapter-t">${title}</h3><p>${text}</p>${block(`c${index + 1}`, [...lines])}</div></article>`).join("")}</section>
<section class="wrap sec"><div class="split"><div><h3>What Forge is</h3>${list(is)}</div><div><h3>What Forge is not</h3>${list(isnt, "isnt")}</div></div></section>`;

const footer = `<footer class="wrap foot"><span>open source · MIT</span><a href="${REPOSITORY}">github.com/harshanandak/forge</a></footer>`;

export const landing = () =>
  page({
    title: "Forge: many agents, zero collisions",
    description:
      "Forge is a local-first work ledger for coding agents: claims, checks and merge gates, free on your own machine.",
    main,
    footer,
  });

const RETRYABLE = new Set([
  "invite_busy",
  "rate_limited",
  "sign_in_unavailable",
]);
const REASON =
  "My Forge Cloud invite link did not work. It may be used, expired or not for my account. Could you send me a new one?";
const RETRY_REASON =
  "My Forge Cloud invite link did not work because the project was busy. Could you try again in a minute or send me a new one?";
export const uninvited = (reason = "invite_refused") => {
  const retry = RETRYABLE.has(reason);
  return page({
    title: "Invite link not working · Forge",
    description: "This Forge Cloud invite link cannot be used.",
    main: `<section class="wrap calm"><h1 class="h-lg">This invite link did not work</h1><p class="lede">${retry ? "The project is busy right now. Nothing is wrong with your link; try again in a minute." : "The link is used, expired or not for this account."}</p><p class="note">Ask the person who invited you for a new link and include this machine reason:</p><div class="pill"><code id="reason" class="result">${esc(reason)}</code>${copyKey("reason")}</div><p class="note">${esc(retry ? RETRY_REASON : REASON)}</p></section>`,
  });
};
