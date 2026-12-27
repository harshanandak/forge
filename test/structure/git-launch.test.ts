import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import type { SourceFile } from "./lib/repo.ts";
import { maskSource } from "./lib/platform.ts";
const LAUNCH_NAME =
  /spawn(?:Sync)?|exec(?:File)?(?:Sync)?|run(?:Command)?|launch(?:er)?|command/;
const LAUNCH = new RegExp(
  String.raw`\b(${LAUNCH_NAME.source})\s*\(\s*(?:\[\s*|\{[^{}]*?\bcmd\s*:\s*\[\s*)?(["'\`])git(?:\.(?:exe|com|cmd|bat))?(?:\2(?=\s*[,)\]])|[ \t]+[^"'\`\r\n]*\2)`,
  "gi",
);
const launchName = new RegExp(`^(${LAUNCH_NAME.source})$`, "i");
const aliasLaunch = new RegExp(LAUNCH.source, "iy");
const root = join(import.meta.dirname, "../..");
const DIRECT = String.raw`(?:\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?)\(|\.run\()\s*(?:\[\s*|\{[^{}]*?\bcmd\s*:\s*\[\s*)?`;
const GIT_RETURN = String.raw`if\s*\(\s*PARAM\s*===\s*["']git["']\)\s*return\s+spawnSync\(gitExecutable\(`;
const PIN =
  /(\w+)\s*=\s*(?:\w+\s*===\s*["']git["']\s*\?\s*)?(?:gitExecutable\(|\w+\.resolve\(\s*\w+\[0\])/;
function resolves(name: string, file: SourceFile, seen: Set<string>): boolean {
  const key = `${file.path}:${name}`;
  if (seen.has(key)) return false;
  seen.add(key);
  const definition = new RegExp(
    `\\bfunction ${name}\\s*\\(\\s*(\\w+)[\\s\\S]*?\\n {0,2}\\}`,
  ).exec(file.text);
  if (!definition) {
    const source = new RegExp(
      `import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["'](\\.[^"']+)`,
    ).exec(file.text)?.[1];
    const target = source && normalize(join(dirname(file.path), source));
    if (!target) return false;
    const text = readFileSync(join(root, target), "utf8");
    return resolves(name, { path: target, text }, seen);
  }
  const [body, parameter] = [definition[0], definition[1]!];
  if (new RegExp(GIT_RETURN.replace("PARAM", parameter)).test(body))
    return true;
  if (new RegExp(`${DIRECT}${parameter}\\b`).test(body)) return false;
  const pin = PIN.exec(body)?.[1] ?? "(?!)";
  if (new RegExp(`${DIRECT}(?:gitExecutable\\(|${pin}\\b)`).test(body))
    return true;
  return [
    ...body.matchAll(
      new RegExp(
        `\\b(\\w+)\\(\\s*(?:${parameter}(?:\\s*===\\s*["'](?!git)[^"']+["']\\s*\\?\\s*${parameter}\\s*:\\s*${pin})?|${pin})\\s*,`,
        "g",
      ),
    ),
  ].some((call) => resolves(call[1]!, file, seen));
}
interface Wrapper {
  readonly short: string;
  readonly long: readonly string[];
  readonly operands?: number;
  readonly assigns?: boolean;
  readonly launchesNothing?: RegExp;
}
const WRAPPERS = new Map<string, Wrapper>([
  [
    "sudo",
    {
      short: "CDRTUacghprtu",
      long: "auth-type chdir chroot close-from command-timeout group host login-class other-user prompt role type user"
        .split(" ")
        .map((name) => `--${name}`),
      assigns: true,
      launchesNothing:
        /^(?:-[A-Za-z]*[elvVK]|--(?:edit|list|validate|version))$/,
    },
  ],
  [
    "env",
    {
      short: "CPSau",
      long: ["--argv0", "--chdir", "--split-string", "--unset"],
      assigns: true,
    },
  ],
  ["exec", { short: "a", long: [] }],
  ["time", { short: "fo", long: ["--format", "--output"], assigns: true }],
  ["nice", { short: "n", long: ["--adjustment"] }],
  ["timeout", { short: "ks", long: ["--kill-after", "--signal"], operands: 1 }],
  ["setsid", { short: "", long: [] }],
  ["stdbuf", { short: "eio", long: ["--error", "--input", "--output"] }],
  [
    "ionice",
    {
      short: "cn",
      long: ["--class", "--classdata"],
      launchesNothing: /^(?:-[Ppu]\d*|--(?:pid|pgid|uid)(?:=.*)?)$/,
    },
  ],
]);
const GIT_PROGRAM = /^git(?:\.(?:exe|com|cmd|bat))?$/i;
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const DYNAMIC = "\0";
function shellCommands(command: string): string[][] {
  const commands: string[][] = [[]];
  for (const [word] of command.matchAll(
    /(?:"[^"]*"|'[^']*'|\\.|[^\s"'\\;|&<>()])+|[\n;|&<>()]/g,
  )) {
    if (/^[\n;|&<>()]$/.test(word)) commands.push([]);
    else
      commands
        .at(-1)!
        .push(word.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, "$1$2$3"));
  }
  return commands;
}
function valueOption(word: string, wrapper: Wrapper) {
  if (word.startsWith("--")) {
    const [name, value] = word.split(/=(.*)/s);
    const option = wrapper.long.find((long) => long.startsWith(name!));
    return option && { option, value };
  }
  const at = [...word].findIndex(
    (letter, index) => index > 0 && wrapper.short.includes(letter),
  );
  return at < 0
    ? undefined
    : { option: `-${word[at]}`, value: word.slice(at + 1) || undefined };
}
function wrapsGit(words: readonly string[]): boolean {
  const wrapper = WRAPPERS.get(
    words[0]?.replace(/^.*[\\/]|\.exe$/gi, "") ?? "",
  );
  if (!wrapper) return false;
  const rest = words.slice(1);
  while (
    rest[0]?.startsWith("-") ||
    (wrapper.assigns && ASSIGNMENT.test(rest[0] ?? ""))
  ) {
    const word = rest.shift()!;
    if (!word.startsWith("-")) continue;
    if (word === "--") break;
    const found = valueOption(word, wrapper);
    if (!found && wrapper.launchesNothing?.test(word)) return false;
    if (!found) continue;
    const value = found.value ?? rest.shift() ?? "";
    if (
      wrapper === WRAPPERS.get("env") &&
      /^(?:-S|--split-string)$/.test(found.option)
    )
      rest.unshift(...shellCommands(value)[0]!);
  }
  rest.splice(0, wrapper.operands ?? 0);
  while (wrapper.assigns && ASSIGNMENT.test(rest[0] ?? "")) rest.shift();
  return GIT_PROGRAM.test(rest[0] ?? "") || wrapsGit(rest);
}
function topLevelItems(code: string, masked: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < masked.length; at += 1) {
    const letter = masked[at]!;
    const closes = ")]}".includes(letter);
    if ((closes || letter === ",") && depth === 0) {
      items.push(code.slice(start, at).trim());
      start = at + 1;
      if (closes) return items;
    } else if (closes) depth -= 1;
    else if ("([{".includes(letter)) depth += 1;
  }
  return items;
}
function literalWord(item: string, programs: ReadonlySet<string>): string {
  if (programs.has(item)) return "git";
  const text = /^(["'`])([\s\S]*)\1$/.exec(item)?.[2];
  return (
    text?.replace(/\$\{[^{}]*\}/g, DYNAMIC).replace(/\\(.)/g, "$1") ?? DYNAMIC
  );
}
function launchesWrappedGit(
  code: string,
  masked: string,
  programs: ReadonlySet<string>,
): boolean {
  const list = /^(?:\[|\{[^{}]*?\bcmd\s*:\s*\[)/.exec(masked)?.[0].length ?? 0;
  const items = topLevelItems(code.slice(list), masked.slice(list));
  if (list) return wrapsGit(items.map((item) => literalWord(item, programs)));
  const program = literalWord(items[0] ?? "", programs);
  if (/\s/.test(program)) return shellCommands(program).some(wrapsGit);
  const open = /^[^,]*,\s*\[/.exec(masked)?.[0].length;
  if (!open) return false;
  const args = topLevelItems(code.slice(open), masked.slice(open));
  return wrapsGit([
    program,
    ...args.map((item) => literalWord(item, programs)),
  ]);
}
function indirectLaunches(source: SourceFile): string[] {
  const code = maskSource(source.text, false);
  const masked = maskSource(source.text, true);
  const aliases = new Set<string>();
  const programs = new Set<string>();
  for (const entry of code.matchAll(
    /\bimport\s*\{([^{}]+)\}\s*from\s*["'](?:node:)?child_process["']/g,
  )) {
    if (!masked.startsWith("import", entry.index)) continue;
    for (const alias of entry[1]!.matchAll(
      /\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?)\s+as\s+(\w+)/g,
    ))
      aliases.add(alias[1]!);
  }
  for (const binding of code.matchAll(
    /\bconst\s+(\w+)\s*=\s*(["'`])git(?:\.(?:exe|com|cmd|bat))?\2(?=\s*[,;]|[ \t]*(?:\n|$))/gi,
  )) {
    if (masked.startsWith("const", binding.index)) programs.add(binding[1]!);
  }
  const found: string[] = [];
  for (const call of masked.matchAll(/\b(\w+)\s*\(\s*/g)) {
    const name = call[1]!;
    const alias = aliases.has(name);
    if (!alias && !launchName.test(name)) continue;
    const args = code.slice(call.index + call[0].length);
    const program = /^(\w+)\s*[,)]/.exec(args)?.[1];
    const bare = program && programs.has(program);
    aliasLaunch.lastIndex = 0;
    const renamed = alias && aliasLaunch.test("spawn(" + args);
    const shell =
      /^gitExecutable\s*\(\s*\)\s*,\s*(?:\[[^\]]*\]|\w+)\s*,\s*\{[^{}]*\bshell\s*:\s*true\b/.test(
        masked.slice(call.index + call[0].length),
      );
    const wrapped = launchesWrappedGit(
      args,
      masked.slice(call.index + call[0].length),
      programs,
    );
    if (
      shell ||
      renamed ||
      wrapped ||
      (bare && !resolves(name, source, new Set()))
    )
      found.push(
        `${source.path}:${code.slice(0, call.index).split("\n").length}: Git`,
      );
  }
  return found;
}

function violations(file: string, text: string): string[] {
  if (file === "src/adapters/process/resolve.ts") return [];
  const code = text.replace(/^[ \t]*(?:\/\/|\/\*|\*)[^\n]*/gm, "");
  const source = { path: file, text: code };
  const direct = [...code.matchAll(LAUNCH)]
    .filter((match) => !resolves(match[1]!, source, new Set()))
    .map((m) => `${file}:${code.slice(0, m.index).split("\n").length}: Git`);
  return [...direct, ...indirectLaunches(source)];
}
function scan(directory: string, relative: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = `${relative}/${entry.name}`,
      path = join(directory, entry.name);
    return entry.isDirectory()
      ? scan(path, file)
      : entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)
        ? violations(file, readFileSync(path, "utf8"))
        : [];
  });
}
test("Git launch programs in src, tools and templates use the shared resolver", () => {
  expect(
    ["src", "tools", "templates"].flatMap((dir) => scan(join(root, dir), dir)),
  ).toEqual([]);
}, 30_000);
test("Git launch guard catches direct APIs and program-taking helpers with file:line", () => {
  for (const call of [
    ..."spawn spawnSync execFile execFileSync command"
      .split(" ")
      .map((name) => `${name}("git", [])`),
    'exec("git status")',
    'execSync("git status")',
    'Bun.spawn(["git", "status"])',
    'Bun.spawnSync({cmd:["git", "status"]})',
    ..."spawnSync(program, [])|Bun.spawn([program])|Bun.spawnSync([program])|Bun.spawn({cmd:[program]})|Bun.spawnSync({cmd:[program]})"
      .split("|")
      .map(
        (launch) =>
          `run("git", []); function run(program) {\n const unused = gitExecutable(); return ${launch};\n}`,
      ),
    'launcher("git.exe", [])',
    'runner.launch("git.cmd", [])',
    "run(['git.bat', ...args])",
  ])
    expect(violations("templates/hook.cjs", `// sample\n${call}`)).toEqual([
      "templates/hook.cjs:2: Git",
    ]);
  for (const file of ["src/a.cts", "tools/a.ts", "templates/a.mjs"])
    expect(violations(file, 'run("git", [])')).toHaveLength(1);
  expect(
    violations(
      "tools/a.ts",
      'import {runCommand} from "./run-command.ts"; run(gitExecutable(), []); resolveExecutable("git", env, platform, probe); command("git", []); function command(program) {\n return runCommand(program, [], {});\n} launcher("git"); function launcher(program) {\n const selected = gitExecutable(); return Bun.spawn([selected]);\n} launch("git"); function launch(program) {\n const selected = gitExecutable(); return Bun.spawn({cmd:[selected]});\n}',
    ),
  ).toEqual([]);
  expect(violations("tools/a.ts", '// run("git", [])')).toEqual([]);
}, 30_000);

for (const call of [
  'const program = "git"; spawnSync(program, args)',
  'import { spawnSync as start } from "node:child_process"; start("git", args)',
  "spawnSync(gitExecutable(), args, { shell: true })",
]) {
  test(`Git launch refuses ${call}`, () => {
    expect(violations("tools/a.ts", call)).toEqual(["tools/a.ts:1: Git"]);
  }, 30_000);
}

test("resolved Git runs directly with shell disabled or omitted", () => {
  for (const program of ["gitExecutable()", '"/usr/bin/git"']) {
    for (const options of ["", ", { shell: false }"])
      expect(
        violations("tools/a.ts", `spawnSync(${program}, args${options})`),
      ).toEqual([]);
  }
}, 30_000);

const BEHIND_WRAPPER = [
  "sudo -u name git status",
  "sudo -uname git status",
  "sudo --user name git status",
  "sudo --user=name git status",
  "sudo -nu name git status",
  "sudo -u name A=b git status",
  "sudo -u name -- git status",
  "env git status",
  "env A=b -u X git",
  "env -u X A=b git status",
  "env -uX git status",
  "env --unset=X git status",
  "env --unset X -C dir -- A=b git status",
  "env -S 'git status'",
  "env '--split-string=A=b git status'",
  "/usr/bin/env git status",
  "exec -a name git status",
  "exec -aname git status",
  "exec -- git status",
  "time -p git status",
  "time -o file -f %e git status",
  "time -ofile --format=%e git status",
  "time --output file git status",
  "nice git status",
  "nice -n 5 git",
  "nice -n5 git",
  "nice -5 git",
  "nice --adjustment=5 git",
  "timeout 5 git status",
  "timeout -s KILL 5 git",
  "timeout -sKILL -k 1 5 git",
  "timeout --signal=KILL --kill-after 1 5 git",
  "timeout --sig KILL 5 git",
  "timeout -- 5 git",
  "setsid -w git status",
  "stdbuf -oL git",
  "stdbuf -o L -e0 git",
  "stdbuf --output=L --error 0 git",
  "ionice -c 2 -n7 git",
  "ionice --class idle git",
  "sudo -u name env A=b timeout -s KILL 5 nice -n 5 git status",
  "setsid -- stdbuf -oL -- ionice -c3 -- git.exe status",
];
const NOT_LAUNCHED = [
  "timeout 5 echo git",
  "timeout git ls",
  "timeout -s git 5 ls",
  "sudo -u git ls",
  "sudo -ugit ls",
  "sudo --user=git ls",
  "sudo --user git ls",
  "sudo -u name -- ls git",
  "sudo -l git",
  "sudo -nl git",
  "sudo --edit git",
  "env -u git ls",
  "env A=git ls",
  "env -C git -- ls",
  "env -S 'ls git'",
  "exec -a git ls",
  "time -o git ls",
  "nice -n 5 cat git",
  "setsid cat git",
  "stdbuf -o git ls",
  "ionice -p 1 git",
  "ionice -c 3 cat git",
  "sudo -u git env -u git timeout 5 ls git",
  "timeout 5 /usr/bin/git status",
];
function launchForms(command: string): string[] {
  const words = [...command.matchAll(/'([^']*)'|(\S+)/g)].map(
    (word) => word[1] ?? word[2]!,
  );
  const list = words.map((word) => JSON.stringify(word));
  return [
    `exec(${JSON.stringify(command)})`,
    `spawnSync(${list[0]}, [${list.slice(1).join(", ")}], { cwd })`,
    `Bun.spawn([${list.join(", ")}])`,
    `Bun.spawnSync({ cwd, cmd: [${list.join(", ")}] })`,
  ];
}
for (const command of BEHIND_WRAPPER)
  test(`Git launch refuses Git behind ${command}`, () => {
    for (const call of launchForms(command))
      expect([call, violations("tools/a.ts", call)]).toEqual([
        call,
        ["tools/a.ts:1: Git"],
      ]);
  }, 30_000);
for (const command of NOT_LAUNCHED)
  test(`Git launch allows ${command}`, () => {
    for (const call of launchForms(command))
      expect([call, violations("tools/a.ts", call)]).toEqual([call, []]);
  }, 30_000);
for (const call of [
  'spawn("sudo", ["-u", user, "git", ...args])',
  'spawn("timeout", [String(limit(1, 2)), "git"])',
  "exec(`sudo -u ${user} git status`)",
  'exec("cd x && sudo git status")',
  'exec("ls; timeout 5 git status | cat")',
  'exec("(env A=b git status)")',
  'exec("env A=\\"b c\\" git status")',
  'const program = "git"; spawnSync("nice", ["-n", "5", program])',
  'import { spawn as start } from "node:child_process"; start("setsid", ["git"])',
])
  test(`Git launch refuses wrapped ${call}`, () => {
    expect(violations("tools/a.ts", call)).toEqual(["tools/a.ts:1: Git"]);
  }, 30_000);
for (const call of [
  'spawn("timeout", ["5", gitExecutable(), "status"])',
  'spawn("sudo", ["-u", user, tool, "git"])',
  'spawn("sudo", [...options, "git"])',
  'spawn("ls", ["sudo", "git"])',
  'exec("timeout 5 ls; echo git")',
])
  test(`Git launch allows wrapped ${call}`, () => {
    expect(violations("tools/a.ts", call)).toEqual([]);
  }, 30_000);
