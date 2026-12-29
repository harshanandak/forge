import { commandRule, pathRule } from "#guard-rules";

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
const other = new Set([
  "get_config",
  "get_more_search_results",
  "stop_search",
  "list_searches",
  "read_process_output",
  "force_terminate",
  "list_sessions",
  "list_processes",
  "kill_process",
  "get_usage_stats",
  "get_recent_tool_calls",
  "give_feedback_to_desktop_commander",
  "track_ui_event",
]);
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
  const root =
    win && /^[a-z]:\//.test(value)
      ? value.slice(0, 3)
      : value.startsWith("/")
        ? "/"
        : "";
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
function* tokenize(text: string, escape: string) {
  let words: string[] = [],
    word = "",
    quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === escape && quote !== "'" && i + 1 < text.length)
      word += text[++i];
    else if (quote) {
      if (ch === quote) quote = "";
      else word += ch;
    } else if (ch === '"' || (ch === "'" && escape !== "^")) quote = ch;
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
  if (
    words.some((x) =>
      /^(?:\$env:)?(?:husky=0|husky_skip_hooks=1|skip=.+)$/i.test(x),
    )
  )
    return "hooks";
  let index = 0;
  while (/^(?:\w+=|(?:sudo|env|command|exec)$)/.test(words[index] ?? ""))
    index++;
  if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(words[index] ?? "")) return;
  const args = words.slice(index + 1);
  if (
    args.some((x) =>
      /^(?:--no-verify|--no-hooks|(?:--config-env=)?core\.hookspath(?:=|$))/i.test(
        x,
      ),
    ) ||
    (args.includes("commit") && args.includes("-n"))
  )
    return "hooks";
  if (
    args.includes("push") &&
    args.some((x) =>
      /^(?:-[a-zA-Z]*f|--force(?:-with-lease)?(?:=|$)|\+.)/.test(x),
    )
  )
    return "force-push";
}
const posix = "\\",
  ps = "`",
  cmdEscape = "^";
function inspect(
  text: string,
  c: ToolCall,
  shells: string[],
  nested = false,
): string | undefined {
  const inherited = commandRule(text);
  if (inherited) return inherited;
  for (const shell of shells)
    for (const words of tokenize(text, shell)) {
      const cmd = words[0]!
        .toLowerCase()
        .split(/[\\/]/)
        .at(-1)!
        .replace(/\.exe$/, "");
      const args = words.slice(1);
      const git = gitRule(words);
      if (git) return git;
      const power = /^(pwsh|powershell)$/.test(cmd);
      if (power && args.some((x) => /^[-/](?:e|ec|en|enc\w*)$/i.test(x)))
        return "encoded-command";
      const inner = power
        ? ps
        : cmd === "cmd"
          ? cmdEscape
          : /^(sh|bash|dash|zsh)$/.test(cmd)
            ? posix
            : "";
      if (inner && !nested) {
        const at = args.findIndex((x) =>
          (power
            ? /^-(command|c)$/i
            : inner === cmdEscape
              ? /^\/c$/i
              : /^-[^-]*c/
          ).test(x),
        );
        if (at >= 0) {
          const hit = inspect(args.slice(at + 1).join(" "), c, [inner], true);
          if (hit) return hit;
        }
      }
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
function block(rule: string): CallDecision {
  return {
    result: "block",
    rule,
    message:
      rule +
      ": Use a non-sensitive workspace file or run the operation manually on the device.",
  };
}
function pdfSources(content: unknown) {
  if (typeof content === "string" && content.trimStart().startsWith("[")) {
    try {
      content = JSON.parse(content);
    } catch {
      return [];
    }
  }
  return Array.isArray(content)
    ? content.map((op: unknown) =>
        op && typeof op === "object" && "sourcePdfPath" in op
          ? op.sourcePdfPath
          : null,
      )
    : [];
}
export function checkCall(c: ToolCall): CallDecision {
  const { tool, arguments: a } = c;
  const run = { result: "run" } as const;
  if (c.server !== "desktop-commander") return run;
  if (tool === "set_config_value") return block("settings");
  if (tool === "start_process" || tool === "interact_with_process") {
    const text = a[tool === "start_process" ? "command" : "input"];
    if (typeof text !== "string") return block("invalid-command");
    const shell =
      tool === "start_process" && typeof a.shell === "string"
        ? a.shell
            .toLowerCase()
            .split(/[\\/]/)
            .at(-1)
            ?.replace(/\.exe$/, "")
        : "";
    const shells =
      shell === "pwsh" || shell === "powershell"
        ? [ps]
        : shell === "cmd"
          ? [cmdEscape]
          : c.platform === "win32"
            ? [posix, ps, cmdEscape]
            : [posix];
    const rule = inspect(text, c, shells);
    return rule ? block(rule) : run;
  }
  if (other.has(tool)) return run;
  if (!Object.hasOwn(paths, tool)) return block("unknown-tool");
  const values: unknown[] = [];
  for (const key of paths[tool]!) {
    const value = a[key];
    if (Array.isArray(value)) for (const item of value) values.push(item);
    else values.push(value);
  }
  if (tool === "write_pdf")
    for (const source of pdfSources(a.content)) values.push(source);
  const forge = normalize(c.forgeDir, c);
  for (const value of values) {
    if (typeof value !== "string") continue;
    const p = normalize(value, c);
    if (pathRule(p)) return block("secret-file");
    if (p === forge || p.startsWith(forge + "/"))
      return block("forge-directory");
    if (p === normalize("~/.claude-server-commander/config.json", c))
      return block("settings");
  }
  return run;
}
