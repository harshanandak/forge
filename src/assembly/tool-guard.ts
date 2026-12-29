import { commandRule, pathRule } from "#guard-rules";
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
  const path = raw.replaceAll("\\", "/").replace(/^\/\/\?\//, "");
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
function* tokenize(text: string, escape: string, literal = false) {
  let words: string[] = [],
    word: string | undefined,
    quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === escape && quote !== "'" && i + 1 < text.length) {
      i++;
      if (!literal || !quote) word = (word ?? "") + text[i];
    } else if (quote) {
      if (ch === quote) quote = "";
      else if (!literal) word = (word ?? "") + ch;
    } else if (ch === '"' || (ch === "'" && (literal || escape !== "^"))) {
      quote = ch;
      if (!literal) word ??= "";
    } else if (/[\s;&|()<>]/.test(ch)) {
      if (word !== undefined) words.push(word);
      word = undefined;
      if (/[;&|\n()]/.test(ch) && words.length) {
        yield words;
        words = [];
      }
    } else word = (word ?? "") + ch;
  }
  if (word !== undefined) words.push(word);
  if (words.length) yield words;
}
function gitRule(words: string[]) {
  let i = 0;
  while (/^(?:\w+=|(?:sudo|env|command|exec)$)/.test(words[i] ?? "")) {
    i++;
    while (words[i]?.startsWith("-")) i += /^-(u|g|C)$/.test(words[i]!) ? 2 : 1;
  }
  const cmd = executable(words[i] ?? "");
  const end = /^(export|set|setx)$/.test(cmd) ? undefined : i + 1;
  if (words.slice(0, end).some(disablesHooks)) return "hooks";
  if (cmd === "setx" && disablesHooks(words.slice(i + 1, i + 3).join("=")))
    return "hooks";
  if (cmd !== "git") return;
  const pair =
    /^(-[Cc]|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)$/;
  const paired =
    /^--(message|file|grep|author|date|template|reuse-message|reedit-message|push-option|receive-pack|exec|repo|type|default)$/;
  const [flags, args]: [string[], string[]] = [[], []];
  let sub = "";
  while (++i < words.length) {
    const w = words[i]!;
    if (w === "--") {
      args.push(...words.slice(i + 1));
      break;
    }
    if (!sub && !w.startsWith("-")) sub = w;
    else if (!sub) {
      const inline = w.replace(/^(-c|--config-env=)/, "");
      const v = pair.test(w) ? words[++i] : inline;
      const config = /^(-c|--config-env)/.test(w);
      if (config && /^core\.hookspath=/i.test(v ?? "")) return "hooks";
    } else if (!w.startsWith("-")) args.push(w);
    else if (paired.test(w)) i++;
    else if (w.startsWith("--")) flags.push(w);
    else {
      const takes = sub === "push" ? /o/ : sub === "commit" ? /[mFCct]/ : /f/;
      const at = w.search(takes);
      flags.push(at < 0 ? w : w.slice(0, at));
      if (at === w.length - 1) i++;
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
const [posix, ps, cmdEscape] = ["\\", "`", "^"] as const;
const advice: Record<string, string> = {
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
  return { result: "block", rule, message: rule + ": " + advice[rule] };
}
type PdfSource = { sourcePdfPath?: unknown };
function pdfSources(content: unknown) {
  if (typeof content === "string" && content.trimStart().startsWith("[")) {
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
    const list = Object.hasOwn(r, "words") ? r.words : r.pathPrefixes;
    if (!Array.isArray(list) || !list.length || list.length > 20)
      fail("expected 1-20 entries");
    else if (!Array.from(list as unknown[]).every(short))
      fail("expected strings of 1-256 characters");
  }
  return value as UserRule[];
}
function executable(s: string) {
  const name = s.toLowerCase().split(/[\\/]/).at(-1)!;
  return name.replace(/\.exe$/, "");
}
function shellEscape(cmd: string) {
  if (/^(pwsh|powershell)$/.test(cmd)) return ps;
  if (cmd === "cmd") return cmdEscape;
  return /^(sh|bash|dash|zsh)$/.test(cmd) ? posix : "";
}
type Rules = readonly UserRule[];
export function checkCall(c: ToolCall, rules: Rules = []): CallDecision {
  const { tool, arguments: a } = c;
  const norm = (x: string) => normalize(x, c);
  const run = { result: "run" } as const;
  const desktop = c.server === "desktop-commander";
  const shell = desktop && tool === "start_process" && a.shell;
  const known = typeof shell === "string" && shellEscape(executable(shell));
  const defaults = c.platform === "win32" ? [posix, ps, cmdEscape] : [posix];
  const shells = known && known !== posix ? [known] : defaults;
  const [commands, files]: [string[], string[]] = [[], []];
  function inspect(text: string, nested?: string): string | undefined {
    commands.push(text);
    const inherited = desktop && commandRule(text);
    if (inherited) return inherited;
    for (const shell of nested ? [nested] : shells)
      command: for (const words of tokenize(text, shell)) {
        const cmd = executable(words[0]!);
        const args = words.slice(1);
        const git = desktop && gitRule(words);
        if (git) return git;
        const inner = shellEscape(cmd);
        const encoded = /^[-/](?:e|ec|en|enc\w*)$/i;
        if (desktop && inner === ps && args.some((x) => encoded.test(x)))
          return "encoded-command";
        if (inner && !nested) {
          let at = 0;
          if (inner === ps) {
            while (args[at]?.startsWith("-")) {
              const flag = args[at++]!;
              if (/^-f(ile)?$/i.test(flag)) continue command;
              if (/^-(command|c)$/i.test(flag)) break;
              const paired =
                /^-(executionpolicy|ep|windowstyle|inputformat|outputformat|workingdirectory|version)$/i;
              if (paired.test(flag)) at++;
            }
          } else {
            const option = inner === cmdEscape ? /^\/c$/i : /^-[^-]*c/;
            at = args.findIndex((x) => option.test(x)) + 1 || args.length;
          }
          if (at < args.length) {
            const body = inner === posix ? args[at]! : args.slice(at).join(" ");
            const hit = inspect(body, inner);
            if (hit) return hit;
          }
        }
        if (!desktop) continue;
        const lists = /^(dir|ls|gci|get-childitem|gi|get-item)$/;
        if (lists.test(cmd) && args.some((x) => /^env:[\\/*]*$/i.test(x)))
          return "env-dump";
        const reads = /^(cat|type|gc|get-content|more|head|tail|bat|less)$/;
        if (reads.test(cmd) && args.some((x) => pathRule(norm(x))))
          return "secret-file";
        const removes =
          /^(rm|remove-item|ri|rd|rmdir|del|erase|clear-item|cli)$/;
        if (removes.test(cmd)) {
          for (const arg of args) {
            const p = norm(trimSuffix(arg, "*"));
            if (/^(?:[a-z]:)?\/$/i.test(p) || p === norm(c.homeDir))
              return "rm-root";
          }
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
        inspect(value);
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
    const values = pathKeys(tool)?.flatMap((k) => a[k]);
    if (!values) return block("unknown-tool");
    if (tool === "write_pdf")
      for (const x of pdfSources(a.content)) values.push(x);
    for (const file of values) {
      if (typeof file !== "string") continue;
      files.push(file);
      const p = norm(file);
      if (pathRule(p)) return block("secret-file");
      if (within(p, norm(c.forgeDir))) return block("forge-directory");
      if (p === norm("~/.claude-server-commander/config.json"))
        return block("settings");
    }
  }
  const any = desktop ? commands.concat(files) : commands;
  const inputsByField = { command: commands, path: files, any };
  let decision: CallDecision = run;
  for (const [i, r] of rules.entries()) {
    if (r.tool && r.tool !== tool) continue;
    const { field, words, pathPrefixes, result, message } = r;
    const inputs = inputsByField[field];
    const match = words
      ? inputs.some((x) => {
          for (const shell of shells)
            for (const t of tokenize(x, shell, true))
              if (words.every((w) => t.includes(w))) return true;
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
