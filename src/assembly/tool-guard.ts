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
  for (let part of value.slice(root.length).split("/")) {
    if (win) part = part.trimEnd();
    if (part === "..") {
      if (parts.length && parts.at(-1) !== "..") parts.pop();
      else if (!root) parts.push(part);
      continue;
    }
    if (win) part = trimSuffix(part, ". ");
    if (part && part !== ".") parts.push(part);
  }
  if (win && parts.length) {
    const last = parts.at(-1)!;
    const start = !root && parts.length === 1 && /^[a-z]:/i.test(last) ? 2 : 0;
    const colon = last.indexOf(":", start);
    if (colon >= 0) {
      const trimmed = trimSuffix(last.slice(0, colon), ". ");
      if (trimmed && trimmed !== ".") parts[parts.length - 1] = trimmed;
      else parts.pop();
    }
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
    let values = pathKeys(tool)?.flatMap((k) => a[k]);
    if (!values) return block("unknown-tool");
    if (tool === "write_pdf") values = values.concat(pdfSources(a.content));
    for (const file of values) {
      if (typeof file !== "string") continue;
      files.push(file);
      const p = norm(file);
      if (within(p, norm(c.forgeDir))) return block("forge-directory");
      if (guard.pathRule(p, c) || privatePath.test(p))
        return block("secret-file");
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
