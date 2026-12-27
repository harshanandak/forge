import { readGlobalFlags } from "../../contract/command-line.ts";

const PROGRAM =
  "forge(?:-next)?(?:@[^\\s\"'`;&|<>()/\\\\]*)?(?:\\.(?:cmd|exe|ps1|js))?";
const IS_PROGRAM = new RegExp(`(?:^|[\\\\/])${PROGRAM}$`, "i");
const AFTER_PROGRAM = new RegExp(
  `(?:^|[\\s"'\`;&|<>()$=\\\\/])${PROGRAM}(?=[\\s"'\`;&|<>()])(.*)$`,
  "is",
);
const NAMES_OTHER_OPERATIONS = "catalog";

export function splitCommand(text: string): {
  readonly words: readonly string[];
  readonly understood: boolean;
} {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  let understood = true;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      if (/[|&;<>`$]/.test(char)) understood = false;
      word = (word ?? "") + char;
    }
  }
  if (word !== undefined) words.push(word);
  return { words, understood: understood && !quote };
}

function mentions(text: string, commands: readonly string[]): boolean {
  const names = `.${text.split(/[^A-Za-z0-9-]+/).join(".")}.`;
  return commands.some((command) => names.includes(`.${command}.`));
}

export function wordsCallForge(
  words: readonly string[],
  commands: readonly string[],
): boolean {
  return words.some((word, i) => {
    if (!IS_PROGRAM.test(word)) return false;
    const rest = words.slice(i + 1);
    const { tokens } = readGlobalFlags(rest);
    const called = `${tokens.join(".")}.`;
    return tokens[0]?.startsWith("-") ||
      called.startsWith(`${NAMES_OTHER_OPERATIONS}.`)
      ? mentions(rest.join(" "), commands)
      : commands.some((command) => called.startsWith(`${command}.`));
  });
}

export function textCallsForge(
  text: string,
  commands: readonly string[],
): boolean {
  const { words, understood } = splitCommand(text);
  if (!understood)
    return mentions(AFTER_PROGRAM.exec(text)?.[1] ?? "", commands);
  return (
    wordsCallForge(words, commands) ||
    words.some((word) => /\s/.test(word) && textCallsForge(word, commands))
  );
}
