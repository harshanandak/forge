import * as guard from "#guard-rules";

type Token = { text: string; expanded: string };
type Segment = Token[];
type Budget = { segments: number; chars: number; words: number };

const MAX_NESTED_SEGMENTS = 10_000;
const MAX_WORDS = 1_000_000;
const MAX_DEPTH = 3;
const POSIX_SHELL = /^(?:sh|bash|zsh|dash)$/;
const WINDOWS_SHELL = /^(?:cmd|pwsh|powershell)$/;
const PLAIN_TOKEN = /^[A-Za-z0-9\-_./:=,@+%]+$/;
const PS_FILE_FLAG = /^-f(?:i(?:l(?:e)?)?)?$/i;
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
  if (PLAIN_TOKEN.test(token)) return token;
  if (!token.includes("'")) return `'${token}'`;
  return `"${token.replace(/["\\$`]/g, "\\$&")}"`;
}

function spendWord(budget: Budget) {
  if (--budget.words < 0) throw new Error("too many command words");
}

function spendChars(budget: Budget, count: number) {
  if ((budget.chars -= count) < 0)
    throw new Error("too many command characters");
}

function powerShellStarts(segment: Segment, budget: Budget): Int32Array {
  const n = segment.length;
  const starts = new Int32Array(n + 1);
  starts[n] = n;
  for (let j = n - 1; j >= 0; j--) {
    spendWord(budget);
    const word = segment[j]!.text;
    if (!word.startsWith("-")) starts[j] = j;
    else if (/^-(?:c|command)$/i.test(word)) starts[j] = j + 1;
    else if (PS_FILE_FLAG.test(word)) starts[j] = -1;
    else if (PS_VALUE_FLAG.test(word))
      starts[j] = j + 2 <= n ? starts[j + 2]! : n;
    else starts[j] = starts[j + 1]!;
  }
  return starts;
}

function joinTokens(
  shell: string,
  segment: Segment,
  start: number,
  budget: Budget,
): string {
  if (start + 1 === segment.length) {
    const inner =
      shell === "cmd"
        ? stripOuterQuotes(segment[start]!.text)
        : segment[start]!.text;
    spendChars(budget, inner.length);
    return inner;
  }
  const parts: string[] = [];
  for (let j = start; j < segment.length; j++) {
    spendWord(budget);
    const part = quoteToken(segment[j]!.text);
    spendChars(budget, part.length + (j > start ? 1 : 0));
    parts.push(part);
  }
  return parts.join(" ");
}

function forEachNested(
  segment: Segment,
  budget: Budget,
  visit: (inner: string) => void,
) {
  let nextC = -1;
  let nextCmdFlag = -1;
  let psStarts: Int32Array | undefined;
  for (let i = segment.length - 1; i >= 0; i--) {
    spendWord(budget);
    const word = segment[i]!.text;
    const name = shellName(word);
    if (POSIX_SHELL.test(name)) {
      if (nextC >= 0) {
        const inner = segment[nextC + 1]?.text;
        if (inner !== undefined) {
          spendChars(budget, inner.length);
          visit(inner);
        }
      }
    } else if (WINDOWS_SHELL.test(name)) {
      let start: number;
      if (name === "cmd") {
        start = nextCmdFlag >= 0 ? nextCmdFlag + 1 : -1;
      } else {
        psStarts ??= powerShellStarts(segment, budget);
        start = psStarts[i + 1]!;
      }
      if (start >= 0 && start < segment.length)
        visit(joinTokens(name, segment, start, budget));
    }
    if (/^-[^-]*c/.test(word)) nextC = i;
    if (/^\/[ck]$/i.test(word)) nextCmdFlag = i;
    else if (!/^\/\S+$/.test(word)) nextCmdFlag = -1;
  }
}

export function commandSegments(text: string): Segment[] {
  const out: Segment[] = [];
  const stack: { segment: Segment; depth: number }[] = [];
  for (const segment of guard.segments(text)) {
    out.push(segment);
    stack.push({ segment, depth: 0 });
  }
  const budget: Budget = {
    segments: MAX_NESTED_SEGMENTS,
    chars: text.length * 6 + 10_000,
    words: MAX_WORDS,
  };
  while (stack.length) {
    const { segment, depth } = stack.pop()!;
    if (depth >= MAX_DEPTH) continue;
    forEachNested(segment, budget, (inner) => {
      const found = guard.segments(inner);
      if ((budget.segments -= found.length) < 0)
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
