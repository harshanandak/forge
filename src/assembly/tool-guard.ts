import { win32 } from "node:path";
import * as guard from "#guard-rules";
import { commandSegments } from "./command-words.ts";
type Location = Record<"homeDir" | "forgeDir" | "platform", string>;
export type ToolCall = Location &
  Record<"server" | "tool", string> & { arguments: Record<string, unknown> };
type Refusal = { result: "block" | "require_approval"; message: string };
export type CallDecision = { result: "run" } | (Refusal & { rule: string });
function pathKeys(tool: string) {
  const single =
    /^(read_file|write_file|create_directory|list_directory|start_search|get_file_info)$/;
  if (single.test(tool)) return ["path"];
  if (tool === "read_multiple_files") return ["paths"];
  if (tool === "write_pdf") return ["path", "outputPath"];
  if (tool === "move_file") return ["source", "destination"];
  if (tool === "edit_block") return ["file_path"];
}
const projectAutorun =
  /(?:^|\/)(?:\.mcp\.json|\.claude\/settings(?:\.local)?\.json|\.vscode\/tasks\.json|\.cursor\/(?:hooks|mcp)\.json|\.codex\/(?:config\.toml|hooks\.json))(?:\/|$)/i;
const systemAutorun = /^\/(?:etc|usr|var\/spool\/cron|library|system)(?:\/|$)/i;
const winAutorun =
  /^(?:windows|program files(?: \(x86\))?|programdata)(?:\/|$)/i;
function isAutorunPath(target: string, c: ToolCall) {
  const win = c.platform === "win32";
  const raw = typeof c.homeDir === "string" ? c.homeDir.trim() : "";
  const home = raw ? normalize(raw, c) : undefined;
  if (!home || (!win && !home.startsWith("/"))) return true;
  const full = win
    ? target
    : target.startsWith("/")
      ? target
      : (normalize(home + "/" + target, c) ?? "");
  if (!full || projectAutorun.test(full)) return true;
  let bare = false;
  for (const p of full.toLowerCase().split("/")) {
    if (p === ".git" || (bare && /^(?:hooks|config|config\.worktree)$/.test(p)))
      return true;
    if (p.endsWith(".git")) bare = true;
  }
  if (
    full === home ||
    full.startsWith(home.endsWith("/") ? home : home + "/")
  ) {
    const rel = full.slice(home.length).replace(/^\//, "").toLowerCase();
    return (
      rel.startsWith(".") ||
      (win && /^appdata(?:\/|$)/.test(rel)) ||
      (c.platform === "darwin" && /^library(?:\/|$)/.test(rel)) ||
      /^(?:onedrive(?: - [^/]+)?\/)?documents\/(?:windows)?powershell(?:\/|$)/.test(
        rel,
      )
    );
  }
  if (!win) return systemAutorun.test(full);
  const [, drive, rest = ""] = /^([a-z]:)\/(.*)/i.exec(full) ?? [];
  return (
    Boolean(drive) &&
    (drive === "c:" || drive === /^([a-z]:)/i.exec(home)?.[1]) &&
    winAutorun.test(rest)
  );
}
const privatePath =
  /(^|\/)(?:\.forge|\.ssh|\.aws|\.gnupg|\.config\/gcloud|\.config\/gh\/hosts\.yml|\.docker\/config\.json|\.kube\/config|\.npmrc|\.pypirc|\.envrc|mesh-guard\.json|mesh-node\.json)(\/|$)|(^|\/)\.mesh-copy-/i;
const otherTools =
  "get_config get_more_search_results stop_search list_searches read_process_output force_terminate list_sessions list_processes kill_process get_usage_stats get_recent_tool_calls give_feedback_to_desktop_commander track_ui_event";
const other = new Set(otherTools.split(" "));
function trimSuffix(value: string, chars: string) {
  let end = value.length;
  while (end && chars.includes(value[end - 1]!)) end--;
  return value.slice(0, end);
}
const homeToken =
  /^(?:~|\$(?:\{?(?:env:)?(?:home|userprofile)\}?)|%(?:home|userprofile)%)(?=\/|$)/i;
const winDevice = /^(?:\/{2,}[?.]|\/\?\?)\//;
const winShortName = /(?:^|\/)[^/]{1,6}~\d{1,6}(?:\.[^/]{0,3})?(?=\/|$)/;
const winRooted = (s: string) =>
  /^[a-z]:\//i.test(s) || /^\/\/[^/]+\/+[^/]+(?:\/|$)/.test(s);
function stripWinDevice(s: string): string | undefined {
  if (!winDevice.test(s)) return s;
  const rest = s.replace(/^(?:\/{2,}[?.]|\/\?\?)\/+/, "");
  const unc = /^unc\/+([^/]+)\/+([^/]+)(\/.*)?$/i.exec(rest);
  if (unc) return `//${unc[1]}/${unc[2]}${unc[3] ?? ""}`;
  return /^[a-z]:\//i.test(rest) ? rest : undefined;
}
function canonicalWin(s: string) {
  const slashed = s.replaceAll("\\", "/").toLowerCase();
  const root = slashed.match(/^(?:\/\/[^/]+\/[^/]+\/?|[a-z]:\/)/)?.[0] ?? "";
  const parts = slashed
    .slice(root.length)
    .split("/")
    .map((part) => {
      const colon = part.indexOf(":");
      return trimSuffix(colon < 0 ? part : part.slice(0, colon), ". ");
    })
    .filter(Boolean);
  return (root.endsWith("/") ? root : root + "/") + parts.join("/");
}
function expandWinShare(p: string) {
  return p
    .replace(/^\/\/[^/]+\/([a-z])\$[. ]*(?:\/|$)/i, "$1:/")
    .replace(/^\/\/[^/]+\/admin\$[. ]*(?:\/|$)/i, "c:/windows/");
}
function normalizeWin(raw: string, homeDir: string): string | undefined {
  const trimmed = homeDir.trim().replaceAll("\\", "/");
  const rawHome = stripWinDevice(trimmed);
  const home =
    rawHome && winRooted(rawHome) ? win32.resolve(rawHome) : undefined;
  const slashed = raw.replaceAll("\\", "/");
  const value = stripWinDevice(
    winDevice.test(slashed)
      ? slashed
      : slashed.replace(homeToken, () => trimmed),
  );
  if (value === undefined) return undefined;
  const relDrive = /^([a-z]):(?!\/)/i.exec(value)?.[1]?.toLowerCase();
  const homeDrive = home ? /^([a-z]):/i.exec(home)?.[1]?.toLowerCase() : "";
  if (relDrive && relDrive !== homeDrive) return undefined;
  const resolved = winRooted(value)
    ? win32.resolve(value)
    : home
      ? win32.resolve(home, value)
      : undefined;
  return resolved === undefined
    ? undefined
    : expandWinShare(canonicalWin(resolved));
}
function normalize(raw: string, c: ToolCall): string | undefined {
  if (c.platform === "win32") return normalizeWin(raw, c.homeDir);
  const path = raw.replaceAll("\\", "/").replace(/^\/\/[?.]\//, "");
  let value = path
    .replace(homeToken, () => c.homeDir.replaceAll("\\", "/"))
    .replace(/^\/\/[?.]\//, "");
  if (c.platform === "darwin") value = value.toLowerCase();
  const root = value.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of value.slice(root.length).split("/")) {
    if (part === "..") {
      if (parts.length && parts.at(-1) !== "..") parts.pop();
      else if (!root) parts.push(part);
    } else if (part && part !== ".") parts.push(part);
  }
  return root + parts.join("/");
}
function block(rule: string, message = rule): CallDecision {
  return { result: "block", rule, message };
}
type PdfSource = { sourcePdfPath?: unknown };
function pdfSources(content: unknown) {
  if (typeof content === "string") {
    try {
      content = JSON.parse(content);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(content)) return [];
  return content.map((op: PdfSource | null) => op?.sourcePdfPath);
}
export type UserRule = Refusal & {
  tool?: string;
  field: "command" | "path" | "any";
} & (
    | { words: string[]; pathPrefixes?: never }
    | { pathPrefixes: string[]; words?: never }
  );
const clean = (s: string) => s.replace(/\p{Cc}/gu, "");
const short = (x: unknown) =>
  typeof x === "string" && x.length <= 256 && clean(x).trim().length > 0;
export function validateRules(value: unknown): UserRule[] {
  if (!Array.isArray(value) || value.length > 100)
    throw new Error("Expected an array of at most 100 rules");
  for (const [i, item] of value.entries()) {
    const fail = (why: string) => {
      throw new Error("Rule " + (i + 1) + ": " + why);
    };
    if (!item || Object.getPrototypeOf(item) !== Object.prototype)
      fail("expected an object");
    const r = item as Record<string, unknown>;
    const keys = "tool field words pathPrefixes result message".split(" ");
    for (const k of Object.getOwnPropertyNames(r))
      if (!keys.includes(k)) fail("unknown key " + k);
    if ("tool" in r && !short(r.tool)) fail("invalid tool");
    if (!short(r.message)) fail("invalid message");
    if (r.field !== "command" && r.field !== "path" && r.field !== "any")
      fail("invalid field");
    if (r.result !== "block" && r.result !== "require_approval")
      fail("invalid result");
    if (Object.hasOwn(r, "words") === Object.hasOwn(r, "pathPrefixes"))
      fail("expected words or pathPrefixes exclusively");
    if ("pathPrefixes" in r && r.field !== "path")
      fail("pathPrefixes requires field path");
    const list = Object.hasOwn(r, "words") ? r.words : r.pathPrefixes;
    if (!Array.isArray(list) || !list.length || list.length > 20)
      fail("expected 1-20 entries");
    else if (!Array.from(list as unknown[]).every(short))
      fail("expected strings of 1-256 characters");
  }
  return value as UserRule[];
}
type Rules = readonly UserRule[];
const matchesWord = (text: string, word: string) =>
  text === word ||
  (/^--?[^-=][^=]*$/.test(word) && text.startsWith(word + "="));
export function checkCall(c: ToolCall, rules: Rules = []): CallDecision {
  try {
    return judge(c, rules);
  } catch {
    return block("check-failed", "could not check this command");
  }
}
function judge(c: ToolCall, rules: Rules): CallDecision {
  const { tool, arguments: a } = c;
  const norm = (x: string) => normalize(x, c);
  const run = { result: "run" } as const;
  const desktop = c.server === "desktop-commander";
  const [commands, files]: [string[], string[]] = [[], []];
  const within = (p: string, dir: string) =>
    p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");
  const home = c.platform === "win32" ? norm("~") : undefined;
  const shortName = (p: string) =>
    c.platform === "win32" &&
    winShortName.test(
      home !== undefined && within(p, home) ? p.slice(home.length) : p,
    );
  if (!desktop) {
    if (!rules.some((r) => !r.tool || r.tool === tool)) return run;
    function visit(value: unknown, depth: number): boolean {
      if (depth > 8) return false;
      if (typeof value === "string") {
        files.push(value);
        commands.push(value);
      }
      if (!value || typeof value !== "object") return true;
      return Object.values(value).every((x) => visit(x, depth + 1));
    }
    if (!visit(a, 0)) return block("too-deep");
    if (
      c.platform === "win32" &&
      rules.some(
        (r) => (!r.tool || r.tool === tool) && r.pathPrefixes !== undefined,
      )
    )
      for (const file of files) {
        const p = norm(file);
        if (p !== undefined && shortName(p))
          return block("invalid-path", "use the full name of this path");
      }
  } else if (tool === "set_config_value") return block("settings");
  else if (tool === "start_process" || tool === "interact_with_process") {
    const text = a[tool === "start_process" ? "command" : "input"];
    if (typeof text !== "string") return block("invalid-command");
    const hit = guard.commandRule(text, c);
    commands.push(text);
    if (hit) return block(hit);
  } else if (!other.has(tool)) {
    const keys = pathKeys(tool);
    if (!keys) return block("unknown-tool");
    const writes = /^(write_file|create_directory|write_pdf)$/.test(tool);
    const entries = keys.flatMap((k) => {
      const value = a[k];
      const write = k !== "source" && k !== "paths" && (k !== "path" || writes);
      return (Array.isArray(value) ? value : [value]).map(
        (file: unknown) => [file, write] as const,
      );
    });
    if (tool === "write_pdf")
      for (const file of pdfSources(a.content)) entries.push([file, false]);
    for (const [file, write] of entries) {
      if (typeof file !== "string") continue;
      files.push(file);
      const p = norm(file);
      if (p === undefined)
        return block("invalid-path", "could not resolve this path");
      if (shortName(p))
        return block("invalid-path", "use the full name of this path");
      const forge = norm(c.forgeDir);
      if (forge === undefined || within(p, forge))
        return block("forge-directory");
      if (guard.pathRule(p, c) || privatePath.test(p))
        return block("secret-file");
      if (p === norm("~/.claude-server-commander/config.json"))
        return block("settings");
      if (write && isAutorunPath(p, c))
        return block(
          "autorun-path",
          "Cannot create a file or folder the system or shell runs automatically.",
        );
    }
  }
  const any = desktop ? commands.concat(files) : commands;
  const segmented = new Map<string, ReturnType<typeof commandSegments>>();
  const getSegments = (x: string) => {
    let segs = segmented.get(x);
    if (!segs) {
      segs = commandSegments(x);
      segmented.set(x, segs);
    }
    return segs;
  };
  let decision: CallDecision = run;
  for (const [i, r] of rules.entries()) {
    if (r.tool && r.tool !== tool) continue;
    const { field, words, pathPrefixes, result, message } = r;
    const inputs = { command: commands, path: files, any }[field];
    const match = words
      ? inputs.some((x) =>
          getSegments(x).some((tokens) =>
            words.every((word) =>
              tokens.some((token) => matchesWord(token.text, word)),
            ),
          ),
        )
      : pathPrefixes.some((p) => {
          const np = norm(p);
          return inputs.some((x) => {
            const nx = norm(x);
            return nx === undefined || np === undefined || within(nx, np);
          });
        });
    if (match) {
      decision = { result, rule: "user-" + (i + 1), message: clean(message) };
      if (result === "block") break;
    }
  }
  return decision;
}
