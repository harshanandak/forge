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
function writeKeys(tool: string) {
  if (/^(write_file|create_directory)$/.test(tool)) return ["path"];
  if (tool === "write_pdf") return ["path", "outputPath"];
  if (tool === "move_file") return ["destination"];
  if (tool === "edit_block") return ["file_path"];
  return [];
}
const autorunFiles = new Set(
  ".bashrc .bash_profile .bash_login .bash_logout .profile .zshrc .zshenv .zprofile .zlogin .zlogout .inputrc .cshrc .tcshrc .kshrc .login .logout .xinitrc .xsession .xprofile .gitconfig".split(
    " ",
  ),
);
const autorunSubpaths =
  ".config/fish|.config/powershell|.config/autostart|.config/systemd/user|.config/environment.d|.config/git|.local/share/systemd/user|.local/share/powershell/modules|documents/windowspowershell|documents/powershell|library/launchagents|library/launchdaemons|microsoft/windows/start menu/programs/startup"
    .split("|")
    .map((entry) => entry.split("/"));
const autorunRootPaths =
  "etc/crontab|etc/anacrontab|etc/cron.d|etc/cron.hourly|etc/cron.daily|etc/cron.weekly|etc/cron.monthly|etc/xdg/autostart|etc/systemd/system|etc/systemd/user|etc/profile|etc/profile.d|etc/bash.bashrc|etc/bashrc|etc/zshrc|etc/zshenv|etc/zprofile|etc/zlogin|etc/zlogout|var/spool/cron|var/at/tabs|usr/lib/cron/tabs"
    .split("|")
    .map((entry) => entry.split("/"));
function hasSubpath(parts: string[], sub: string[]) {
  outer: for (let i = 0; i <= parts.length - sub.length; i++) {
    for (let j = 0; j < sub.length; j++)
      if (parts[i + j] !== sub[j]) continue outer;
    return true;
  }
  return false;
}
function isGitAutorun(parts: string[]) {
  let checked = 0;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!parts[i]!.endsWith(".git")) continue;
    let j = i + 1;
    while (
      j + 1 < parts.length &&
      (parts[j] === "modules" || parts[j] === "worktrees")
    ) {
      if (j < checked) break;
      j += 2;
    }
    if (j > checked) checked = j;
    const leaf = parts[j];
    if (leaf === "hooks" || leaf === "config" || leaf === "config.worktree")
      return true;
  }
  return false;
}
function isAutorunPath(target: string) {
  const rooted = /^(?:[a-z]:)?\//i.test(target);
  const parts = target
    .replace(/^(?:[a-z]:)?\//i, "")
    .split("/")
    .filter(Boolean)
    .map((part) => part.toLowerCase());
  return (
    parts.some((part) => autorunFiles.has(part)) ||
    autorunSubpaths.some((sub) => hasSubpath(parts, sub)) ||
    (rooted &&
      autorunRootPaths.some(
        (sub) =>
          parts.length >= sub.length && sub.every((s, i) => parts[i] === s),
      )) ||
    isGitAutorun(parts)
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
function normalize(raw: string, c: ToolCall) {
  const win = c.platform === "win32";
  const home =
    /^(?:~|\$(?:\{?(?:env:)?(?:home|userprofile)\}?)|%(?:home|userprofile)%)(?=\/|$)/i;
  const path = raw.replaceAll("\\", "/").replace(/^\/\/[?.]\//, "");
  let value = path.replace(home, () => c.homeDir.replaceAll("\\", "/"));
  if (win || c.platform === "darwin") value = value.toLowerCase();
  const root = value.match(win ? /^(?:[a-z]:)?\// : /^\//)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of value.slice(root.length).split("/")) {
    if (part === "..") {
      if (parts.length && parts.at(-1) !== "..") parts.pop();
      else if (!root) parts.push(part);
    } else if (part && part !== ".") parts.push(part);
  }
  const clean = (part: string, i: number) => {
    if (part === "..") return part;
    const start = !root && !i && /^[a-z]:/i.test(part) ? 2 : 0;
    const colon = part.indexOf(":", start);
    return trimSuffix(colon < 0 ? part : part.slice(0, colon), ". ");
  };
  return root + (win ? parts.map(clean).filter(Boolean) : parts).join("/");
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
    const writes = new Set(writeKeys(tool));
    const entries = keys.flatMap((k) => {
      const value = a[k];
      return (Array.isArray(value) ? value : [value]).map((file: unknown) => ({
        file,
        write: writes.has(k),
      }));
    });
    if (tool === "write_pdf")
      for (const file of pdfSources(a.content))
        entries.push({ file, write: false });
    for (const { file, write } of entries) {
      if (typeof file !== "string") continue;
      files.push(file);
      const p = norm(file);
      if (within(p, norm(c.forgeDir))) return block("forge-directory");
      const target =
        c.platform === "win32" ? p.replace(/^[a-z]:(?!\/)/i, "") : p;
      if (guard.pathRule(target, c) || privatePath.test(target))
        return block("secret-file");
      if (write && isAutorunPath(target))
        return block(
          "autorun-path",
          "Cannot create a file or folder the system or shell runs automatically.",
        );
      if (p === norm("~/.claude-server-commander/config.json"))
        return block("settings");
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
      : pathPrefixes.some((p) => inputs.some((x) => within(norm(x), norm(p))));
    if (match) {
      decision = { result, rule: "user-" + (i + 1), message: clean(message) };
      if (result === "block") break;
    }
  }
  return decision;
}
