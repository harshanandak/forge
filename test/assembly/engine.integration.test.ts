import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalCli } from "../local-cli.ts";
import { NO_BACKGROUND_WORKTREE_PRUNE } from "../support/git-history.ts";

type Engine = typeof import("../../src/assembly/engine.ts");
type AssemblyIndex = typeof import("../../src/assembly/index.ts");
type Cli = typeof import("../../src/surface/cli.ts");
type FsAdapter = typeof import("../../src/adapters/fs/index.ts");

const { createForgeEngine, engineWorkspaceKey } = (await import(
  new URL("../../dist/src/assembly/engine.js", import.meta.url).href
)) as Engine;
const assemblyModule = (await import(
  new URL("../../dist/src/assembly/index.js", import.meta.url).href
)) as AssemblyIndex;
const { createAssembly, localContext } = assemblyModule;
const commandModule = (await import(
  new URL("../../dist/src/assembly/command.js", import.meta.url).href
)) as typeof import("../../src/assembly/command.ts");
const { runCli } = (await import(
  new URL("../../dist/src/surface/cli.js", import.meta.url).href
)) as Cli;

const fsAdapter = (await import(
  new URL("../../dist/src/adapters/fs/index.js", import.meta.url).href
)) as FsAdapter;

const workConfig = (enabled: boolean) =>
  `schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: ${enabled}\n`;

const prefixedWorkConfig = (prefix: string) =>
  `schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: true\n    config:\n      idPrefix: ${prefix}\n`;

const checkConfig = () =>
  `schemaVersion: forge.config/1\nblocks:\n  check:\n    source:\n      builtin: forge/check\n    enabled: true\n  work:\n    source:\n      builtin: forge/work\n    enabled: true\n`;

const memoryWorkConfig = (scope?: string) =>
  `schemaVersion: forge.config/1\nblocks:\n  memory:\n    source:\n      builtin: forge/memory\n    enabled: true\n${scope === undefined ? "" : `    config:\n      scope: ${scope}\n`}  work:\n    source:\n      builtin: forge/work\n    enabled: true\n`;

function ageTree(path: string): void {
  const old = new Date(Date.now() - 10_000);
  const visit = (entry: string): void => {
    const info = lstatSync(entry);
    if (info.isDirectory())
      for (const name of readdirSync(entry)) visit(join(entry, name));
    if (info.isSymbolicLink()) lutimesSync(entry, old, old);
    else utimesSync(entry, old, old);
  };
  visit(path);
}

function tryLink(target: string, link: string, type: "file" | "dir"): boolean {
  try {
    symlinkSync(
      target,
      link,
      type === "dir" && process.platform === "win32" ? "junction" : type,
    );
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "EPERM" && code !== "EACCES") throw error;
    console.warn(`skipped: this OS cannot create ${type} symlinks (${link})`);
    return false;
  }
}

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
  const call = (
    cwd: string,
    argv: readonly string[],
    environment: Record<string, string> = env,
  ) => engine.run({ argv, cwd, env: environment });
  const answered = (reply: Awaited<ReturnType<typeof call>>) => {
    if (reply.kind !== "done") throw new Error("engine did not answer");
    return reply;
  };
  const configured = (name: string, config: string) => {
    const path = join(root, name);
    mkdirSync(join(path, ".forge"), { recursive: true });
    writeFileSync(join(path, ".forge/config.yaml"), config);
    return path;
  };
  const compare = async (cwd: string, argv: readonly string[]) => {
    const warm = answered(await call(cwd, argv));
    const local = await runLocalCli(cwd, device, argv, env);
    expect([warm.exitCode, warm.stdout]).toEqual([local.status, local.stdout]);
    return warm;
  };
  const matches = async (cwd: string, argv: readonly string[]) => {
    await compare(cwd, argv);
  };
  return {
    root,
    device,
    project,
    configured,
    call,
    answered,
    matches,
    compare,
  };
}

const titles = (stdout: string): string[] =>
  (
    JSON.parse(stdout) as { result: { items: { title: string }[] } }
  ).result.items
    .map((item) => item.title)
    .sort();

const warningCount = (stdout: string, code: string): number =>
  (
    (JSON.parse(stdout) as { warnings?: readonly { code?: string }[] })
      .warnings ?? []
  ).filter((warning) => warning.code === code).length;

const environmentSnapshot = () => {
  const snapshot: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(process.env))
    snapshot[name] = value;
  return snapshot;
};

function restoreEnvironment(
  target: Readonly<Record<string, string | undefined>>,
): void {
  for (const name of Object.keys(process.env))
    if (!Object.hasOwn(target, name)) Reflect.deleteProperty(process.env, name);
  Object.assign(process.env, target);
}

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
  expect(await call(alpha, ["issue", "list", "--input", "-"])).toEqual({
    v: 1,
    kind: "decline",
    reason: "stdin",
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
  expect(key({ ...base, PATH: "/two" })).not.toBe(key(base));
  expect(key({ HOME: base.HOME, PATH: base.PATH })).toBe(key(base));
  expect(key({ ...base, FORGE_SESSION: "second" })).not.toBe(key(base));
  expect(key(base)).toMatch(/^[a-f0-9]{64}$/);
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

const git = (cwd: string, args: readonly string[]) => {
  const result = spawnSync(
    "git",
    [
      ...NO_BACKGROUND_WORKTREE_PRUNE,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
};

test("integration: overlapping why calls trace HEAD or decline across projects and environments", async () => {
  const { root, device, project, call } = fixture();
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    FORGE_DEVICE_ROOT: device,
  } as Record<string, string>;
  const trace = (cwd: string, session: string) =>
    call(cwd, ["why", "tracked.txt:1", "--json"], {
      ...env,
      FORGE_SESSION: session,
    });
  const setup = async (name: string) => {
    const cwd = await project(name, []);
    git(cwd, ["init", "-q"]);
    writeFileSync(join(cwd, "tracked.txt"), name);
    git(cwd, ["add", "tracked.txt"]);
    git(cwd, ["commit", "-qm", name]);
    return cwd;
  };
  const first = await setup("first");
  const second = await setup("second");
  const complete = (
    reply: Awaited<ReturnType<typeof trace>>,
    subject: string,
  ) => {
    if (reply.kind !== "done") throw new Error(reply.reason);
    expect(reply.exitCode).toBe(0);
    expect(JSON.parse(reply.stdout)).toMatchObject({
      ok: true,
      result: { commit: { status: "found", subject: { text: subject } } },
    });
  };
  for (const other of [second, first]) {
    const pair = [first, other];
    const read = (cwd: string, index: number) => trace(cwd, String(index));
    for (const [index, cwd] of pair.entries())
      complete(await read(cwd, index), cwd === first ? "first" : "second");
    const replies = await Promise.all(pair.map(read));
    expect(replies.some((reply) => reply.kind === "done")).toBe(true);
    for (const [index, reply] of replies.entries()) {
      if (reply.kind === "decline") expect(reply.reason).toBe("busy");
      else complete(reply, pair[index] === first ? "first" : "second");
    }
  }
}, 120_000);

test("integration: a folder that becomes a linked worktree is read from the shared store", async () => {
  const { root, project, call, matches } = fixture();
  const main = await project("main", ["shared"]);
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
  await matches(linked, ["issue", "list", "--json"]);
}, 120_000);

test("integration: a warm engine matches a fresh CLI after a config edit, delete and create", async () => {
  const { project, matches } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const config = join(alpha, ".forge/config.yaml");
  const list = ["issue", "list", "--json"];
  ageTree(alpha);
  await matches(alpha, list);
  writeFileSync(config, workConfig(false));
  await matches(alpha, list);
  rmSync(config);
  await matches(alpha, list);
  writeFileSync(config, workConfig(true));
  await matches(alpha, list);
}, 120_000);

test("integration: a warm engine matches a fresh CLI when the config becomes a link after reuse", async () => {
  const { root, project, call, answered, matches } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const list = ["issue", "list", "--json"];
  ageTree(alpha);
  expect(answered(await call(alpha, list)).exitCode).toBe(0);
  expect(answered(await call(alpha, list)).exitCode).toBe(0);
  const config = join(alpha, ".forge/config.yaml");
  const moved = join(root, "moved-config.yaml");
  renameSync(config, moved);
  if (!tryLink(moved, config, "file")) return;
  await matches(alpha, list);
}, 120_000);

test("integration: a warm engine matches a fresh CLI when the config folder becomes a link after reuse", async () => {
  const { root, configured, call, answered, matches } = fixture();
  const alpha = configured("alpha", checkConfig());
  const list = ["check", "list", "--json"];
  writeFileSync(
    join(alpha, "package.json"),
    `{"packageManager":"bun@1.4.4","scripts":{"test":"echo ok"}}`,
  );
  ageTree(alpha);
  expect(answered(await call(alpha, list)).exitCode).toBe(0);
  expect(answered(await call(alpha, list)).exitCode).toBe(0);
  const forge = join(alpha, ".forge");
  const moved = join(root, "moved-forge");
  const stamp = statSync(alpha).mtime;
  renameSync(forge, moved);
  if (!tryLink(moved, forge, "dir")) return;
  utimesSync(alpha, stamp, stamp);
  await matches(alpha, list);
}, 120_000);

test("integration: a warm engine matches a fresh CLI after a template edit", async () => {
  const { project, matches } = fixture();
  const alpha = await project("alpha", []);
  const template = join(alpha, "local.template.json");
  const write = (summary: string) =>
    writeFileSync(
      template,
      `{"schemaVersion":"forge.template/1","id":"local/test","version":"1.0.0","summary":"${summary}","config":{"schemaVersion":"forge.config/1","blocks":{}}}`,
    );
  write("one");
  ageTree(alpha);
  const show = [
    "template",
    "show",
    "--input",
    JSON.stringify({ template: "local.template.json" }),
    "--json",
  ];
  await matches(alpha, show);
  write("two");
  await matches(alpha, show);
}, 120_000);

test("integration: a warm engine matches a fresh CLI after a local block edit", async () => {
  const { configured, matches, call } = fixture();
  const alpha = configured(
    "alpha",
    "schemaVersion: forge.config/1\nblocks:\n  hello:\n    source:\n      path: ./block\n    enabled: true\n",
  );
  const block = join(alpha, "block");
  cpSync(new URL("../../examples/hello-block", import.meta.url), block, {
    recursive: true,
  });
  ageTree(alpha);
  const hello = (op: string) => [
    "hello",
    op,
    "--input",
    JSON.stringify({ name: "World" }),
    "--json",
  ];
  await call(alpha, hello("say"));
  for (const name of ["forge.block.json", "docs.json"]) {
    const path = join(block, name);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replaceAll("hello.say", "hello.shout"),
    );
  }
  await matches(alpha, hello("shout"));
}, 120_000);

test("integration: a warm engine matches a fresh CLI after a detection file is added and removed", async () => {
  const { configured, matches } = fixture();
  const alpha = configured("alpha", checkConfig());
  const manifest = join(alpha, "package.json");
  const write = () =>
    writeFileSync(
      manifest,
      `{"packageManager":"bun@1.4.4","scripts":{"test":"echo ok"}}`,
    );
  const list = ["check", "list", "--json"];
  write();
  ageTree(alpha);
  await matches(alpha, list);
  rmSync(manifest);
  await matches(alpha, list);
  write();
  await matches(alpha, list);
}, 120_000);

test("integration: a warm engine sees a package.json script edit after reuse", async () => {
  const { configured, call, answered } = fixture();
  const alpha = configured("alpha", checkConfig());
  const manifest = join(alpha, "package.json");
  const write = (script: string) =>
    writeFileSync(
      manifest,
      `{"packageManager":"bun@1.4.4","scripts":{${JSON.stringify(script)}:"echo ok"}}`,
    );
  write("test");
  ageTree(alpha);
  const commands = async () => {
    const reply = answered(await call(alpha, ["check", "list", "--json"]));
    expect(reply.exitCode, reply.stdout).toBe(0);
    return (JSON.parse(reply.stdout) as { result: { commands: string[] } })
      .result.commands;
  };
  expect(await commands()).toEqual(["test"]);
  expect(await commands()).toEqual(["test"]);
  write("lint");
  expect(await commands()).toEqual(["lint"]);
}, 120_000);

test("integration: a warm engine matches a fresh CLI when the target of a linked config folder leaves the project", async () => {
  const { root, configured, matches } = fixture();
  const alpha = configured("alpha", checkConfig());
  const list = ["check", "list", "--json"];
  writeFileSync(
    join(alpha, "package.json"),
    `{"packageManager":"bun@1.4.4","scripts":{"test":"echo ok"}}`,
  );
  const inside = join(alpha, "internal/forge");
  mkdirSync(join(alpha, "internal"));
  renameSync(join(alpha, ".forge"), inside);
  if (!tryLink(inside, join(alpha, ".forge"), "dir")) return;
  ageTree(alpha);
  await matches(alpha, list);
  await matches(alpha, list);
  const outside = join(root, "outside-forge");
  renameSync(inside, outside);
  if (!tryLink(outside, inside, "dir")) return;
  await matches(alpha, list);
}, 120_000);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "integration: a warm engine sees a package.json become readable after reuse",
  async () => {
    const { configured, matches } = fixture();
    const alpha = configured("alpha", checkConfig());
    const manifest = join(alpha, "package.json");
    writeFileSync(
      manifest,
      `{"packageManager":"bun@1.4.4","scripts":{"test":"echo ok"}}`,
    );
    chmodSync(manifest, 0o000);
    ageTree(alpha);
    const list = ["check", "list", "--json"];
    await matches(alpha, list);
    await matches(alpha, list);
    chmodSync(manifest, 0o600);
    await matches(alpha, list);
  },
  120_000,
);

test("integration: setup read through a linked package.json is never reused", async () => {
  const { configured, call, answered } = fixture();
  const alpha = configured("alpha", checkConfig());
  const target = join(alpha, "package-target.json");
  const manifest = join(alpha, "package.json");
  const write = (script: string) =>
    writeFileSync(
      target,
      `{"packageManager":"bun@1.4.4","scripts":{${JSON.stringify(script)}:"echo ok"}}`,
    );
  write("test");
  if (!tryLink(target, manifest, "file")) return;
  ageTree(alpha);
  const stamp = statSync(target).mtime;
  const commands = async () => {
    const reply = answered(await call(alpha, ["check", "list", "--json"]));
    expect(reply.exitCode, reply.stdout).toBe(0);
    return (JSON.parse(reply.stdout) as { result: { commands: string[] } })
      .result.commands;
  };
  expect(await commands()).toEqual(["test"]);
  expect(await commands()).toEqual(["test"]);
  write("lint");
  utimesSync(target, stamp, stamp);
  expect(await commands()).toEqual(["lint"]);
}, 120_000);

test("integration: a warm engine replays setup warnings byte-identically on reuse", async () => {
  const { project, call, answered } = fixture();
  const alpha = await project("alpha", ["a1"]);
  writeFileSync(
    join(alpha, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: true\n    config:\n      futureSetting: true\n",
  );
  ageTree(alpha);
  const argv = ["issue", "list", "--json"];
  const first = answered(await call(alpha, argv));
  const reused = answered(await call(alpha, argv));
  expect(first.exitCode).toBe(0);
  expect(first.stdout).toContain("CONFIG_KEY_IGNORED");
  expect(reused.stdout).toBe(first.stdout);
}, 120_000);

test("integration: a warm engine does not reuse setup captured inside the file timestamp window", async () => {
  const { project, call, answered, matches } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const config = join(alpha, ".forge/config.yaml");
  writeFileSync(config, prefixedWorkConfig("aaaa"));
  const stamp = new Date(Math.floor((Date.now() + 1500) / 1000) * 1000);
  utimesSync(config, stamp, stamp);
  const first = answered(await call(alpha, ["issue", "list", "--json"]));
  expect(first.stdout).toContain("aaaa-1");
  writeFileSync(config, prefixedWorkConfig("bbbb"));
  utimesSync(config, stamp, stamp);
  await matches(alpha, ["issue", "list", "--json"]);
  const reused = answered(await call(alpha, ["issue", "list", "--json"]));
  expect(reused.stdout).toContain("bbbb-1");
}, 120_000);

test("integration: a warm engine reuses unchanged setup and sees a same-size edit that keeps its modified time", async () => {
  const { project, call, answered } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const config = join(alpha, ".forge/config.yaml");
  const list = ["issue", "list", "--json"];
  writeFileSync(config, prefixedWorkConfig("aaaa"));
  ageTree(alpha);
  const stamp = statSync(config).mtime;
  let reads = 0;
  const nodeConfigFiles = fsAdapter.nodeConfigFiles;
  const counted = spyOn(fsAdapter, "nodeConfigFiles").mockImplementation(
    (root, options) => {
      const files = nodeConfigFiles(root, options);
      return {
        ...files,
        read(path, limits) {
          if (path === ".forge/config.yaml") reads += 1;
          return files.read(path, limits);
        },
      };
    },
  );
  cleanups.push(() => counted.mockRestore());
  const first = answered(await call(alpha, list));
  expect(first.stdout).toContain("aaaa-1");
  const warmed = reads;
  expect(warmed).toBeGreaterThan(0);
  const reused = answered(await call(alpha, list));
  expect(reused.stdout).toBe(first.stdout);
  expect(reads).toBe(warmed);
  writeFileSync(config, prefixedWorkConfig("bbbb"));
  utimesSync(config, stamp, stamp);
  const rebuilt = answered(await call(alpha, list));
  expect(rebuilt.stdout).toContain("bbbb-1");
}, 120_000);

test("integration: a warm catalog listing sees a block toggle after reuse", async () => {
  const { project, compare } = fixture();
  const alpha = await project("alpha", ["a1"]);
  ageTree(alpha);
  const config = join(alpha, ".forge/config.yaml");
  const list = ["issue", "list", "--json"];
  await compare(alpha, list);
  await compare(alpha, list);
  writeFileSync(config, workConfig(false));
  await compare(alpha, list);
  writeFileSync(config, workConfig(true));
  await compare(alpha, list);
}, 120_000);

test("integration: a warm catalog listing matches fresh fallback after project config breaks and repairs", async () => {
  const { configured, compare } = fixture();
  const alpha = configured("alpha", memoryWorkConfig());
  ageTree(alpha);
  const config = join(alpha, ".forge/config.yaml");
  const scope = ["memory", "scope", "--json"];
  const normal = await compare(alpha, scope);
  expect(warningCount(normal.stdout, "PROJECT_CONFIG_UNAVAILABLE")).toBe(0);
  await compare(alpha, scope);
  writeFileSync(config, "schemaVersion: forge.config/1\nblocks: 33\n");
  const broken = await compare(alpha, scope);
  expect(warningCount(broken.stdout, "PROJECT_CONFIG_UNAVAILABLE")).toBe(1);
  writeFileSync(config, memoryWorkConfig());
  const repaired = await compare(alpha, scope);
  expect(warningCount(repaired.stdout, "PROJECT_CONFIG_UNAVAILABLE")).toBe(0);
  expect(repaired.stdout).toBe(normal.stdout);
}, 120_000);

test("integration: a warm catalog listing matches fresh fallback after memory config breaks and repairs", async () => {
  const { configured, compare } = fixture();
  const alpha = configured("alpha", memoryWorkConfig("repo:override"));
  ageTree(alpha);
  const config = join(alpha, ".forge/config.yaml");
  const scope = ["memory", "scope", "--json"];
  const normal = await compare(alpha, scope);
  expect(warningCount(normal.stdout, "PROJECT_CONFIG_UNAVAILABLE")).toBe(0);
  await compare(alpha, scope);
  writeFileSync(config, memoryWorkConfig("33"));
  const broken = await compare(alpha, scope);
  expect(warningCount(broken.stdout, "PROJECT_CONFIG_UNAVAILABLE")).toBe(1);
  writeFileSync(config, memoryWorkConfig("repo:override"));
  const repaired = await compare(alpha, scope);
  expect(warningCount(repaired.stdout, "PROJECT_CONFIG_UNAVAILABLE")).toBe(0);
  expect(repaired.stdout).toBe(normal.stdout);
}, 120_000);

test("integration: a warm catalog listing replays unknown key warnings as often as a fresh engine", async () => {
  const { configured, compare } = fixture();
  const unknownWorkConfig =
    "schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\n    enabled: true\n    config:\n      futureSetting: true\n";
  const alpha = configured("alpha", unknownWorkConfig);
  ageTree(alpha);
  const config = join(alpha, ".forge/config.yaml");
  const list = ["issue", "list", "--json"];
  const first = await compare(alpha, list);
  const reused = await compare(alpha, list);
  expect(warningCount(first.stdout, "CONFIG_KEY_IGNORED")).toBe(1);
  expect(warningCount(reused.stdout, "CONFIG_KEY_IGNORED")).toBe(1);
  expect(reused.stdout).toBe(first.stdout);
  writeFileSync(config, workConfig(true));
  const cleared = await compare(alpha, list);
  expect(warningCount(cleared.stdout, "CONFIG_KEY_IGNORED")).toBe(0);
  writeFileSync(config, unknownWorkConfig);
  const restored = await compare(alpha, list);
  expect(warningCount(restored.stdout, "CONFIG_KEY_IGNORED")).toBe(1);
}, 120_000);

test("integration: one warm call checks a setup entry once across repeated listings", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", ["a1"]);
  ageTree(alpha);
  const assembly = await createAssembly({
    root: alpha,
    deviceRoot: device,
    singleFlight: true,
  });
  cleanups.push(() => assembly.close());
  const config = join(alpha, ".forge/config.yaml");
  const listed = () =>
    assembly.catalog
      .list("issue.list")
      .some((entry) => entry.op === "issue.list");
  await assembly.warmCall(() => {
    expect(listed()).toBe(true);
    writeFileSync(config, workConfig(false));
    const old = new Date(Date.now() - 10_000);
    utimesSync(config, old, old);
    expect(listed()).toBe(true);
    return Promise.resolve();
  });
  expect(listed()).toBe(false);
}, 120_000);

test("integration: one warm call reads a shared setup path once across cache entries", async () => {
  const { device, project } = fixture();
  const alpha = await project("alpha", ["a1"]);
  ageTree(alpha);
  const assembly = await createAssembly({
    root: alpha,
    deviceRoot: device,
    singleFlight: true,
  });
  cleanups.push(() => assembly.close());
  const config = join(alpha, ".forge/config.yaml");
  const argv = ["issue", "list", "--json"];
  const run = () =>
    runCli(assembly.catalog, argv, {
      caller: "human",
      context: localContext(assembly, { kind: "human", id: "local-cli" }),
    });
  const seeded = await run();
  expect(seeded.exitCode, seeded.stdout).toBe(0);
  await assembly.warmCall(async () => {
    expect(
      assembly.catalog
        .list("issue.list")
        .some((entry) => entry.op === "issue.list"),
    ).toBe(true);
    writeFileSync(config, workConfig(false));
    const old = new Date(Date.now() - 10_000);
    utimesSync(config, old, old);
    const reused = await run();
    expect(reused.exitCode, reused.stdout).toBe(0);
  });
  const checked = await run();
  expect(checked.exitCode).not.toBe(0);
}, 120_000);

test("integration: a warm engine restores the whole process environment after success and failure", async () => {
  const { root, device, project, call, answered } = fixture();
  const alpha = await project("alpha", ["a1"]);
  const original = environmentSnapshot();
  const added = "FORGE_ENGINE_TEST_ADDED";
  const missing = "FORGE_ENGINE_TEST_MISSING";
  const changed = "FORGE_ENGINE_TEST_CHANGED";
  try {
    delete process.env[added];
    process.env[missing] = "daemon";
    process.env[changed] = "daemon";
    const before = environmentSnapshot();
    const client: Record<string, string> = {};
    for (const [name, value] of Object.entries(before))
      if (value !== undefined) client[name] = value;
    client.FORGE_DEVICE_ROOT = device;
    client[added] = "client";
    client[changed] = "client";
    delete client[missing];
    const done = answered(
      await call(alpha, ["issue", "list", "--json"], client),
    );
    expect(done.exitCode, done.stdout).toBe(0);
    expect(environmentSnapshot()).toEqual(before);
    const failed = await call(
      join(root, "missing"),
      ["issue", "list", "--json"],
      client,
    );
    expect(failed).toEqual({ v: 1, kind: "decline", reason: "error" });
    expect(environmentSnapshot()).toEqual(before);
  } finally {
    restoreEnvironment(original);
  }
}, 120_000);

for (const order of [
  ["one", "two"],
  ["two", "one"],
] as const)
  test(`integration: the same project serves ${order.join(" then ")} with isolated providers and sessions`, async () => {
    const { root, project, call, answered } = fixture();
    const cwd = await project("shared", ["same"]);
    const argv = ["issue", "list", "--json"];
    const before = environmentSnapshot();
    const own = process.cwd();
    const opened = new WeakMap<
      Awaited<ReturnType<typeof createAssembly>>,
      Readonly<Record<string, string>>
    >();
    const create = spyOn(assemblyModule, "createAssembly").mockImplementation(
      async (options) => {
        const assembly = await createAssembly(options);
        if (options.providers?.env) opened.set(assembly, options.providers.env);
        return assembly;
      },
    );
    cleanups.push(() => create.mockRestore());
    const original = commandModule.localCommandOptions;
    const observed: string[][] = [];
    const commands = spyOn(
      commandModule,
      "localCommandOptions",
    ).mockImplementation((...args) => {
      const options = original(...args);
      const env = opened.get(args[0]);
      observed.push([
        env?.PATH ?? "",
        env?.HOME ?? "",
        env?.FORGE_HOME ?? "",
        args[0].deviceRoot,
        options.call?.context?.session?.id ?? "",
        process.cwd(),
        process.env.FORGE_SESSION ?? "",
      ]);
      return options;
    });
    cleanups.push(() => commands.mockRestore());
    for (const name of order) mkdirSync(join(root, name));
    for (const [index, name] of [...order, ...order, ...order].entries()) {
      const identity = index < 4 ? name : order[0];
      const home = join(root, identity);
      const device = join(home, ".forge");
      const path = join(root, name, "bin");
      const env: Record<string, string> = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        FORGE_HOME: device,
        FORGE_DEVICE_ROOT: device,
        FORGE_SESSION: identity,
      };
      for (const key of Object.keys(env))
        if (key.toUpperCase() === "PATH") delete env[key];
      env[process.platform === "win32" && name === "one" ? "Path" : "PATH"] =
        path;
      const warm = answered(await call(cwd, argv, env));
      expect(observed.at(-1)).toEqual([
        path,
        home,
        device,
        device,
        identity,
        own,
        before.FORGE_SESSION ?? "",
      ]);
      const local = await runLocalCli(cwd, device, argv, env);
      expect([warm.exitCode, warm.stdout]).toEqual([
        local.status,
        local.stdout,
      ]);
      expect(process.cwd()).toBe(own);
      expect(environmentSnapshot()).toEqual(before);
    }
  }, 120_000);

test("integration: a deleted caller folder declines even on a cache hit", async () => {
  const { root, call, answered } = fixture();
  const cwd = join(root, "gone");
  mkdirSync(cwd);
  const argv = ["--help"];
  answered(await call(cwd, argv));
  rmSync(cwd, { recursive: true });
  expect(await call(cwd, argv)).toMatchObject({
    kind: "decline",
    reason: "error",
  });
  answered(await call(root, argv));
}, 120_000);

test("integration: Git pins stay inside one caller even with the same filesystem probe", async () => {
  const { withCallerResolution, resolveExecutable } = (await import(
    new URL("../../dist/src/adapters/process/resolve.js", import.meta.url).href
  )) as typeof import("../../src/adapters/process/resolve.ts");
  const probe = {
    realpath: (path: string) => path,
    isFile: (path: string) => path.endsWith("/git"),
    isExecutable: () => true,
    hasEntry: () => false,
  };
  const resolve = (path: string) =>
    resolveExecutable("git", { PATH: path }, "linux", probe);
  for (const path of ["/one", "/two", "/one"]) {
    withCallerResolution({ busy: false }, "/home", "/tmp", undefined, () => {
      const expected = { kind: "resolved" as const, path: `${path}/git` };
      expect(resolve(path)).toEqual(expected);
      expect(resolve("/other")).toEqual(expected);
    });
  }
}, 30000);

test("integration: project status watch stays in the foreground", async () => {
  const { project, call } = fixture();
  const cwd = await project("watch", ["a"]);
  expect(
    await call(cwd, ["project", "status", "--watch", "--json"]),
  ).toMatchObject({ kind: "decline", reason: "foreground" });
}, 120000);

const callerModule = (await import(
  new URL("../../dist/src/adapters/store-sqlite/caller.js", import.meta.url)
    .href
)) as typeof import("../../src/adapters/store-sqlite/caller.ts");

function controlledEngine(limit = 12, beforeRead?: (name: string) => void) {
  const { root, device, configured } = fixture();
  const gates = new Map<string, Promise<void>>();
  const entered = new Map<
    string,
    ReturnType<typeof Promise.withResolvers<void>>
  >();
  const starts: string[] = [];
  const closed: string[] = [];
  const seen: unknown[] = [];
  const clocks: AbortController[] = [];
  const closing = Promise.withResolvers<void>();
  const releaseClose = Promise.withResolvers<void>();
  const engine = createForgeEngine(
    limit,
    undefined,
    async (options) => {
      const assembly = await createAssembly(options);
      const name = options.providers!.env!.FORGE_SESSION!;
      return {
        ...assembly,
        reportCapture: {
          ...assembly.reportCapture,
          async drain() {
            entered.get("drain-" + name)?.resolve();
            await gates.get("drain-" + name);
            await assembly.reportCapture.drain();
          },
        },
        catalog: {
          ...assembly.catalog,
          async invoke(...args) {
            beforeRead?.(name);
            starts.push(name);
            entered.get(name)?.resolve();
            await gates.get(name);
            const { Readable } = await import("node:stream");
            await new Promise<void>((done) => setImmediate(done));
            for await (const value of Readable.from([name])) {
              const caller = callerModule.storeCaller.getStore()!;
              seen.push([
                value,
                caller.cwd,
                caller.env.PATH,
                caller.env.HOME,
                caller.env.FORGE_SESSION,
              ]);
            }
            return assembly.catalog.invoke(...args);
          },
        },
        async close() {
          closed.push(name);
          if (name === "evict") {
            closing.resolve();
            await releaseClose.promise;
          }
          await assembly.close();
          if (name === "reject-close") throw new Error("close failed");
        },
      };
    },
    () => {
      const clock = new AbortController();
      clocks.push(clock);
      return clock.signal;
    },
  );
  const releases: (() => void)[] = [];
  cleanups.push(async () => {
    for (const release of releases) release();
    releaseClose.resolve();
    await engine.close();
  });
  function block(name: string) {
    const gate = Promise.withResolvers<void>();
    gates.set(name, gate.promise);
    const started = Promise.withResolvers<void>();
    entered.set(name, started);
    releases.push(gate.resolve);
    return { started: started.promise, release: gate.resolve };
  }
  const run = (name: string, signal?: AbortSignal) => {
    const cwd = configured(name, workConfig(true));
    const home = join(root, name);
    return engine.run({
      ...(signal && { signal }),
      cwd,
      argv: ["issue", "list", "--json"],
      env: {
        HOME: home,
        USERPROFILE: home,
        PATH: home,
        FORGE_SESSION: name,
        FORGE_DEVICE_ROOT: device,
      },
    });
  };
  return {
    engine,
    run,
    block,
    starts,
    seen,
    closed,
    root,
    clocks,
    closing,
    releaseClose,
  };
}

test("integration: B finishes while A waits, A stays ordered and shutdown drains both A calls", async () => {
  const f = controlledEngine();
  const a = f.block("a");
  const first = f.run("a");
  await a.started;
  const second = f.run("a");
  expect(await f.run("b")).toMatchObject({ kind: "done" });
  expect(f.starts).toEqual(["a", "b"]);
  const closing = f.engine.close();
  expect(await f.run("c")).toMatchObject({ kind: "decline" });
  expect(f.closed).not.toContain("a");
  a.release();
  await Promise.all([first, second, closing]);
  expect(f.starts).toEqual(["a", "b", "a"]);
  expect(f.seen).toEqual(
    ["b", "a", "a"].map((name) => {
      const path = join(f.root, name);
      return [name, path, path, path, name];
    }),
  );
  expect(f.closed.sort()).toEqual(["a", "b"]);
}, 30000);

test("integration: a queue deadline skips the waiting command permanently and cannot decline the running command", async () => {
  const f = controlledEngine();
  const a = f.block("a");
  const first = f.run("a");
  await a.started;
  const waiting = f.run("a");
  for (const clock of f.clocks) clock.abort();
  expect(await waiting).toMatchObject({ kind: "decline", reason: "busy" });
  a.release();
  expect(await first).toMatchObject({ kind: "done" });
  await f.engine.close();
  expect(f.starts).toEqual(["a"]);
}, 30000);

test("integration: eviction skips an active older user and waits for the idle assembly to close", async () => {
  const f = controlledEngine(2);
  const a = f.block("a");
  const first = f.run("a");
  await a.started;
  await f.run("evict");
  const next = f.run("c");
  await f.closing.promise;
  expect(f.closed).toEqual(["evict"]);
  expect(f.starts).toEqual(["a", "evict"]);
  f.releaseClose.resolve();
  await next;
  a.release();
  await first;
  expect(f.starts).toEqual(["a", "evict", "c"]);
}, 30000);

test("integration: twelve active projects keep their slots and the thirteenth runs locally", async () => {
  const f = controlledEngine();
  const names = Array.from({ length: 12 }, (_, i) => String(i));
  const gates = names.map(f.block);
  const calls = names.map((name) => f.run(name));
  await Promise.all(gates.map((gate) => gate.started));
  expect(await f.run("overflow")).toMatchObject({
    kind: "decline",
    reason: "busy",
  });
  expect(f.closed).toEqual([]);
  for (const gate of gates) gate.release();
  await Promise.all(calls);
}, 30000);

test("integration: swallowed SQLite contention discards a successful read and its assembly", async () => {
  let locked = true;
  function simulateLockedRead() {
    if (locked) callerModule.recordContention({ code: "SQLITE_LOCKED" });
    locked = false;
  }
  const f = controlledEngine(1, simulateLockedRead);
  const first = f.run("same");
  const next = f.run("same");
  expect(await first).toMatchObject({ kind: "decline", reason: "busy" });
  expect(f.closed).toEqual(["same"]);
  expect(await next).toMatchObject({ kind: "done", exitCode: 0 });
}, 30000);

test("integration: a locked project declines a warm read with the shorter SQLite wait", async () => {
  const { project, call } = fixture();
  const cwd = await project("locked", ["one"]);
  const { loadBinding } = (await import(
    new URL("../../dist/src/adapters/store-sqlite/index.js", import.meta.url)
      .href
  )) as typeof import("../../src/adapters/store-sqlite/index.ts");
  const db = (await loadBinding())(join(cwd, ".forge", "state.sqlite"), false);
  expect(callerModule.storeTimeout()).toBe(5000);
  expect(
    callerModule.storeCaller.run({ cwd, env: {}, temp: cwd }, () =>
      callerModule.storeTimeout(),
    ),
  ).toBe(250);
  try {
    db.exec("BEGIN EXCLUSIVE");
    expect(await call(cwd, ["issue", "list", "--json"])).toMatchObject({
      kind: "decline",
      reason: "busy",
    });
  } finally {
    db.close();
  }
  expect(await call(cwd, ["issue", "list", "--json"])).toMatchObject({
    kind: "done",
    exitCode: 0,
  });
}, 30000);

test("integration: a failed workspace open leaves the next caller free to retry", async () => {
  const { root, device } = fixture();
  let attempts = 0;
  const engine = createForgeEngine(1, undefined, async (options) => {
    if (++attempts === 1) throw new Error("open failed");
    return createAssembly(options);
  });
  cleanups.push(() => engine.close());
  const call = {
    cwd: root,
    env: { HOME: root, USERPROFILE: root, FORGE_DEVICE_ROOT: device },
    argv: ["--help"],
  };
  const failed = engine.run(call);
  const next = engine.run(call);
  expect(await failed).toMatchObject({ kind: "decline" });
  expect(await next).toMatchObject({ kind: "done", exitCode: 0 });
  expect(attempts).toBe(2);
}, 30000);

for (const outcome of ["busy", "failure"]) {
  test(`integration: ${outcome} waits for its own reports while another project replies`, async () => {
    const f = controlledEngine(2, (name) => {
      if (name !== "a") return;
      if (outcome === "failure") throw new Error("failed read");
      callerModule.recordContention({ code: "SQLITE_LOCKED" });
    });
    const drain = f.block("drain-a");
    let replied = false;
    const first = f.run("a").finally(() => {
      replied = true;
    });
    await drain.started;
    expect(await f.run("b")).toMatchObject({ kind: "done", exitCode: 0 });
    expect(replied).toBe(false);
    drain.release();
    expect(await first).toMatchObject(
      outcome === "busy"
        ? { kind: "decline", reason: "busy" }
        : { kind: "done", exitCode: 1 },
    );
  }, 30000);
}

test("integration: eight callers share a workspace and cancelled waiters release capacity", async () => {
  const f = controlledEngine();
  const gate = f.block("a");
  const first = f.run("a");
  await gate.started;
  const disconnected = new AbortController();
  const waiting = Array.from({ length: 7 }, (_, i) =>
    f.run("a", i === 0 ? disconnected.signal : undefined),
  );
  const busy = { v: 1, kind: "decline", reason: "busy" } as const;
  const ninth = f.run("a");
  expect(f.clocks).toHaveLength(8);
  expect(await ninth).toEqual(busy);
  expect(await f.run("b")).toMatchObject({ kind: "done" });
  disconnected.abort();
  f.clocks[2]!.abort();
  expect(await waiting[0]).toEqual(busy);
  expect(await waiting[1]).toEqual(busy);
  const replacements = [f.run("a"), f.run("a")];
  expect(await f.run("a")).toEqual(busy);
  expect(f.starts).toEqual(["a", "b"]);
  gate.release();
  for (const reply of await Promise.all([
    first,
    ...waiting.slice(2),
    ...replacements,
  ]))
    expect(reply).toMatchObject({ kind: "done" });
  expect(f.starts.filter((name) => name === "a")).toHaveLength(8);
  expect(await f.run("a")).toMatchObject({ kind: "done" });
}, 30000);

test("integration: an idle close failure does not decline a replacement workspace", async () => {
  const f = controlledEngine(1);
  await f.run("reject-close");
  expect(await f.run("replacement")).toMatchObject({ kind: "done" });
  expect(f.closed).toEqual(["reject-close"]);
}, 30000);

test("integration: drain tolerates a rejected capture queue", async () => {
  const { root, device } = fixture();
  const assembly = await createAssembly({ root, deviceRoot: device });
  cleanups.push(() => assembly.close());
  const reports = (await import(
    new URL("../../dist/src/assembly/report-capture.js", import.meta.url).href
  )) as typeof import("../../src/assembly/report-capture.ts");
  const original = reports.createReportCapture;
  let drained = false;
  const factory = spyOn(reports, "createReportCapture").mockImplementation(
    (options) => ({
      ...original(options),
      drain() {
        drained = true;
        return Promise.reject(new Error("drain failed"));
      },
    }),
  );
  cleanups.push(() => factory.mockRestore());
  let attempted = false;
  assembly.reportCapture.capture(
    {
      op: "issue.list",
      kind: "bug",
      code: "INTERNAL",
      get message(): string {
        attempted = true;
        throw new Error("capture failed");
      },
    },
    "cli",
  );
  await assembly.reportCapture.drain();
  expect(attempted).toBe(true);
  expect(drained).toBe(true);
  let retried = false;
  assembly.reportCapture.capture(
    {
      op: "issue.list",
      kind: "bug",
      code: "INTERNAL",
      get message() {
        retried = true;
        return "later failure";
      },
    },
    "cli",
  );
  await assembly.reportCapture.drain();
  expect(retried).toBe(true);
}, 30000);
