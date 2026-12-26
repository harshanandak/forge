import {
  laneBin as bin,
  laneCli,
  laneCommands,
  laneDeviceRoot,
  laneGit,
  laneRepository,
  removeLaneDeviceRoot,
} from "./lane-repository-fixture.ts";
import { expect } from "bun:test";
import { childStdoutSync } from "./child-stdout-fixture.ts";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { nodeDeviceIdentity } from "../../../src/adapters/fs/device-identity.ts";
import { delimiter, join, resolve } from "node:path";
import { projectTemp } from "../../support/project-temp.ts";

export let root: string;
export let repo: string;
export let origin: string;
let commands: Promise<Awaited<ReturnType<typeof laneCommands>>> | undefined;
let device: string;
let sequence = 0;
export const brief = ".worktrees/briefs/lane.md";
export const git = (args: string[], cwd = repo) => laneGit(args, cwd);
async function commandSet() {
  commands ??= laneCommands(root, repo, device).catch((error: unknown) => {
    commands = undefined;
    throw error;
  });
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
) {
  return laneCli(root, cwd, args, session, {
    PATH: path,
    FORGE_DEVICE_ID: device,
  });
}
export function spawnedCall(
  op: string,
  input: unknown,
  session = "lane-acceptance",
) {
  return spawnedCli(
    [...op.split("."), "--input", JSON.stringify(input)],
    repo,
    session,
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
        FORGE_DEVICE_ROOT: laneDeviceRoot(root),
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
  root = realpathSync(mkdtempSync(join(projectTemp(), "forge-lane-cli-")));
  ({ repo, origin } = laneRepository(root, brief, { max: 1, checkExit: 0 }));
  writeFileSync(
    join(root, "bin/forge"),
    `#!/bin/sh\nexec node "${bin.replaceAll("\\", "/")}" "$@"\n`,
  );
  chmodSync(join(root, "bin/forge"), 0o755);
  device = nodeDeviceIdentity(laneDeviceRoot(root)).acquire();
}
export async function teardown() {
  const open = commands;
  commands = undefined;
  sequence = 0;
  try {
    if (open !== undefined) await (await open).dispose();
  } finally {
    if (root !== undefined) {
      removeLaneDeviceRoot(root);
      rmSync(root, { recursive: true, force: true });
    }
  }
}
