// [integration] Real package entry, Git projects and a linked checkout use isolated stores.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { runLocalCli } from "../local-cli.ts";
import { copySeededRoot } from "../seed-copy.ts";
import { removeQuietly, spawnBudget } from "../spawn-budget.ts";
import { NO_BACKGROUND_WORKTREE_PRUNE } from "../support/git-history.ts";

const repo = resolve(import.meta.dirname, "../..");
const config = JSON.stringify({
  schemaVersion: "forge.config/1",
  blocks: { work: { source: { builtin: "forge/work" } } },
});
const ENV_NAMES = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "TEMP",
  "TMP",
  "HOME",
];

let baselineDir: string | undefined;
const baselineRepos = new Map<string, string>();
function baselineRepo(origin: string): string {
  const known = baselineRepos.get(origin);
  if (known !== undefined) return known;
  baselineDir ??= mkdtempSync(join(tmpdir(), "forge-project-routing-base-"));
  const root = join(baselineDir, origin);
  const env: Record<string, string> = {};
  for (const name of ENV_NAMES)
    if (process.env[name] !== undefined) env[name] = process.env[name]!;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(baselineDir, "gitconfig");
  try {
    writeFileSync(env.GIT_CONFIG_GLOBAL, "");
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeFileSync(join(root, ".forge/config.yaml"), config);
    const budget = spawnBudget(30_000);
    budget.run("git init", "git", ["init", "--quiet"], { cwd: root, env }, 0);
    budget.run(
      "git remote add",
      "git",
      ["remote", "add", "origin", `https://example.invalid/team/${origin}.git`],
      { cwd: root, env },
      0,
    );
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  baselineRepos.set(origin, root);
  return root;
}
let install = "";
let bin = "";
beforeAll(() => {
  install = mkdtempSync(join(tmpdir(), "forge-project-routing-install-"));
  for (const folder of ["dist", "templates"])
    cpSync(join(repo, folder), join(install, folder), { recursive: true });
  cpSync(join(repo, "package.json"), join(install, "package.json"));
  symlinkSync(
    join(repo, "node_modules"),
    join(install, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const manifest = JSON.parse(
    readFileSync(join(install, "package.json"), "utf8"),
  ) as {
    bin: { forge: string };
  };
  bin = join(install, manifest.bin.forge);
}, 60_000);
afterAll(() => {
  if (baselineDir !== undefined) removeQuietly(baselineDir);
  if (install !== "") removeQuietly(install);
});

function fixture() {
  const sandbox = mkdtempSync(join(tmpdir(), "forge-project-routing-"));
  const budget = spawnBudget(30_000);
  const env: Record<string, string> = {};
  for (const name of ENV_NAMES)
    if (process.env[name] !== undefined) env[name] = process.env[name]!;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = join(sandbox, "gitconfig");
  writeFileSync(env.GIT_CONFIG_GLOBAL, "");
  env.FORGE_DEVICE_ROOT = join(sandbox, "device");
  const a = join(sandbox, "project-a");
  const b = join(sandbox, "project-b");
  function git(cwd: string, ...args: string[]) {
    return budget.run(
      "git " + args.join(" "),
      "git",
      [...NO_BACKGROUND_WORKTREE_PRUNE, ...args],
      { cwd, env },
      0,
    );
  }
  function project(root: string, origin: string) {
    mkdirSync(root, { recursive: true });
    copySeededRoot(baselineRepo(origin), root);
  }
  try {
    project(a, "acme");
    project(b, "beta");
    function call(cwd: string, args: string[], status = 0): ResultEnvelope {
      const reply = budget.run(
        "forge " + args.join(" "),
        "node",
        [bin, ...args],
        {
          cwd,
          env: { ...env, FORGE_CWD: a },
        },
        status,
      );
      return JSON.parse(reply.stdout) as ResultEnvelope;
    }
    const create = (cwd: string, title: string) =>
      call(cwd, ["issue", "create", "--title", title]);
    const list = (cwd: string) => call(cwd, ["issue", "list"]);
    return { sandbox, a, b, env, git, project, call, create, list };
  } catch (error) {
    removeQuietly(sandbox);
    throw error;
  }
}

function seed(f: ReturnType<typeof fixture>) {
  expect(f.create(f.a, "Only A")).toMatchObject({
    ok: true,
    result: { id: "acme-1" },
  });
  expect(f.list(f.b)).toMatchObject({ ok: true, result: { items: [] } });
  expect(f.create(f.b, "Only B")).toMatchObject({
    ok: true,
    result: { id: "beta-1" },
  });
}

async function seedInProcess(f: ReturnType<typeof fixture>) {
  const run = async (root: string, args: string[]) => {
    const reply = await runLocalCli(
      root,
      f.env.FORGE_DEVICE_ROOT!,
      args,
      f.env,
    );
    expect(reply.status, reply.stdout).toBe(0);
    return JSON.parse(reply.stdout) as ResultEnvelope;
  };
  expect(
    await run(f.a, ["issue", "create", "--title", "Only A"]),
  ).toMatchObject({ ok: true, result: { id: "acme-1" } });
  expect(await run(f.b, ["issue", "list"])).toMatchObject({
    ok: true,
    result: { items: [] },
  });
  expect(
    await run(f.b, ["issue", "create", "--title", "Only B"]),
  ).toMatchObject({ ok: true, result: { id: "beta-1" } });
}

function expectIssues(f: ReturnType<typeof fixture>) {
  for (const [cwd, id, title] of [
    [f.a, "acme-1", "Only A"],
    [f.b, "beta-1", "Only B"],
  ] as const) {
    const listed = f.list(cwd);
    expect(listed.ok).toBe(true);
    const result = listed.result as { items: { id: string; title: string }[] };
    expect(result.items.map(({ id, title }) => ({ id, title }))).toEqual([
      { id, title },
    ]);
  }
}

function snapshot(f: ReturnType<typeof fixture>) {
  return [f.a, f.b].map((root) =>
    readFileSync(join(root, ".forge/state.sqlite")),
  );
}

test("the shipped bin keeps A and B isolated from its install location and an unrelated cwd default", () => {
  const f = fixture();
  try {
    seed(f);
    expectIssues(f);
    expect(existsSync(join(install, ".forge"))).toBe(false);
  } finally {
    removeQuietly(f.sandbox);
  }
}, 30_000);

test("a linked checkout shares A's store while B keeps its own store", async () => {
  const f = fixture();
  try {
    await seedInProcess(f);
    f.git(f.a, "add", ".forge/config.yaml");
    f.git(
      f.a,
      "-c",
      "user.name=Forge Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "Project configuration",
    );
    const linked = join(f.sandbox, "linked-a");
    f.git(f.a, "worktree", "add", "--detach", linked, "HEAD");
    expect(f.list(linked)).toMatchObject({
      ok: true,
      result: { items: [{ id: "acme-1", title: "Only A" }] },
    });
    expect(f.create(linked, "From linked checkout")).toMatchObject({
      ok: true,
      result: { id: "acme-2" },
    });
    const listed = f.list(f.a).result as { items: { id: string }[] };
    expect(listed.items.map(({ id }) => id).sort()).toEqual([
      "acme-1",
      "acme-2",
    ]);
    expect(f.list(f.b)).toMatchObject({
      ok: true,
      result: { items: [{ id: "beta-1", title: "Only B" }] },
    });
    expect(existsSync(join(linked, ".forge/state.sqlite"))).toBe(false);
  } finally {
    removeQuietly(f.sandbox);
  }
}, 30_000);

for (const fault of ["config", "store"] as const) {
  test(`a broken ${fault} identifies the affected project and leaves both other stores untouched`, async () => {
    const f = fixture();
    try {
      await seedInProcess(f);
      const broken = join(f.sandbox, `broken-${fault}`);
      f.project(broken, "broken");
      const path = join(
        broken,
        ".forge",
        fault === "config" ? "config.yaml" : "state.sqlite",
      );
      if (fault === "config") writeFileSync(path, "blocks: [\n");
      else mkdirSync(path);
      const before = snapshot(f);
      const refused = f.call(
        broken,
        ["issue", "create", "--title", "Must refuse"],
        fault === "config" ? 6 : 1,
      );
      expect(snapshot(f)).toEqual(before);
      expectIssues(f);
      expect(existsSync(join(install, ".forge"))).toBe(false);
      if (fault === "config")
        expect(existsSync(join(broken, ".forge/state.sqlite"))).toBe(false);
      expect(refused).toMatchObject({
        ok: false,
        error:
          fault === "config"
            ? {
                code: "INPUT_INVALID",
                retry: "never",
                reconcileWith: "config.show",
              }
            : { code: "UNAVAILABLE", retry: "never" },
      });
      if (refused.ok)
        throw new Error("Broken project unexpectedly accepted the write");
      const project = realpathSync.native(broken);
      if (fault === "config") {
        expect(refused.error.message).toContain(
          `Project ${basename(project)}: .forge/config.yaml`,
        );
        for (const spelling of [project, project.replaceAll("\\", "/")])
          expect(JSON.stringify(refused.error)).not.toContain(
            JSON.stringify(spelling).slice(1, -1),
          );
      } else expect(refused.error.message).toContain(project);
    } finally {
      removeQuietly(f.sandbox);
    }
  }, 30_000);
}
