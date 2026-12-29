import { commandRule, pathRule } from "#guard-rules";
import { disablesHooks } from "../blocks/project/detect-hook-bypass.ts";

export type ToolCall = {
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
  homeDir: string;
  forgeDir: string;
  platform: string;
};
export type CallDecision =
  | { result: "run" }
  | { result: "block" | "require_approval"; rule: string; message: string };
const paths: Record<string, string[]> = {
  read_file: ["path"],
  read_multiple_files: ["paths"],
  write_file: ["path"],
  write_pdf: ["path", "outputPath"],
  create_directory: ["path"],
  list_directory: ["path"],
  move_file: ["source", "destination"],
  start_search: ["path"],
  get_file_info: ["path"],
  edit_block: ["file_path"],
};
const other = new Set(
  `get_config get_more_search_results stop_search list_searches read_process_output force_terminate list_sessions list_processes kill_process get_usage_stats get_recent_tool_calls give_feedback_to_desktop_commander track_ui_event`.split(
    " ",
  ),
);
function normalize(raw: string, c: ToolCall) {
  const win = c.platform === "win32";
  let value = raw
    .replaceAll("\\", "/")
    .replace(/^\/\/\?\//, "")
    .replace(
      /^(?:~|\$(?:\{?(?:env:)?(?:home|userprofile)\}?)|%(?:home|userprofile)%)(?=\/|$)/i,
      () => c.homeDir.replaceAll("\\", "/"),
    );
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
    if (win) {
      let end = part.length;
      while (end && /[. ]/.test(part[end - 1]!)) end--;
      part = part.slice(0, end);
    }
    if (part && part !== ".") parts.push(part);
  }
  return root + parts.join("/");
}
function* tokenize(text: string, escape: string, literal = false) {
  let words: string[] = [],
    word = "",
    quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === escape && quote !== "'" && i + 1 < text.length) {
      i++;
      if (!literal || !quote) word += text[i];
    } else if (quote) {
      if (ch === quote) quote = "";
      else if (!literal) word += ch;
    } else if (ch === '"' || (ch === "'" && (literal || escape !== "^")))
      quote = ch;
    else if (/[\s;&|()<>]/.test(ch)) {
      if (word) words.push(word);
      word = "";
      if (/[;&|\n()]/.test(ch) && words.length) {
        yield words;
        words = [];
      }
    } else word += ch;
  }
  if (word) words.push(word);
  if (words.length) yield words;
}
function gitRule(words: string[]) {
  if (words.some(disablesHooks)) return "hooks";
  let index = 0;
  while (/^(?:\w+=|(?:sudo|env|command|exec)$)/.test(words[index] ?? ""))
    index++;
  if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(words[index] ?? "")) return;
  const args = words.slice(index + 1);
  const bypass =
    /^(?:--no-verify|--no-hooks|(?:--config-env=)?core\.hookspath(?:=|$))/i;
  if (args.some((x) => bypass.test(x))) return "hooks";
  if (args.includes("commit") && args.includes("-n")) return "hooks";
  const force = /^(?:-[a-zA-Z]*f|--force(?:-with-lease)?(?:=|$)|\+.)/;
  if (args.includes("push") && args.some((x) => force.test(x)))
    return "force-push";
}
const posix = "\\",
  ps = "`",
  cmdEscape = "^";
function inspect(
  text: string,
  c: ToolCall,
  shells: string[],
  commands: string[],
  nested = false,
): string | undefined {
  commands.push(text);
  const desktop = c.server === "desktop-commander";
  const inherited = desktop && commandRule(text);
  if (inherited) return inherited;
  for (const shell of shells)
    for (const words of tokenize(text, shell)) {
      const cmd = executable(words[0]!);
      const args = words.slice(1);
      const git = desktop && gitRule(words);
      if (git) return git;
      const power = /^(pwsh|powershell)$/.test(cmd);
      if (
        desktop &&
        power &&
        args.some((x) => /^[-/](?:e|ec|en|enc\w*)$/i.test(x))
      )
        return "encoded-command";
      const inner = shellEscape(cmd);
      if (inner && !nested) {
        let at = 0;
        if (power) {
          while (args[at]?.startsWith("-")) {
            const flag = args[at++]!;
            if (/^-f(ile)?$/i.test(flag)) {
              at = args.length;
              break;
            }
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
          const body = args.slice(at).join(" ");
          const hit = inspect(body, c, [inner], commands, true);
          if (hit) return hit;
        }
      }
      if (!desktop) continue;
      if (
        /^(dir|ls|gci|get-childitem|gi|get-item)$/.test(cmd) &&
        args.some((x) => /^env:[\\/*]*$/i.test(x))
      )
        return "env-dump";
      if (
        /^(cat|type|gc|get-content|more|head|tail|bat|less)$/.test(cmd) &&
        args.some((x) => pathRule(normalize(x, c)))
      )
        return "secret-file";
      if (/^(rm|remove-item|ri|rd|rmdir|del|erase|clear-item|cli)$/.test(cmd)) {
        for (const arg of args) {
          let end = arg.length;
          while (end && arg[end - 1] === "*") end--;
          const p = normalize(arg.slice(0, end), c);
          if (/^(?:[a-z]:)?\/$/i.test(p) || p === normalize(c.homeDir, c))
            return "rm-root";
        }
      }
    }
}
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
function pdfSources(content: unknown) {
  if (typeof content === "string" && content.trimStart().startsWith("[")) {
    try {
      content = JSON.parse(content);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(content)) return [];
  return content.map(
    (op: { sourcePdfPath?: unknown } | null) => op?.sourcePdfPath,
  );
}
export type UserRule = {
  tool?: string;
  field: "command" | "path" | "any";
  result: "block" | "require_approval";
  message: string;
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
    if (
      !item ||
      typeof item !== "object" ||
      Object.getPrototypeOf(item) !== Object.prototype
    )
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
export function checkCall(
  c: ToolCall,
  rules: readonly UserRule[] = [],
): CallDecision {
  const { tool, arguments: a } = c;
  const desktop = c.server === "desktop-commander";
  const shell =
    desktop && tool === "start_process" && typeof a.shell === "string"
      ? executable(a.shell)
      : "";
  const known = shellEscape(shell);
  const defaults = c.platform === "win32" ? [posix, ps, cmdEscape] : [posix];
  const shells = known && known !== posix ? [known] : defaults;
  const commands: string[] = [],
    files: string[] = [];
  if (!desktop) {
    if (!rules.some((r) => !r.tool || r.tool === tool))
      return { result: "run" };
    function visit(value: unknown, depth: number): boolean {
      if (depth > 8) return false;
      if (typeof value === "string") {
        files.push(value);
        inspect(value, c, shells, commands);
      }
      if (!value || typeof value !== "object") return true;
      return Object.values(value).every((x) => visit(x, depth + 1));
    }
    if (!visit(a, 0)) return block("too-deep");
  } else if (tool === "set_config_value") return block("settings");
  else if (tool === "start_process" || tool === "interact_with_process") {
    const text = a[tool === "start_process" ? "command" : "input"];
    if (typeof text !== "string") return block("invalid-command");
    const hit = inspect(text, c, shells, commands);
    if (hit) return block(hit);
  } else if (!other.has(tool)) {
    if (!Object.hasOwn(paths, tool)) return block("unknown-tool");
    const values = paths[tool]!.map((k) => a[k]).flat();
    if (tool === "write_pdf")
      for (const x of pdfSources(a.content)) values.push(x);
    for (const x of values) if (typeof x === "string") files.push(x);
  }
  const normalized = files.map((x) => normalize(x, c));
  const within = (p: string, dir: string) =>
    p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");
  const forge = normalize(c.forgeDir, c);
  if (desktop)
    for (const p of normalized) {
      if (pathRule(p)) return block("secret-file");
      if (within(p, forge)) return block("forge-directory");
      if (p === normalize("~/.claude-server-commander/config.json", c))
        return block("settings");
    }
  const fields = {
    command: commands,
    path: files,
    any: desktop ? commands.concat(files) : commands,
  };
  let decision: CallDecision = { result: "run" };
  for (const [i, r] of rules.entries()) {
    if (r.tool && r.tool !== tool) continue;
    const { field, words, pathPrefixes, result, message } = r;
    const inputs = fields[field];
    const match = words
      ? inputs.some((x) => {
          for (const s of shells)
            for (const tokens of tokenize(x, s, true))
              if (words.every((w) => tokens.includes(w))) return true;
          return false;
        })
      : pathPrefixes.some((prefix) => {
          const dir = normalize(prefix, c);
          return inputs.some((x) => within(normalize(x, c), dir));
        });
    if (match) {
      decision = { result, rule: "user-" + (i + 1), message: clean(message) };
      if (result === "block") break;
    }
  }
  return decision;
}
