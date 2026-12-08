export const css = `:root {
  color-scheme: dark;
  --canvas: #0a0a0a; --surface-1: #111111; --surface-2: #161616; --surface-3: #1c1c1c;
  --line: rgba(255,255,255,.08); --line-strong: rgba(255,255,255,.12); --line-hover: rgba(255,255,255,.22);
  --text: #f5f5f5; --text-2: #a1a1aa; --text-3: #8a8a93; --faint: #71717a;
  --primary: #f5f5f5; --primary-hover: #e4e4e7; --on-primary: #0a0a0a; --on-primary-2: #3f3f46; --ok: #5bb98c; --warn: #d6a243; --bad: #e5605f; --ok-line: rgba(91,185,140,.45); --bad-line: rgba(229,96,95,.45);
  --sans: "Inter Variable", Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: "Berkeley Mono", "Geist Mono", "JetBrains Mono", ui-monospace, "SF Mono", "Cascadia Mono", "Cascadia Code", Menlo, Consolas, "Liberation Mono", monospace;
}
* { box-sizing: border-box; } html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--canvas); color: var(--text); font: 400 15px/1.6 var(--sans); font-feature-settings: "cv11", "ss01"; -webkit-font-smoothing: antialiased; }
a { color: inherit; text-underline-offset: 3px; text-decoration-color: var(--line-hover); }
a:hover { text-decoration-color: currentColor; }
:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
code, pre, time, .eyebrow, .lane, .mem, .log, .tfoot, .tbar { font-family: var(--mono); font-variant-numeric: tabular-nums; font-variant-ligatures: none; }
.bar { height: 56px; display: flex; align-items: center; border-bottom: 1px solid var(--line); padding-inline: max(32px, calc((100% - 1200px) / 2)); }
.mark { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; letter-spacing: -.02em; text-decoration: none; } .glyph { width: 16px; height: 16px; border-radius: 4px; background: linear-gradient(135deg, var(--text) 50%, var(--text-3) 50%); }
.wrap { position: relative; width: min(100%, 1264px); margin: 0 auto; padding-inline: 32px; }
@media (min-width: 1264px) { .wrap::before, .wrap::after { content: ""; position: absolute; top: 0; bottom: 0; width: 1px; background: var(--line); } .wrap::before { left: 0; } .wrap::after { right: 0; } }
.hero { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 64px; align-items: start; padding-block: 72px 80px; }
.eyebrow { display: flex; align-items: center; gap: 12px; margin: 0 0 24px; font-size: 12px; color: var(--text-3); }
.badge { padding: 2px 6px; border: 1px solid var(--line-strong); border-radius: 4px; color: var(--text); } .display { margin: 0 0 24px; font-size: clamp(42px, 5.6vw, 76px); line-height: .98; font-weight: 750; letter-spacing: -.035em; } .display span { color: var(--text-3); }
.lede { max-width: 52ch; margin: 0 0 32px; font-size: 17px; line-height: 1.6; color: var(--text-2); }
.h-lg, .chapter-t { margin: 0 0 24px; font-weight: 750; letter-spacing: -.035em; }
.h-lg { font-size: clamp(28px, 3.2vw, 40px); line-height: 1.06; } .chapter-t { font-size: clamp(26px, 2.8vw, 36px); line-height: 1.08; }
.head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 16px; margin-bottom: 12px; }
.head strong { display: flex; align-items: center; gap: 8px; font-weight: 600; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--ok); } .dot.bad { background: var(--bad); }
.seg { display: inline-flex; padding: 2px; border: 1px solid var(--line-strong); border-radius: 4px; background: var(--surface-1); }
.seg button { padding: 6px 12px; border: 0; border-radius: 2px; background: none; color: var(--text-2); font: 600 13px var(--sans); cursor: pointer; transition: background 120ms, color 120ms; }
.seg button:hover { color: var(--text); } .seg button[aria-selected="true"], .seg button[aria-pressed="true"] { background: var(--primary); color: var(--on-primary); box-shadow: inset 0 -2px 0 rgba(0,0,0,.24); }
.pill, .block { display: flex; align-items: center; gap: 12px; padding: 8px 8px 8px 16px; background: var(--surface-1); border: 1px solid var(--line-strong); border-radius: 4px; }
.pill code, .block pre { flex: 1; min-width: 0; margin: 0; overflow-x: auto; white-space: pre; font-size: 14px; }
.pill code::before { content: "> "; color: var(--text-3); } .block { align-items: flex-start; max-width: 864px; padding-block: 12px; } .block pre { font-size: 13px; line-height: 1.7; }
.key { padding: 8px 12px; border: 1px solid var(--line-strong); border-radius: 4px; background: var(--surface-3); color: var(--text); font: 600 12px/1 var(--sans); cursor: pointer; box-shadow: inset 0 1px 0 rgba(255,255,255,.05), inset 0 -2px 0 rgba(0,0,0,.45); transition: background 120ms, transform 90ms; }
.key:hover { background: var(--surface-2); border-color: var(--line-hover); } .key:active { transform: translateY(1px); box-shadow: inset 0 1px 0 rgba(0,0,0,.55); transition-duration: 0ms; }
.note, .cap { margin: 12px 0 0; font-size: 13px; color: var(--text-3); } .cloud { margin: 32px 0 0; padding-top: 24px; border-top: 1px solid var(--line); font-size: 13px; color: var(--text-3); }
.term { overflow: hidden; background: var(--surface-1); border: 1px solid var(--line-strong); border-radius: 4px; }
.tbar, .tfoot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; font-size: 12px; color: var(--text-2); }
.tbar { border-bottom: 1px solid var(--line); font-weight: 500; } .tfoot { border-top: 1px solid var(--line); }
.tt, .tfoot span { display: inline-flex; align-items: center; gap: 8px; } .lanes { display: grid; gap: 8px; padding: 16px; }
.lane { display: grid; grid-template-columns: 64px minmax(0, 1fr) 112px 72px; align-items: center; gap: 12px; padding: 8px 12px; border: 1px solid var(--line); border-radius: 4px; font-size: 12px; }
.lane code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-2); } .lane.bad { border-color: var(--bad-line); } .lane.bad .st { color: var(--bad); } .st { text-align: right; color: var(--text-3); }
.meter { height: 8px; position: relative; border-radius: 2px; background: var(--surface-3); -webkit-mask: repeating-linear-gradient(90deg, #000 0 calc(8.333% - 2px), transparent 0 8.333%); mask: repeating-linear-gradient(90deg, #000 0 calc(8.333% - 2px), transparent 0 8.333%); }
.meter::after { content: ""; position: absolute; inset: 0; width: calc(var(--p, 1) * 100%); background: var(--text-2); transition: width 130ms linear; }
.lane.bad .meter::after { background: var(--bad); } .term[data-mode="with"] .meter::after { background: var(--ok); }
.mem { margin: 0 16px 16px; padding: 12px; border: 1px dashed var(--line-strong); border-radius: 4px; font-size: 12px; color: var(--text-3); }
.mem b { margin-right: 8px; color: var(--text-2); font-weight: 600; } .log { margin: 0; padding: 0 16px 16px; list-style: none; font-size: 12px; line-height: 1.8; color: var(--text-2); }
.log li { transition: opacity 120ms; } .log li[data-on="0"] { opacity: 0; }
.log time { color: var(--text-3); } .tag { margin: 0 8px; font-size: 11px; font-weight: 600; }
.tag.bad { color: var(--bad); } .tag.ok { color: var(--ok); } .tag.warn { color: var(--warn); }
.term[data-mode="without"] .wi, .term[data-mode="with"] .wo { display: none; } .chips { display: flex; flex-wrap: wrap; gap: 12px; margin: 0 auto; padding-block: 0 80px; list-style: none; }
.chips li { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border: 1px solid var(--line-strong); border-radius: 4px; font-size: 13px; }
.chips li::before { content: ""; width: 6px; height: 6px; background: var(--text-3); transform: rotate(45deg); } .sec { padding-block: 80px; border-top: 1px solid var(--line); }
.chapter { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 0 32px; padding-block: 32px; border-top: 1px solid var(--line); }
.chapter p { max-width: 60ch; margin: 0 0 20px; color: var(--text-2); } .no { font: 500 13px var(--mono); color: var(--text-3); padding-top: 12px; } .calm { max-width: 928px; padding-block: 96px; }
.split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px; } .split h3 { margin: 0 0 16px; font-size: 24px; font-weight: 600; letter-spacing: -.03em; }
.split ul { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; color: var(--text-2); }
.split li { position: relative; padding-left: 20px; } .split li::before { content: "+"; position: absolute; left: 0; color: var(--ok); } .split .isnt li::before { content: "\\2212"; color: var(--text-3); }
.foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 16px; padding-block: 32px; border-top: 1px solid var(--line); font-size: 13px; color: var(--text-3); }
@media (max-width: 960px) { .hero { grid-template-columns: minmax(0, 1fr); gap: 48px; } .sec { padding-block: 56px; } .split { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 720px) { .wrap, .bar { padding-inline: 16px; } .hero { padding-block: 32px 48px; } .lede { font-size: 16px; } .chapter { grid-template-columns: minmax(0, 1fr); } .no { padding: 0 0 8px; } }
@media (max-width: 560px) { .pill { flex-direction: column; align-items: stretch; padding: 12px; } .seg button, .key { min-height: 44px; } .lane { grid-template-columns: 64px minmax(0, 1fr) auto; row-gap: 8px; } .lane .meter { grid-column: 1 / -1; grid-row: 2; } .lane .st { grid-row: 1; grid-column: 3; } }
@media (hover: none) { .seg button, .key { min-height: 44px; } }
.device { width: min(100% - 32px, 480px); margin: 0 auto; padding-block: 72px 96px; }
.device .h-lg { margin-bottom: 12px; } .device p { margin: 0 0 12px; color: var(--text-2); }
.device .lede { margin-bottom: 24px; }
.device .code-now { margin: 0 0 24px; font-size: 13px; color: var(--text-3); }
.device .code-now code { display: block; margin-top: 8px; font-size: 30px; font-weight: 600; letter-spacing: .1em; color: var(--text); }
.device .fact { margin: 0 0 6px; font-size: 13px; color: var(--text-3); } .device .fact code { color: var(--text-2); }
.device form { display: grid; gap: 12px; margin: 24px 0 0; }
.device .field { display: grid; gap: 8px; font-size: 13px; color: var(--text-2); }
.device .input { height: 40px; padding: 0 12px; border: 1px solid var(--line-strong); border-radius: 4px; background: var(--surface-1); color: var(--text); font: 500 16px var(--mono); letter-spacing: .12em; text-transform: uppercase; }
.device button { height: 40px; border: 1px solid var(--line-strong); border-radius: 4px; background: var(--surface-2); color: var(--text); font: 600 14px var(--sans); cursor: pointer; transition: background 120ms, border-color 120ms; }
.device button:hover { border-color: var(--line-hover); background: var(--surface-3); }
.device button.primary { border-color: var(--primary); background: var(--primary); color: var(--on-primary); }
.device button.primary:hover { border-color: var(--primary-hover); background: var(--primary-hover); }
.device .check { display: flex; align-items: flex-start; gap: 8px; font: 400 13px/1.5 var(--sans); color: var(--text-2); }
.device .check input { margin: 3px 0 0; }
.device code.result { display: inline-block; padding: 4px 8px; border: 1px solid var(--line); border-radius: 4px; font-size: 12px; color: var(--text-3); }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition-duration: .001ms !important; animation-duration: .001ms !important; } }
`;
