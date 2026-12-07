import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acceptanceTable } from "./lane-brief-fixture.ts";

type LaneReply = {
  exit: number | null;
  ok: boolean;
  result: Record<string, unknown>;
  error?: { code: string; message: string };
};

const built = (name: string) =>
  new URL(`../../../dist/src/${name}.js`, import.meta.url).href;
const { createProcessPort, processStartTime, proveAdvisoryGit } = (await import(
  built("adapters/process/index")
)) as typeof import("../../../src/adapters/process/index.ts");
export { processStartTime };

const compatGitDir = (() => {
  if (process.platform !== "linux") return undefined;
  try {
    const probe = spawnSync("/usr/bin/git", ["--no-lazy-fetch", "--version"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    if (probe.status === 0) return undefined;
  } catch {
    return undefined;
  }
  const homeBase = process.env.HOME ?? process.env.USERPROFILE ?? tmpdir();
  const dir = join(homeBase, ".cache", "forge-git-compat");
  mkdirSync(dir, { recursive: true });
  const wrapper = join(dir, "git");
  writeFileSync(
    wrapper,
    '#!/usr/bin/python3\nimport sys, os\nargs = [a for a in sys.argv[1:] if a != "--no-lazy-fetch"]\nos.execv("/usr/bin/git", ["/usr/bin/git"] + args)\n',
  );
  chmodSync(wrapper, 0o755);
  const current = process.env.PATH ?? process.env.Path ?? "";
  process.env.PATH = dir + delimiter + current;
  return dir;
})();
void compatGitDir;

export async function advisoryGitAvailable(
  repo: string,
  overrides: NodeJS.ProcessEnv = {},
): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const { createGitScope, gitCapability } = (await import(
    built("assembly/providers")
  )) as typeof import("../../../src/assembly/providers.ts");
  const { realFileProbe } = (await import(
    built("adapters/process/resolve")
  )) as typeof import("../../../src/adapters/process/resolve.ts");
  const env = Object.fromEntries(
    Object.entries({ ...process.env, ...overrides }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const port = createProcessPort({ probe: { ...realFileProbe } });
  const git = gitCapability(port, env, createGitScope(repo)).executable();
  if (git.kind !== "resolved") return false;
  const signal = new AbortController().signal;
  return Boolean(await proveAdvisoryGit(git, "linux", signal));
}

export const laneBin = fileURLToPath(
  new URL("../../../dist/bin/forge.js", import.meta.url),
);

export function laneCli(
  root: string,
  cwd: string,
  args: string[],
  session: string,
  env: NodeJS.ProcessEnv = {},
  nodeArgs: readonly string[] = [],
  input?: string,
) {
  const result = spawnSync("node", [...nodeArgs, laneBin, ...args], {
    cwd,
    input,
    env: {
      ...process.env,
      ...env,
      FORGE_DEVICE_ROOT: join(root, "device"),
      FORGE_SESSION: session,
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
  });
  expect(result.error).toBeUndefined();
  return { ...JSON.parse(result.stdout), exit: result.status } as LaneReply;
}

export function laneGit(args: string[], cwd: string) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

export function landFixtureMerge(
  repo: string,
  head: string,
  firstParent?: string,
) {
  const git = (args: string[]) => laneGit(args, repo);
  const tree = `${head}^{tree}`;
  const base =
    firstParent ?? git(["commit-tree", tree, "-p", head, "-m", "Advance main"]);
  const merge = git([
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    head,
    "-m",
    "Land fixture PR",
  ]);
  git(["push", "origin", `${merge}:refs/heads/main`]);
  return merge;
}

export const laneBrief =
  "Goal|Acceptance test|Files|Forbidden actions|Stop point|Prior art"
    .split("|")
    .map(
      (name) =>
        `## ${name}\nConcrete content.\n${name === "Acceptance test" ? acceptanceTable : ""}\n`,
    )
    .join("\n");

export function laneRepository(
  root: string,
  brief: string,
  options: {
    ignore?: string;
    max?: number;
    base?: string;
    checkExit?: number;
    configure?: (config: string) => string;
  } = {},
) {
  const origin = join(root, "origin.git"),
    repo = join(root, "project");
  laneGit(["init", "--bare", "--initial-branch=main", origin], root);
  laneGit(
    [
      "clone",
      "-c",
      "user.name=Lane test",
      "-c",
      "user.email=lane@example.test",
      origin,
      repo,
    ],
    root,
  );
  writeFileSync(join(repo, "tracked"), "base\n");
  if (options.ignore) writeFileSync(join(repo, ".gitignore"), options.ignore);
  if (!options.configure) laneGit(["add", "."], repo);
  mkdirSync(join(repo, ".forge"));
  const config =
    `schemaVersion: forge.config/1\nblocks:\n  work:\n    source: { builtin: forge/work }\n    bind: { state: core }\n    config: { idPrefix: sample, lanes: ${JSON.stringify({ max: options.max ?? 3, base: options.base })} }\n` +
    (options.checkExit === undefined
      ? ""
      : `  check:\n    source: { builtin: forge/check }\n    bind: { state: core }\n    config: { commands: { acceptance: { argv: ["node", "-e", "process.exit(${options.checkExit})"] } } }\n`);
  writeFileSync(
    join(repo, ".forge/config.yaml"),
    options.configure?.(config) ?? config,
  );
  if (options.configure) laneGit(["add", "."], repo);
  laneGit(["commit", "-m", "base"], repo);
  laneGit(["push", "origin", "main"], repo);
  laneGit(["remote", "set-head", "origin", "main"], repo);
  mkdirSync(join(repo, ".worktrees/briefs"), { recursive: true });
  writeFileSync(join(repo, brief), laneBrief);
  mkdirSync(join(root, "bin"));
  return { repo, origin };
}

export function pullFiles(root: string) {
  const dir = join(root, "bin");
  const posix = dir.replaceAll("\\", "/");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\nif [ "$1" = api ]; then cat "${posix}/checks.json"; else cat "${posix}/pull.json"; fi\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  writeFileSync(
    join(dir, "gh.cmd"),
    '@echo off\r\nif "%~1"=="api" (type "%~dp0checks.json") else (type "%~dp0pull.json")\r\n',
  );
}

export async function laneCommands(
  root: string,
  repo: string,
  device?: string,
) {
  const { createAssembly, localContext } = (await import(
    built("assembly/index")
  )) as typeof import("../../../src/assembly/index.ts");
  const { runCli } = (await import(
    built("surface/cli")
  )) as typeof import("../../../src/surface/cli.ts");
  const deviceRoot = join(root, "device");
  const env = {
    PATH: "",
    ...process.env,
    ...(device && { FORGE_DEVICE_ID: device }),
  };
  env.PATH = [join(root, "bin"), process.env.PATH ?? process.env.Path].join(
    delimiter,
  );
  const assembly = await createAssembly({
    root: repo,
    deviceRoot,
    oneShot: true,
    providers: { env },
  });
  const controller = new AbortController();
  const active = new Set<Promise<unknown>>();
  const catalog: typeof assembly.catalog = {
    ...assembly.catalog,
    invoke(request) {
      controller.signal.throwIfAborted();
      const running = assembly.catalog.invoke(request, controller.signal);
      active.add(running);
      void running.finally(() => active.delete(running)).catch(() => undefined);
      return running;
    },
  };
  const cli = async (args: string[], session = "coordinator") => {
    const context = localContext(
      assembly,
      { kind: "human", id: "local-cli" },
      session,
    );
    const response = await runCli(catalog, args, {
      caller: "human",
      context: {
        ...context,
        session: {
          ...context.session,
          id: session,
          device: device ?? "lane-fixture",
        },
      },
    });
    controller.signal.throwIfAborted();
    return { ...response.envelope, exit: response.exitCode } as LaneReply;
  };
  const call = (op: string, input: object = {}, session?: string) =>
    cli([...op.split("."), "--input", JSON.stringify(input)], session);
  const good = async (op: string, input?: object, session?: string) => {
    const reply = await call(op, input, session);
    expect(reply.ok, JSON.stringify(reply)).toBe(true);
    expect(reply.exit).toBe(0);
    return reply.result;
  };
  let closing: Promise<void> | undefined;
  const dispose = () => {
    controller.abort();
    return (closing ??= Promise.allSettled(active).then(() =>
      assembly.close(),
    ));
  };
  return { call, cli, good, dispose };
}

type Commands = Awaited<ReturnType<typeof laneCommands>>;
const advisoryTemplates = new Map<string, string>();
function advisoryTemplate(brief: string, configure: string) {
  const key = brief + "\0" + configure;
  const cached = advisoryTemplates.get(key);
  if (cached) return cached;
  const templateRoot = realpathSync(
    mkdtempSync(join(tmpdir(), "forge-advisory-template-")),
  );
  const { repo } = laneRepository(templateRoot, brief);
  const path = join(repo, ".forge/config.yaml");
  if (configure) writeFileSync(path, readFileSync(path, "utf8") + configure);
  laneGit(["add", ".forge/config.yaml"], repo);
  laneGit(["commit", "-m", "advisory policy"], repo);
  laneGit(["push", "origin", "main"], repo);
  advisoryTemplates.set(key, templateRoot);
  return templateRoot;
}
export async function advisoryProject(
  brief: string,
  use: (commands: Commands, repo: string, root: string) => Promise<void>,
  configure = "",
) {
  const templateRoot = advisoryTemplate(brief, configure);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-advisory-")));
  let commands: Commands | undefined;
  try {
    cpSync(templateRoot, root, { recursive: true });
    const repo = join(root, "project");
    laneGit(["remote", "set-url", "origin", join(root, "origin.git")], repo);
    commands = await laneCommands(root, repo);
    await use(commands, repo, root);
  } finally {
    try {
      await commands?.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
