import * as guard from "#guard-rules";

type Token = { text: string; expanded: string };
type Segment = Token[];

const MAX_NESTED_SEGMENTS = 10_000;
const MAX_DEPTH = 3;
const POSIX_SHELL = /^(?:sh|bash|zsh|dash)$/;
const WINDOWS_SHELL = /^(?:cmd|pwsh|powershell)$/;
const PS_VALUE_FLAG =
  /^-(?:ep|ex(?:e(?:c(?:u(?:t(?:i(?:o(?:n(?:p(?:o(?:l(?:i(?:c(?:y)?)?)?)?)?)?)?)?)?)?)?)?)?|windowstyle|w|version|v|inputformat|if|outputformat|of|workingdirectory|wd|configurationname|settingsfile)$/i;

const shellName = (word: string) =>
  (word.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "");

function stripOuterQuotes(text: string): string {
  if (/^"[\s\S]*"$/.test(text) && !/^"[^"]*(?<!\\)"\s+/.test(text))
    return text.slice(1, -1).replaceAll('\\"', '"');
  if (/^'[^']*'$/.test(text)) return text.slice(1, -1);
  return text;
}

function quoteToken(token: string): string {
  if (!token) return '""';
  if (!/[\s;&|]/.test(token)) return token;
  if (!token.includes("'")) return `'${token}'`;
  return `"${token.replace(/["\\$`]/g, "\\$&")}"`;
}

function windowsCommandStart(shell: string, tokens: string[]): number {
  let j = 0;
  if (shell === "cmd") {
    while (j < tokens.length && /^\/\S+$/.test(tokens[j]!)) {
      if (/^\/[ck]$/i.test(tokens[j]!)) return j + 1;
      j++;
    }
    return -1;
  }
  while (j < tokens.length && tokens[j]!.startsWith("-")) {
    if (/^-(?:c|command)$/i.test(tokens[j]!)) return j + 1;
    j += PS_VALUE_FLAG.test(tokens[j]!) ? 2 : 1;
  }
  return j;
}

function forEachNested(segment: Segment, visit: (inner: string) => void) {
  for (let i = 0; i < segment.length; i++) {
    const name = shellName(segment[i]!.text);
    if (POSIX_SHELL.test(name)) {
      let option = -1;
      for (let j = i + 1; j < segment.length; j++) {
        if (/^-[^-]*c/.test(segment[j]!.text)) {
          option = j;
          break;
        }
      }
      if (option >= 0) {
        const inner = segment[option + 1]?.text;
        if (inner !== undefined) visit(inner);
      }
    } else if (WINDOWS_SHELL.test(name)) {
      const rest = segment.slice(i + 1).map((t) => t.text);
      const start = windowsCommandStart(name, rest);
      if (start >= 0 && start < rest.length) {
        visit(
          start + 1 === rest.length
            ? stripOuterQuotes(rest[start]!)
            : rest.slice(start).map(quoteToken).join(" "),
        );
      }
    }
  }
}

export function commandSegments(text: string): Segment[] {
  const out: Segment[] = [];
  const stack: { segment: Segment; depth: number }[] = [];
  for (const segment of guard.segments(text)) {
    out.push(segment);
    stack.push({ segment, depth: 0 });
  }
  let leftSegments = MAX_NESTED_SEGMENTS;
  let leftChars = text.length * 6 + 10_000;
  while (stack.length) {
    const { segment, depth } = stack.pop()!;
    if (depth >= MAX_DEPTH) continue;
    forEachNested(segment, (inner) => {
      if ((leftChars -= inner.length) < 0)
        throw new Error("too many command characters");
      const found = guard.segments(inner);
      if ((leftSegments -= found.length) < 0)
        throw new Error("too many command segments");
      for (const next of found) {
        out.push(next);
        if (depth + 1 < MAX_DEPTH)
          stack.push({ segment: next, depth: depth + 1 });
      }
    });
  }
  return out;
}
