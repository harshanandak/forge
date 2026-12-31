import {
  laneBin as bin,
  laneCli,
  laneCommands,
  laneGit,
  laneRepository,
} from "./lane-repository-fixture.ts";
import { expect } from "bun:test";
import { childStdoutSync } from "./child-stdout-fixture.ts";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { nodeDeviceIdentity } from "../../../src/adapters/fs/device-identity.ts";
import { delimiter, join, resolve } from "node:path";

export let root: string;
export let repo: string;
export let origin: string;
let commands: Promise<Awaited<ReturnType<typeof laneCommands>>> | undefined;
let device: string;
let sequence = 0;
let gitBin: string | undefined;
function searchPath(path = process.env.PATH) {
  return gitBin ? [gitBin, path].join(delimiter) : path;
}
export const brief = ".worktrees/briefs/lane.md";
export const git = (args: string[], cwd = repo) => laneGit(args, cwd);
async function commandSet() {
  commands ??= laneCommands(root, repo, device, undefined, searchPath()).catch(
    (error: unknown) => {
      commands = undefined;
      throw error;
    },
  );
  return commands;
}
export async function cli(args: string[], session = "lane-acceptance") {
  return (await commandSet()).cli(args, session);
}
export function spawnedCli(
  args: string[],
  cwd = repo,
  session = "lane-acceptance",
  path = process.env.PATH,
  nodeArgs: readonly string[] = [],
) {
  return laneCli(
    root,
    cwd,
    args,
    session,
    {
      PATH: searchPath(path),
      FORGE_DEVICE_ID: device,
    },
    nodeArgs,
  );
}
export function spawnedStart(id: string, extra = {}) {
  return spawnedCli([
    "lane",
    "start",
    "--input",
    JSON.stringify({ id, branch: `feat/${id}`, brief, ...extra }),
  ]);
}
export function helper(args: string[]) {
  const result = childStdoutSync(
    process.execPath,
    [resolve(import.meta.dirname, "../../../tools/lane.ts"), ...args],
    {
      cwd: repo,
      env: {
        ...process.env,
        PATH: join(root, "bin") + delimiter + process.env.PATH,
        FORGE_DEVICE_ROOT: join(root, "device"),
        FORGE_DEVICE_ID: device,
        FORGE_SESSION: "lane-acceptance",
      },
      timeout: 20000,
    },
  );
  expect(result.error).toBeUndefined();
  return JSON.parse(result.stdout) as {
    verdict: string;
    lanes: { issue: string }[];
  };
}
export async function call(op: string, input: unknown) {
  return cli([...op.split("."), "--input", JSON.stringify(input)]);
}
export async function issue() {
  const created = await call("issue.create", { title: `Lane ${++sequence}` });
  expect(created.ok, JSON.stringify(created)).toBe(true);
  return String(created.result.id);
}
export async function start(id: string, extra = {}) {
  return call("lane.start", { id, branch: `feat/${id}`, brief, ...extra });
}
export async function configure(max: number, base?: string) {
  const current = await cli(["config", "show"]);
  const result = await call("config.apply", {
    expectRevision: current.result.revision,
    patch: [
      {
        op: "set",
        path: "/blocks/work/config/lanes",
        value: { max, ...(base ? { base } : {}) },
      },
    ],
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
}
export async function setup() {
  const open = commands;
  commands = undefined;
  sequence = 0;
  if (open !== undefined) await (await open).dispose();
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-lane-cli-")));
  ({ repo, origin } = laneRepository(root, brief, { max: 1, checkExit: 0 }));
  if (process.platform === "win32") {
    const binDir = resolve(git(["--exec-path"]), "../../bin");
    if (existsSync(join(binDir, "git.exe"))) gitBin = binDir;
  }
  writeFileSync(
    join(root, "bin/forge"),
    `#!/bin/sh\nexec node "${bin.replaceAll("\\", "/")}" "$@"\n`,
  );
  chmodSync(join(root, "bin/forge"), 0o755);
  device = nodeDeviceIdentity(join(root, "device")).acquire();
}
export async function teardown() {
  const open = commands;
  commands = undefined;
  sequence = 0;
  try {
    if (open !== undefined) await (await open).dispose();
  } finally {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
}

export function countGit(file: string) {
  const moduleUrl = (source: string) =>
    `data:text/javascript,${encodeURIComponent(source)}`;
  const runner = new URL(
    "../../../dist/src/adapters/process/run.js",
    import.meta.url,
  ).href;
  const wrapper = moduleUrl(`
    export * from ${JSON.stringify(runner)};
    import { runProcess as run } from ${JSON.stringify(runner)};
    import { appendFileSync } from "node:fs";
    import { basename } from "node:path";
    export function runProcess(executable, args, ...tail) {
      if (["git", "git.exe"].includes(basename(executable).toLowerCase()))
        appendFileSync(${JSON.stringify(file)}, args.slice(0, 2).join(" ") + "\\n");
      return run(executable, args, ...tail);
    }
  `);
  return [
    "--import",
    moduleUrl(`
    import { registerHooks } from "node:module";
    const wrapper = ${JSON.stringify(wrapper)};
    registerHooks({ resolve(name, context, next) {
      const found = next(name, context);
      return found.url.endsWith("/adapters/process/run.js") && context.parentURL !== wrapper
        ? { ...found, url: wrapper } : found;
    } });
  `),
  ];
}
