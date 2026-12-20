import { posix, win32 } from "node:path";

export interface HookTargets {
  readonly targets: readonly string[];
  readonly unresolved: boolean;
  readonly mayWrite: boolean;
}

const edit =
  /^(?:Write|Edit|MultiEdit|NotebookEdit|write_to_file|(?:multi_)?replace_file_content)$/i;
const shell = /^(?:Bash|Shell|exec_command|run_command|powershell)$/i;
const memory =
  /\/(?:\.claude[^/]*\/projects\/[^/]+\/memory|\.codex\/memories|\.gemini\/(?:[^/]+\/)*memory(?:\.md)?)(?:\/|$)/i;
const windowsRoot = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+)/i;

function absolute(path: string, base?: string): string | undefined {
  const value = path.replaceAll("\\", "/");
  if (!value || value.includes("\0") || /^~(?:\/|$)|^[a-z]:(?!\/)/i.test(value))
    return undefined;
  if (windowsRoot.test(value))
    return win32.normalize(value).replaceAll("\\", "/");
  if (value.startsWith("/")) return posix.normalize(value);
  if (!base) return undefined;
  return windowsRoot.test(base)
    ? win32.join(base, value).replaceAll("\\", "/")
    : posix.join(base, value);
}

export function isProtectedPath(path: string): boolean {
  return memory.test(absolute(path) ?? path.replaceAll("\\", "/"));
}

type Destination = (path: string | undefined) => void;

function patchTargets(text: string, add: Destination): void {
  let found = false;
  for (const line of text.split(/\r?\n/)) {
    const header =
      /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.*)$/.exec(
        line,
      );
    if (header) {
      found = true;
      add(header[1]?.trim());
    }
  }
  if (!found) add(undefined);
}

const otherWrite =
  /^(?:rm|mv|cp|touch|mkdir|del|set-content|add-content|out-file|remove-item|copy-item|move-item)$/i;
const readOnly =
  /^(?:\[|cat|cd|command|diff|echo|env|false|file|grep|head|jq|less|ls|pop-location|popd|printf|push-location|pushd|pwd|rg|set-location|stat|tail|test|true|wc|which)$/;
const conditionalReadOnly = /^(?:find|git|git\.exe|sed)$/;
const findWrites =
  /^(?:-delete|-exec(?:dir)?|-ok(?:dir)?|-fls|-fprint(?:0|f)?)$/;
const gitReadOnly =
  /^(?:blame|cat-file|describe|diff|grep|log|ls-files|ls-remote|ls-tree|merge-base|name-rev|rev-list|rev-parse|show|show-ref|status)$/;
const tokens =
  /[0-9]*>&[0-9]+|[0-9]*>>?|\||[;&\n()]|(?:'[^']*(?:'|$)|"[^"]*(?:"|$)|[^\s'"|;&<>()])+|<<|</g;

function executableMayWrite(name: string): boolean {
  return !readOnly.test(name) && !conditionalReadOnly.test(name);
}

const reserved =
  /^(?:if|then|else|elif|fi|do|done|while|until|for|in|case|esac|select|function|coproc|!|\[\[|\]\]|\{|\})$/;
const wrapperOperands = new Map([
  [
    "sudo",
    /^(?:-[CrDtughpRTU]|--(?:role|close-from|chdir|group|host|prompt|chroot|command-timeout|type|user|other-user))$/,
  ],
  ["env", /^(?:-C|--chdir|-u|--unset|-a|--argv0)$/],
  ["timeout", /^(?:-k|--kill-after|-s|--signal)$/],
  ["nice", /^(?:-n|--adjustment)$/],
  ["stdbuf", /^(?:-[ioe]|--input|--output|--error)$/],
  ["exec", /^-a$/],
]);
const wrapperFlags = new Map([
  ["env", /^(?:-i|--ignore-environment)$/],
  ["sudo", /^(?:-n|-E|--non-interactive|--preserve-env)$/],
  ["command", /^-p$/],
  ["stdbuf", /^-[ioe].+$/],
]);

export function shellCommand(
  name: string,
  input: Readonly<Record<string, unknown>> | string,
): string | undefined {
  if (!shell.test(name)) return;
  const cmd =
    typeof input === "string"
      ? input
      : (input.command ?? input.CommandLine ?? input.cmd);
  return typeof cmd === "string" ? cmd : undefined;
}

export function shellWords(command: string): string[] | undefined {
  const words = command.trim().match(tokens) ?? [];
  if (words.some((word) => /^[|;&\n()]|^\d*[<>]/.test(word))) return;
  return words.map((word) => word.replace(/^(["'])(.*)\1$/s, "$2"));
}

const inputRedirect = /^(?:<|<<)$/;
const outputRedirect = /^\d*(?:>&\d+|>>?)$/;
const commandControl = /^[;&\n()]$/;

function unquoteShell(word: string): string {
  return word.replace(/^(["'])(.*)\1$/s, "$2");
}

function recoveryCommandLine(command: string): string | undefined {
  const newline = /\r?\n/.exec(command);
  if (!newline) return command;
  const line = command.slice(0, newline.index);
  if (line.endsWith("\\")) return;
  const words = line.match(tokens) ?? [];
  if (words[words.length - 1] === "|") return;
  const operators = words.flatMap((word, index) =>
    word === "<<" ? [index] : [],
  );
  const operatorIndex = operators.length === 1 ? (operators[0] ?? -1) : -1;
  if (
    operatorIndex < 0 ||
    words.some(
      (word, index) => index !== operatorIndex + 1 && /["']/.test(word),
    )
  )
    return;
  const delimiterWord = words[operatorIndex + 1];
  const stripTabs = delimiterWord?.startsWith("-") ?? false;
  const delimiter = unquoteShell(
    (stripTabs ? delimiterWord?.slice(1) : delimiterWord) ?? "",
  );
  if (!/^\w+$/.test(delimiter)) return;
  const lines = command.slice(newline.index + newline[0].length).split(/\r?\n/);
  const end = lines.findIndex(
    (text) => (stripTabs ? text.replace(/^\t+/, "") : text) === delimiter,
  );
  return end >= 0 && lines.slice(end + 1).every((text) => !text.trim())
    ? line
    : undefined;
}

function inputWords(stage: readonly string[]): string[] | undefined {
  const words: string[] = [];
  let inputs = 0;
  for (let index = 0; index < stage.length; index++) {
    const word = stage[index];
    if (!word) return;
    if (!inputRedirect.test(word)) {
      words.push(unquoteShell(word));
      continue;
    }
    const hereString = word === "<<" && stage[index + 1] === "<";
    const operand = stage[index + (hereString ? 2 : 1)];
    if (!operand || inputRedirect.test(operand) || ++inputs > 1) return;
    index += hereString ? 2 : 1;
  }
  return words;
}

function readOnlyInputStage(stage: readonly string[]): boolean {
  return (
    !!inputWords(stage)?.length && !shellTargets(stage.join(" "), () => {})
  );
}

function recoveryInputStage(stage: readonly string[]): boolean {
  const words = inputWords(stage);
  const executable = words?.[0]?.toLowerCase();
  return (
    (executable === "forge" || executable === "forge-next") &&
    words?.[1] === "--hook" &&
    words?.[2] === "hook.session-start"
  );
}

export function isSessionStartHook(command: string): boolean {
  if (/\$\(|\x60/.test(command)) return false;
  const line = recoveryCommandLine(command);
  if (!line || /\\["']/.test(line)) return false;
  const lexed = line.trim().match(tokens) ?? [];
  if (
    !lexed.length ||
    lexed.some((word) => commandControl.test(word) || outputRedirect.test(word))
  )
    return false;
  const stages: string[][] = [[]];
  for (const word of lexed) {
    if (word === "|") stages.push([]);
    else stages[stages.length - 1]?.push(word);
  }
  const last = stages[stages.length - 1];
  return (
    stages.every((stage) => stage.length > 0) &&
    !!last &&
    recoveryInputStage(last) &&
    stages.slice(0, -1).every(readOnlyInputStage)
  );
}

export function pushTargets(command: string): (string[] | null)[] {
  const paths: (string[] | null)[] = [];
  shellTargets(
    command,
    () => {},
    (dirs) => paths.push(dirs),
  );
  return paths;
}

function shellTargets(
  command: string,
  add: Destination,
  onPush?: (dirs: string[] | null) => void,
): boolean {
  let dirs: string[] | null = [];
  let parentOutput = add;
  let output = parentOutput;
  let name = "";
  let prefix = "";
  let child = false;
  let mayWrite = false;
  let gitDiff = false;
  let operand: "directory" | "skip" | "write" | undefined;
  const absoluteOutput: Destination = (file) =>
    add(file ? absolute(file) : undefined);
  let options = true;
  let redirect: "input" | "output" | undefined;
  for (const [word] of (command + "\n").matchAll(tokens)) {
    const value = word.replace(/^(["'])(.*)\1$/s, "$2");
    const active = word.replace(/'[^']*'|"[^"]*"/g, (part) =>
      part.startsWith("'") ? "" : part,
    );
    if (/\$\(|\x60|\\["']/.test(active) || /^(?:[()]|<<)$/.test(word))
      add(undefined);
    if (/^[|;&\n()]$/.test(word)) {
      if (redirect || operand || prefix === "time" || prefix === "timed")
        add(undefined);
      if (
        !child &&
        /^(?:cd|pushd|popd|set-location|push-location|pop-location)$/.test(name)
      )
        parentOutput = absoluteOutput;
      output = parentOutput;
      dirs = [];
      name = "";
      prefix = "";
      child = false;
      gitDiff = false;
      operand = undefined;
      options = true;
      redirect = undefined;
    } else if (/^\d*>|^</.test(word)) {
      if (redirect) add(undefined);
      if (word.includes("&")) redirect = undefined;
      else redirect = word === "<" ? "input" : "output";
    } else if (redirect) {
      if (redirect === "output") shellOutput(word, parentOutput);
      redirect = undefined;
    } else if (name === "tee") {
      if (options && value === "--") options = false;
      else if (!options || !value.startsWith("-")) shellOutput(word, output);
      else if (!/^(?:-a|-i|--append|--ignore-interrupts)$/.test(value))
        add(undefined);
    } else if (operand) {
      if (operand === "directory") dirs?.push(value);
      else if (operand === "write") shellOutput(word, output);
      else if (/[\\'"$\x60*?[~{}]/.test(value)) add(undefined);
      operand = undefined;
    } else if (!name) {
      if (
        /^[A-Za-z_]\w*=/.test(word) &&
        (!prefix || prefix === "env" || prefix === "sudo" || prefix === "timed")
      )
        continue;
      if (!value || /[\\'"$\x60*?[~{}]/.test(value) || reserved.test(value))
        add(undefined);
      if (prefix && options && value.startsWith("-")) {
        if (prefix === "time" && /^(?:-p$|-o|--output(?:=|$))/.test(value)) {
          if (value === "-o" || value === "--output") operand = "write";
          else if (value !== "-p")
            shellOutput(value.replace(/^(?:-o|--output=)/, ""), output);
          prefix = "timed";
        } else if (value === "--" && prefix !== "time" && prefix !== "timed")
          options = false;
        else if (prefix === "env" && /^-C.+/.test(value))
          output = absoluteOutput;
        else if (prefix === "env" && /^--(?:help|version)$/.test(value))
          name = "env";
        else if (prefix === "command" && /^-[vV]$/.test(value))
          name = "command";
        else if (!wrapperFlags.get(prefix)?.test(value)) {
          const option = value.replace(/^(--[^=]+)=.*$/s, "$1");
          if (!wrapperOperands.get(prefix)?.test(option)) add(undefined);
          else {
            if (option === value) operand = "skip";
            if (
              (/^(?:-C|--chdir)$/.test(option) && prefix === "env") ||
              (/^(?:-D|-R|--chdir|--chroot)$/.test(option) && prefix === "sudo")
            )
              output = absoluteOutput;
          }
        }
        continue;
      }
      if (prefix === "timeout") {
        prefix = "";
        continue;
      }
      if (prefix === "time") add(undefined);
      const executable = value.split("/").pop()?.toLowerCase() ?? "";
      options = true;
      if (
        /^(?:sudo|command|env|timeout|nice|nohup|stdbuf|time|exec)$/.test(
          executable,
        )
      ) {
        if (executable === "env") child = true;
        prefix = executable;
        continue;
      }
      prefix = "";
      name = executable;
      if (executableMayWrite(name)) mayWrite = true;
      if (otherWrite.test(name)) add(undefined);
    } else if (name === "git" || name === "git.exe") {
      if (/^--(?:git-dir|work-tree)(?:=|$)/.test(value)) dirs = null;
      if (value === "-C") operand = "directory";
      else if (value.startsWith("-C")) dirs?.push(value.slice(2));
      else if (
        /^(-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(value)
      )
        operand = "skip";
      else if (!value.startsWith("-")) {
        if (value === "push") onPush?.(output === add ? dirs : null);
        if (!gitReadOnly.test(value)) mayWrite = true;
        gitDiff = value === "diff";
        name = "git-subcommand";
      }
    } else if (name === "git-subcommand") {
      if (gitDiff && /^--output(?:=|$)/.test(value)) mayWrite = true;
    } else if (name === "find" && findWrites.test(value)) {
      mayWrite = true;
    } else if (
      name === "sed" &&
      (/^-[^-]*i|^--in/.test(value) || /[\\'"$\x60]/.test(value))
    ) {
      if (/^-[^-]*i|^--in/.test(value)) mayWrite = true;
      add(undefined);
    }
  }
  return mayWrite;
}

function shellOutput(word: string, add: Destination): void {
  const literal = word.replace(/^(["'])(.*)\1$/s, "$2");
  add(/[\\'"$\x60*?[~{}]/.test(literal) ? undefined : literal);
}

export function resolveHookWorkdir(
  input: Readonly<Record<string, unknown>> | string,
  workdir?: string,
): string | undefined {
  const args = typeof input === "string" ? {} : input;
  const base = workdir && absolute(workdir);
  const cwd = args.workdir ?? args.cwd ?? args.Cwd;
  return cwd === undefined
    ? base
    : typeof cwd === "string"
      ? absolute(cwd, base)
      : undefined;
}

export function resolveHookTargets(
  name: string,
  input: Readonly<Record<string, unknown>> | string,
  workdir?: string,
): HookTargets {
  const args = typeof input === "string" ? {} : input;
  const dir = resolveHookWorkdir(input, workdir);
  const targets = new Set<string>();
  let unresolved = false;
  let mayWrite = false;
  const add: Destination = (file) => {
    const path = file && absolute(file, dir);
    if (path) targets.add(path);
    else unresolved = true;
  };
  if (/^apply_patch$/i.test(name)) {
    const patch =
      typeof input === "string" ? input : (args.input ?? args.patch);
    patchTargets(typeof patch === "string" ? patch : "", add);
  } else if (edit.test(name)) {
    for (const path of [
      args.file_path,
      args.notebook_path,
      args.TargetFile,
      args.path,
    ]) {
      if (typeof path === "string" && path) add(path);
    }
    if (!targets.size) unresolved = true;
  } else if (shell.test(name)) {
    const command = shellCommand(name, input);
    if (typeof command === "string") mayWrite = shellTargets(command, add);
    else unresolved = true;
  }
  return { targets: [...targets], unresolved, mayWrite };
}
