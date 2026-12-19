import { posix, win32 } from "node:path";

export interface HookTargets {
  readonly targets: readonly string[];
  readonly unresolved: boolean;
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
const tokens =
  /[0-9]*>&[0-9]+|[0-9]*>>?|\||[;&\n()]|(?:'[^']*(?:'|$)|"[^"]*(?:"|$)|[^\s'"|;&<>()])+|</g;

function shellTargets(command: string, add: Destination): void {
  let parentOutput = add;
  let output = parentOutput;
  let name = "";
  let prefix = "";
  let operand = false;
  const absoluteOutput: Destination = (file) =>
    add(file ? absolute(file) : undefined);
  let options = true;
  let redirect: "input" | "output" | undefined;
  for (const [word] of command.matchAll(tokens)) {
    if (/^[|;&\n()]$/.test(word)) {
      if (redirect === "output") add(undefined);
      if (
        /^(?:cd|pushd|popd|set-location|push-location|pop-location)$/.test(name)
      )
        parentOutput = absoluteOutput;
      output = parentOutput;
      name = "";
      prefix = "";
      operand = false;
      options = true;
      redirect = undefined;
    } else if (/^\d*>|^</.test(word)) {
      if (redirect === "output") add(undefined);
      if (word.includes("&")) redirect = undefined;
      else redirect = word === "<" ? "input" : "output";
    } else if (redirect) {
      if (redirect === "output") shellOutput(word, parentOutput);
      redirect = undefined;
    } else if (name === "tee") {
      if (options && word === "--") options = false;
      else if (!options || !word.startsWith("-")) shellOutput(word, output);
    } else if (operand) {
      operand = false;
    } else if (!name) {
      const value = word.replace(/["']/g, "");
      if (prefix && options && value.startsWith("-")) {
        if (value === "--") options = false;
        else if (prefix === "env") {
          if (/^(?:-C|--chdir(?:=|$))/.test(value)) output = absoluteOutput;
          operand = /^(?:-C|--chdir|-u|--unset|-a|--argv0)$/.test(value);
        } else if (prefix === "sudo") {
          if (/^(?:-D|--chdir(?:=|$))/.test(value)) output = absoluteOutput;
          operand =
            /^(?:-[CDghpRTtuU]|--(?:close-from|chdir|group|host|prompt|chroot|command-timeout|type|user|other-user))$/.test(
              value,
            );
        } else if (prefix === "command" && /[vV]/.test(value)) name = "command";
        else if (prefix === "timeout")
          operand = /^(?:-k|--kill-after|-s|--signal)$/.test(value);
        else if (prefix === "nice")
          operand = /^(?:-n|--adjustment)$/.test(value);
        else if (prefix === "stdbuf")
          operand = /^(?:-[ioe]|--input|--output|--error)$/.test(value);
        else if (prefix === "time")
          operand = /^(?:-f|--format|-o|--output)$/.test(value);
        else if (prefix === "exec") operand = value === "-a";
        continue;
      }
      if (prefix === "timeout") {
        prefix = "";
        continue;
      }
      if (/^[A-Za-z_]\w*=/.test(value)) continue;
      const executable = value.split(/[\\/]/).pop()?.toLowerCase() ?? "";
      options = true;
      if (
        /^(?:sudo|command|env|timeout|nice|nohup|stdbuf|time|exec)$/.test(
          executable,
        )
      ) {
        prefix = executable;
        continue;
      }
      name = executable;
      if (otherWrite.test(name)) add(undefined);
    } else if (name === "sed" && word.startsWith("-i")) {
      add(undefined);
    }
  }
  if (redirect === "output") add(undefined);
}

function shellOutput(word: string, add: Destination): void {
  const literal = word.replace(/^(["'])(.*)\1$/s, "$2");
  add(/[\\'"$\x60*?[~{}]/.test(literal) ? undefined : literal);
}

export function resolveHookTargets(
  name: string,
  input: Readonly<Record<string, unknown>> | string,
  workdir?: string,
): HookTargets {
  const args = typeof input === "string" ? {} : input;
  const base = workdir && absolute(workdir);
  const cwd = args.workdir ?? args.cwd ?? args.Cwd;
  const dir =
    cwd === undefined
      ? base
      : typeof cwd === "string"
        ? absolute(cwd, base)
        : undefined;
  const targets = new Set<string>();
  let unresolved = false;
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
    const command =
      typeof input === "string"
        ? input
        : (args.command ?? args.CommandLine ?? args.cmd);
    if (typeof command === "string") shellTargets(command, add);
    else unresolved = true;
  }
  return { targets: [...targets], unresolved };
}
