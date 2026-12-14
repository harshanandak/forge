import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalCli } from "../local-cli.ts";

type Engine = typeof import("../../src/assembly/engine.ts");

const { createForgeEngine, engineWorkspaceKey } = (await import(
  new URL("../../dist/src/assembly/engine.js", import.meta.url).href
)) as Engine;

const workConfig = (enabled: boolean) =>
  `schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: ${enabled}\n`;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-engine-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const device = join(root, "d");
  const project = async (name: string, titles: readonly string[]) => {
    const path = join(root, name);
    mkdirSync(join(path, ".forge"), { recursive: true });
    writeFileSync(join(path, ".forge/config.yaml"), workConfig(true));
    for (const title of titles) {
      const created = await runLocalCli(path, device, [
        "issue",
        "create",
        "--input",
        JSON.stringify({ title }),
        "--json",
      ]);
      expect(created.status, created.stdout).toBe(0);
    }
    return path;
  };
  const engine = createForgeEngine();
  cleanups.push(() => engine.close());
  const env = { ...process.env, FORGE_DEVICE_ROOT: device } as Record<
    string,
    string
  >;
  const call = (cwd: string, argv: readonly string[]) =>
    engine.run({ argv, cwd, env });
  return { root, device, project, call };
}

const titles = (stdout: string): string[] =>
  (
    JSON.parse(stdout) as { result: { items: { title: string }[] } }
  ).result.items
    .map((item) => item.title)
    .sort();

test("integration: a warm engine answers reads per caller folder like the in-process CLI", async () => {
  const { device, project, call } = fixture();
  const alpha = await project("alpha", ["a1", "a2"]);
  const beta = await project("beta", ["b1"]);
  const ownCwd = process.cwd();
  const ownPath = process.env.PATH;
  const listed = await call(alpha, ["issue", "list", "--json"]);
  const other = await call(beta, ["issue", "list", "--json"]);
  const local = await runLocalCli(alpha, device, ["issue", "list", "--json"]);
  if (listed.kind !== "done" || other.kind !== "done")
    throw new Error(`engine did not answer: ${JSON.stringify(listed)}`);
  expect(listed.exitCode).toBe(0);
  expect(titles(listed.stdout)).toEqual(["a1", "a2"]);
  expect(titles(other.stdout)).toEqual(["b1"]);
  expect(titles(listed.stdout)).toEqual(titles(local.stdout));
  expect(process.cwd()).toBe(ownCwd);
  expect(process.env.PATH).toBe(ownPath);
}, 120_000);

test("integration: a warm engine declines a write and runs nothing", async () => {
  const { project, call } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const created = await call(alpha, [
    "issue",
    "create",
    "--input",
    JSON.stringify({ title: "not here" }),
    "--json",
  ]);
  expect(created).toEqual({
    v: 1,
    kind: "decline",
    reason: "writes:issue.create",
  });
  expect(await call(alpha, ["--hook", "issue.list"])).toEqual({
    v: 1,
    kind: "decline",
    reason: "stdio",
  });
  const listed = await call(alpha, ["issue", "list", "--json"]);
  if (listed.kind !== "done") throw new Error("list was not answered");
  expect(titles(listed.stdout)).toEqual(["a1"]);
}, 120_000);

test("integration: a warm engine declines a leased operation before resolving identity", async () => {
  const { project, call } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const listed = await call(alpha, ["issue", "list", "--json"]);
  if (listed.kind !== "done") throw new Error("list was not answered");
  const [issue] = (
    JSON.parse(listed.stdout) as { result: { items: { id: string }[] } }
  ).result.items;
  if (issue === undefined) throw new Error("no seeded issue");
  expect(await call(alpha, ["issue", "claim", issue.id, "--json"])).toEqual({
    v: 1,
    kind: "decline",
    reason: "leased",
  });
}, 120_000);

test("integration: warm workspaces split on environment the assembly captures once", () => {
  const base = { PATH: "/one", HOME: "/home/a" };
  const key = (env: Record<string, string>) =>
    engineWorkspaceKey("/project", "/device", env);
  expect(key({ ...base, PATH: "/two" })).toBe(key(base));
  expect(key({ ...base, DO_NOT_TRACK: "1" })).not.toBe(key(base));
  expect(key({ ...base, HOME: "/home/b" })).not.toBe(key(base));
}, 30_000);

test("integration: a warm engine sees config edited between calls", async () => {
  const { project, call } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const list = () => call(alpha, ["issue", "list", "--json"]);
  expect(await list()).toMatchObject({ kind: "done", exitCode: 0 });
  writeFileSync(join(alpha, ".forge/config.yaml"), workConfig(false));
  const disabled = await list();
  expect(disabled.kind === "done" && disabled.exitCode !== 0).toBe(true);
  writeFileSync(join(alpha, ".forge/config.yaml"), workConfig(true));
  expect(await list()).toMatchObject({ kind: "done", exitCode: 0 });
}, 120_000);

test("integration: a folder that becomes a linked worktree is read from the shared store", async () => {
  const { root, project, call } = fixture();
  const main = await project("main", ["shared"]);
  const git = (cwd: string, args: readonly string[]) => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { cwd, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
  };
  git(main, ["init", "-q", "-b", "main"]);
  git(main, ["add", ".forge/config.yaml"]);
  git(main, ["commit", "-q", "-m", "config"]);
  const linked = join(root, "linked");
  mkdirSync(linked);
  expect((await call(linked, ["issue", "list", "--json"])).kind).toBe("done");
  git(main, ["worktree", "add", "-q", linked]);
  const listed = await call(linked, ["issue", "list", "--json"]);
  if (listed.kind !== "done") throw new Error("list was not answered");
  expect(titles(listed.stdout)).toEqual(["shared"]);
}, 120_000);
