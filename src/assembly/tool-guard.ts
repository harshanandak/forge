import * as guard from "#guard-rules";
import { disablesHooks } from "../blocks/project/detect-hook-bypass.ts";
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
  return root + parts.join("/");
}
const executable = (word: string) => {
  const base = word.split(/[\\/]/).at(-1)!;
  return base.toLowerCase().replace(/\.exe$/, "");
};
const removes = /^(rm|remove-item|ri|rd|rmdir|del|erase|clear-item|cli)$/;
const known =
  /^(powershell|pwsh|dir|ls|gci|get-childitem|gi|get-item|env|printenv|set|export|declare|typeset|echo|printf|convex|heroku|netlify|railway|doppler|rm|remove-item|ri|rd|rmdir|del|erase|clear-item|cli)$/;
function gitRule(words: string[], i: number) {
  const pair =
    /^(-[Cc]|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)$/;
  const paired =
    /^--(message|file|grep|author|date|template|reuse-message|reedit-message|push-option|receive-pack|exec|repo|type|default)$/;
  const [flags, args]: [string[], string[]] = [[], []];
  let sub = "";
  while (++i < words.length) {
    const w = words[i]!;
    if (w === "--") {
      for (const arg of words.slice(i + 1)) args.push(arg);
      break;
    }
    if (!sub && !w.startsWith("-")) sub = w.toLowerCase();
    else if (!sub) {
      const inline = w.replace(/^(-c|--config-env=)/, "");
      const v = pair.test(w) ? words[++i] : inline;
      const config = /^(-c|--config-env)/.test(w);
      if (config && /^core\.hookspath=/i.test(v ?? "")) return "hooks";
    } else if (!w.startsWith("-")) args.push(w);
    else if (paired.test(w)) i++;
    else if (w.startsWith("--")) flags.push(w);
    else {
      const takes = sub === "push" ? /o/ : sub === "commit" ? /[SmFCctu]/ : /f/;
      const at = w.search(takes);
      flags.push(at < 0 ? w : w.slice(0, at));
      if (at === w.length - 1 && !/[Su]$/.test(w)) i++;
    }
  }
  const has = (re: RegExp) => flags.some((x) => re.test(x));
  const hooks = /^(commit|push|merge|am|rebase|cherry-pick|pull|send-email)$/;
  if (sub === "commit" && has(/^-[^-]*n/)) return "hooks";
  if (hooks.test(sub) && has(/^--no-(verify|hooks)$/)) return "hooks";
  if (sub === "config" && !has(/^--(get|list)/)) {
    if (args[0] === "set") args.shift();
    if (args.length > 1 && /^core\.hookspath$/i.test(args[0]!)) return "hooks";
  }
  const force = has(/^(-[^-]*f|--force(?:-with-lease)?(?:=|$))/);
  if (sub === "push" && (force || args.some((x) => /^\+./.test(x))))
    return "force-push";
}
const advice: Record<string, string> = {
  "too-complex": "Split the command into shorter steps.",
  "too-deep": "Use at most eight levels of arguments.",
  "force-push": "Fetch and reconcile changes before pushing.",
  hooks: "Run Git with hooks enabled.",
  "encoded-command": "Send plain command text.",
  "unknown-tool": "Choose a supported tool.",
  settings: "Change settings locally on the device.",
  "secret-file": "Use a redacted copy of the file.",
  "secret-variable": "Check whether the variable is set without printing it.",
  "provider-env": "Inspect provider settings locally.",
  "env-dump": "Request one non-sensitive variable.",
  "rm-root": "Delete a specific subfolder outside the root or home folder.",
  "forge-directory": "Use Forge commands to manage its folder.",
  "invalid-command": "Supply the command as a string.",
};
function block(rule: string): CallDecision {
  return {
    result: "block",
    rule,
    message: `${rule}: ${advice[rule]} Even mentions of dangerous commands or secret files are blocked, so pass them in a file.`,
  };
}
type PdfSource = { sourcePdfPath?: unknown };
function pdfSources(content: unknown) {
  try {
    if (typeof content === "string") content = JSON.parse(content);
  } catch {
    return [];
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
export function checkCall(c: ToolCall, rules: Rules = []): CallDecision {
  const { tool, arguments: a } = c;
  const norm = (x: string) => normalize(x, c);
  const run = { result: "run" } as const;
  const desktop = c.server === "desktop-commander";
  const [commands, files]: [string[], string[]] = [[], []];
  const home = norm(c.homeDir);
  function inspect(text: string) {
    commands.push(text);
    const raw = guard.commandRule(text);
    if (raw) return raw;
    const flat = text.replace(/[\\^\x60]\r?\n/g, "").replaceAll("\\", "/");
    let budget = 2000000;
    for (const tokens of guard.segments(flat)) {
      const words = tokens.map((t) => t.text);
      const i = words.findIndex((w) => executable(w) === "git");
      if (i >= 0) {
        const hit = gitRule(words, i);
        if (hit) return hit;
      }
    }
    for (const match of flat.matchAll(/\b\w+\s*=\s*["']?[^\s"';|&(){}<>,]+/gi))
      if (disablesHooks(match[0].replace(/[\s"']/g, ""))) return "hooks";
    for (const piece of flat.split(/["';|&(){}<>,\r\n]/)) {
      const words = piece.match(/\S+/g) ?? [];
      for (const [i, w] of words.entries()) {
        if (guard.pathRule(norm(w))) return "secret-file";
        const cmd = executable(w);
        if (
          disablesHooks(w) ||
          (cmd === "setx" && disablesHooks(words.slice(i + 1, i + 3).join("=")))
        )
          return "hooks";
        if ((cmd === "git" || known.test(cmd)) && (budget -= piece.length) < 0)
          return "too-complex";
        if (cmd === "git") {
          const hit = gitRule(words, i);
          if (hit) return hit;
        }
        if (!known.test(cmd)) continue;
        const args = words.slice(i + 1);
        if (/^(powershell|pwsh)$/.test(cmd)) {
          for (const flag of args) {
            if (/^[-/](command|c|file|f)(:|$)/i.test(flag)) break;
            if (
              /^[-/]./.test(flag) &&
              "encodedcommand".startsWith(
                flag.slice(1).split(":")[0]!.toLowerCase(),
              )
            )
              return "encoded-command";
          }
        }
        if (
          /^(dir|ls|gci|get-childitem|gi|get-item)$/.test(cmd) &&
          args.some((x) => /^env:[/*]*$/i.test(x))
        )
          return "env-dump";
        if (
          removes.test(cmd) &&
          args.some((x) => {
            const p = norm(trimSuffix(x.replace(/\*\.\*$/, ""), "*"));
            return x === "*" || /^(?:[a-z]:)?\/$/i.test(p) || p === home;
          })
        )
          return "rm-root";
        const hit = guard.check(
          [cmd, ...args].map((text) => ({ text, expanded: text })),
        );
        if (hit) return hit;
      }
    }
  }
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
    const hit = inspect(text);
    if (hit) return block(hit);
  } else if (!other.has(tool)) {
    let values = pathKeys(tool)?.flatMap((k) => a[k]);
    if (!values) return block("unknown-tool");
    if (tool === "write_pdf") values = values.concat(pdfSources(a.content));
    for (const file of values) {
      if (typeof file !== "string") continue;
      files.push(file);
      const p = norm(file);
      if (guard.pathRule(p)) return block("secret-file");
      if (within(p, norm(c.forgeDir))) return block("forge-directory");
      if (p === norm("~/.claude-server-commander/config.json"))
        return block("settings");
    }
  }
  const any = desktop ? commands.concat(files) : commands;
  let decision: CallDecision = run;
  for (const [i, r] of rules.entries()) {
    if (r.tool && r.tool !== tool) continue;
    const { field, words, pathPrefixes, result, message } = r;
    const inputs = { command: commands, path: files, any }[field];
    const match = words
      ? inputs.some((x) => {
          const segments = guard.segments(x);
          for (const tokens of segments.slice()) {
            const values = tokens.map((t) => t.text);
            const at = values.findIndex((v) =>
              /^(-[a-z]*c|-command|\/[ck])$/i.test(v),
            );
            if (at < 0) continue;
            const body = values.slice(at + 1);
            if (body[1] === "--") body.length = 1;
            for (const segment of guard.segments(body.join(" ")))
              segments.push(segment);
          }
          for (const tokens of segments) {
            const bare = tokens
              .filter((t) => t.text === t.expanded)
              .map((t) => t.text);
            if (
              words.every(
                (w) =>
                  bare.includes(w) || bare.some((v) => executable(v) === w),
              )
            )
              return true;
          }
          return false;
        })
      : pathPrefixes.some((p) => inputs.some((x) => within(norm(x), norm(p))));
    if (match) {
      decision = { result, rule: "user-" + (i + 1), message: clean(message) };
      if (result === "block") break;
    }
  }
  return decision;
}
