export const js = `const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const platform = navigator.platform || "";
const tabs = $$('[role="tab"]');
function pick(name) {
  for (const tab of tabs) tab.setAttribute("aria-selected", String(tab.dataset.os === name));
  const open = $("#open");
  if (open) open.textContent = (name === "windows" ? "Open PowerShell" : "Open Terminal") + ", paste, press Enter.";
}
for (const tab of tabs) tab.addEventListener("click", () => pick(tab.dataset.os));
if (tabs.length) pick(/Win/i.test(platform) ? "windows" : /Linux|X11/i.test(platform) ? "linux" : "mac");
async function copy(button) {
  const target = document.getElementById(button.dataset.copy);
  const label = $("span", button);
  if (!target || !label) return;
  let copied = true;
  try { await navigator.clipboard.writeText(target.textContent.trim()); } catch { copied = false; getSelection()?.selectAllChildren(target); }
  label.textContent = copied ? "Copied" : "Selected";
  setTimeout(() => { label.textContent = "Copy"; }, 1900);
}
for (const button of $$("[data-copy]")) button.addEventListener("click", () => copy(button));
const demo = $("#demo");
const STEPS = 12, HOLD = 20, TICK = 130;
const modes = $$("button[data-mode]", demo || document);
const pause = $("#pause");
const meters = $$(".meter", demo || document);
const lines = $$("li[data-at]", demo || document);
let step = reduced ? STEPS : 0, timer = 0, paused = reduced;
function draw() {
  for (const m of meters) m.style.setProperty("--p", String(Math.min(step, STEPS) / STEPS * Number(m.dataset.max)));
  for (const l of lines) l.dataset.on = Number(l.dataset.at) <= step ? "1" : "0";
}
function advance() { step = step >= STEPS + HOLD ? 0 : step + 1; draw(); }
function run(on) {
  paused = !on;
  clearInterval(timer);
  if (on) timer = setInterval(advance, TICK);
  if (pause) pause.textContent = on ? "Pause" : "Play";
}
function mode(name) {
  if (!demo) return;
  demo.dataset.mode = name;
  for (const m of modes) m.setAttribute("aria-pressed", String(m.dataset.mode === name));
  step = reduced ? STEPS : 0;
  draw();
}
if (demo) {
  for (const m of modes) m.addEventListener("click", () => mode(m.dataset.mode));
  if (pause) pause.addEventListener("click", () => { if (reduced) advance(); else run(paused); });
  draw();
  run(!reduced);
}
addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  const key = e.key.toLowerCase();
  if (key === "c") { const b = $('[data-copy="cmd"]'); if (b) copy(b); }
  if (key === "t" && demo) mode(demo.dataset.mode === "with" ? "without" : "with");
});
`;
