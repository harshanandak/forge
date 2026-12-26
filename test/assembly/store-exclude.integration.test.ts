import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { approvalReply } from "../fixtures/owner-approval.mjs";
import type { ResultEnvelope } from "../../src/generated/types.ts";

setDefaultTimeout(60_000);

const bin = resolve("dist/bin/forge.js");
const supervision = {
  cleanupTimeoutMs: 2_000,
  pollIntervalMs: 20,
  drainTimeoutMs: 1_000,
  maxConcurrent: 1,
};
const windows = process.platform === "win32";
const rule = "/.forge/state.sqlite*";
const sidecars = ["-journal", "-wal", "-shm"];
const committed = [".forge/config.yaml", ".forge/project.json"];
const notIgnored = [{ code: "STORE_NOT_IGNORED" }];

function fixture(folder = "", repository = true) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "forge-exclude-")));
  const top = join(work, "repo");
  const root = join(top, folder);
  const store = join(root, ".forge/state.sqlite");
  const exclude = join(top, ".git/info/exclude");
  const env = {
    ...process.env,
    HOME: work,
    USERPROFILE: work,
    XDG_CONFIG_HOME: join(work, "config"),
    FORGE_DEVICE_ROOT: join(work, "device"),
    FORGE_DAEMON: "0",
    FORGE_SESSION: "store-exclude-test",
  };
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(join(root, ".forge/config.yaml"), "blocks:\n  work: {}\n");
  writeFileSync(
    join(root, ".forge/project.json"),
    JSON.stringify({ schema: 1, id: randomUUID() }),
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: top,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
  if (repository) {
    git("init", "--quiet");
    mkdirSync(join(top, ".git/info"), { recursive: true });
    writeFileSync(exclude, "");
  }
  async function call(args: string[], cwd = root) {
    const child = spawn("node", [bin, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      windowsHide: true,
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.resume();
    await new Promise((done, fail) => {
      child.on("error", fail);
      child.on("close", done);
    });
    return JSON.parse(stdout) as ResultEnvelope;
  }
  function noticed(result: ResultEnvelope) {
    expect(result).toMatchObject({ ok: true });
    return result.warnings.filter(({ code }) =>
      ["STORE_NOT_IGNORED", "STORE_TRACKED"].includes(code),
    );
  }
  return {
    work,
    top,
    store,
    exclude,
    git,
    write: async (cwd = root) =>
      noticed(
        await call(
          ["issue", "create", "--title", "Kept", "--kind", "task"],
          cwd,
        ),
      ),
    async reinit() {
      const approval = approvalReply(await call(["store", "reinit"]));
      const input = JSON.stringify({ approval });
      return noticed(await call(["store", "reinit", "--input", input]));
    },
    rules: () => readFileSync(exclude, "utf8").split(/\r?\n/).filter(Boolean),
    staged() {
      for (const end of sidecars)
        if (!existsSync(store + end)) writeFileSync(store + end, "");
      return git("add", "-A", "--dry-run");
    },
    old() {
      const db = new Database(store);
      try {
        db.run("DROP TABLE state_store_generation");
        db.run("DELETE FROM state_migrations WHERE id='013_store_generation'");
      } finally {
        db.close();
      }
    },
    async exclusion() {
      const { excludeStore } =
        await import("../../src/assembly/store-exclude.ts");
      const { createProcessPort } =
        await import("../../src/adapters/process/index.ts");
      return excludeStore(root, createProcessPort({ supervision }), env);
    },
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

function expectStoreUnstaged(staged: string) {
  expect(staged).not.toContain("state.sqlite");
  for (const file of committed) expect(staged).toContain(file);
}

test("a first write keeps the store out of Git and leaves the project files visible", async () => {
  using f = fixture();
  expect(await f.write()).toEqual([]);
  expectStoreUnstaged(f.staged());
  expect(f.rules()).toEqual([rule]);
});

test("an upgrade keeps an existing store out of Git, and an ordinary write does not look", async () => {
  using f = fixture();
  await f.write();
  writeFileSync(f.exclude, "");
  await f.write();
  expect(f.rules()).toEqual([]);
  f.old();
  expect(await f.write()).toEqual([]);
  expectStoreUnstaged(f.staged());
});

test("store reinit keeps the new store out of Git", async () => {
  using f = fixture();
  await f.write();
  rmSync(f.store);
  writeFileSync(f.exclude, "");
  expect(await f.reinit()).toEqual([]);
  expectStoreUnstaged(f.staged());
});

test("a first write from a linked worktree covers the shared store", async () => {
  using f = fixture();
  f.git("add", "-A");
  f.git(
    ...["-c", "user.name=T", "-c", "user.email=t@example.invalid"],
    ...["commit", "--quiet", "-m", "fixture"],
  );
  const linked = join(f.work, "linked");
  f.git("worktree", "add", "--quiet", "--detach", linked);
  expect(await f.write(linked)).toEqual([]);
  expect(existsSync(f.store)).toBe(true);
  expect(f.staged()).not.toContain("state.sqlite");
  expect(f.rules()).toEqual([rule]);
});

test("a subfolder whose name Git patterns treat specially matches only itself", async () => {
  using f = fixture(windows ? "apps/a [b]!" : "apps/a [b]!*?\\c");
  expect(await f.write()).toEqual([]);
  expectStoreUnstaged(f.staged());
  const sibling = join(f.top, windows ? "apps/a b!" : "apps/a b!zzc");
  mkdirSync(join(sibling, ".forge"), { recursive: true });
  writeFileSync(join(sibling, ".forge/state.sqlite"), "");
  expect(f.staged()).toContain("state.sqlite");
});

test("a store Git already ignores leaves the exclude file alone", async () => {
  using f = fixture();
  writeFileSync(join(f.top, ".gitignore"), ".forge/state.sqlite*\n");
  expect(await f.write()).toEqual([]);
  expect(readFileSync(f.exclude, "utf8")).toBe("");
});

test("a rule for the store alone still gets its journal files covered", async () => {
  using f = fixture();
  writeFileSync(join(f.top, ".gitignore"), ".forge/state.sqlite\n");
  expect(await f.write()).toEqual([]);
  expectStoreUnstaged(f.staged());
});

test("a tracked store gets the rule and a git rm --cached warning, and stays in the index", async () => {
  using f = fixture();
  await f.write();
  f.git("add", "-f", ".forge/state.sqlite");
  writeFileSync(f.exclude, "");
  f.old();
  const index = f.git("ls-files", "-s");
  const [warning, ...others] = await f.write();
  expect(others).toEqual([]);
  expect(warning?.code).toBe("STORE_TRACKED");
  expect(warning?.message).toContain("git rm --cached");
  expect(f.git("ls-files", "-s")).toBe(index);
  expect(f.rules()).toEqual([rule]);
});

for (const [name, before, after] of [
  ["a missing final newline", "*.log", `*.log\n${rule}\n`],
  ["CRLF lines", "*.log\r\n*.tmp\r\n", `*.log\r\n*.tmp\r\n${rule}\n`],
] as const)
  test(`existing exclude bytes and permissions are kept with ${name}`, async () => {
    using f = fixture();
    writeFileSync(f.exclude, before);
    chmodSync(f.exclude, 0o644);
    const { mode } = statSync(f.exclude);
    expect(await f.write()).toEqual([]);
    expect(readFileSync(f.exclude, "utf8")).toBe(after);
    expect(statSync(f.exclude).mode).toBe(mode);
  });

test("a rule that a .gitignore overrides warns and is not added twice", async () => {
  using f = fixture();
  writeFileSync(join(f.top, ".gitignore"), "!.forge/state.sqlite\n");
  expect(await f.write()).toMatchObject(notIgnored);
  f.old();
  expect(await f.write()).toMatchObject(notIgnored);
  expect(f.rules()).toEqual([rule]);
});

test("two first writes at once leave one valid exclude file and no warning", async () => {
  using f = fixture();
  writeFileSync(f.exclude, "*.log");
  expect(await Promise.all([f.write(), f.write()])).toEqual([[], []]);
  expect(readFileSync(f.exclude, "utf8")).toBe(`*.log\n${rule}\n`);
});

test("a read-only exclude file is left alone and the write succeeds with one warning", async () => {
  using f = fixture();
  chmodSync(f.exclude, 0o444);
  expect(await f.write()).toMatchObject(notIgnored);
  chmodSync(f.exclude, 0o644);
  expect(readFileSync(f.exclude, "utf8")).toBe("");
});

test("a linked exclude file is not followed and the write succeeds with one warning", async () => {
  using f = fixture();
  const elsewhere = join(f.work, "elsewhere");
  const linked = windows ? join(f.top, ".git/info") : f.exclude;
  renameSync(linked, elsewhere);
  symlinkSync(elsewhere, linked, windows ? "junction" : "file");
  expect(await f.write()).toMatchObject(notIgnored);
  expect(readFileSync(f.exclude, "utf8")).toBe("");
});

test("a project outside Git gets no rule and no warning", async () => {
  using f = fixture("", false);
  expect(await f.write()).toEqual([]);
  expect(await f.exclusion()).toBeUndefined();
  expect(existsSync(join(f.top, ".git"))).toBe(false);
});

test("a bare repository gets no rule and no warning", async () => {
  using f = fixture();
  f.git("config", "core.bare", "true");
  expect(await f.exclusion()).toBeUndefined();
  expect(readFileSync(f.exclude, "utf8")).toBe("");
});

test("Git metadata that cannot be read gives one warning instead of a failure", async () => {
  using f = fixture();
  rmSync(join(f.top, ".git"), { recursive: true });
  writeFileSync(join(f.top, ".git"), "gitdir: missing\n");
  expect(await f.exclusion()).toMatchObject({ code: "STORE_NOT_IGNORED" });
});
