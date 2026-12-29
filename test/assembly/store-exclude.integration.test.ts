import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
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
import { pathToFileURL } from "node:url";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { excludeStore } from "../../src/assembly/store-exclude.ts";
import { approvalReply } from "../fixtures/owner-approval.mjs";
import type { ResultEnvelope } from "../../src/generated/types.ts";

setDefaultTimeout(60_000);

const bin = resolve("dist/bin/forge.js");
const excluder = resolve("test/fixtures/exclude-store.ts");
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
  async function run(program: string, args: string[], cwd: string) {
    const child = spawn(program, args, {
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
    return stdout;
  }
  const call = async (args: string[], cwd = root, hook?: string) => {
    const preload = hook && pathToFileURL(resolve("test/fixtures", hook)).href;
    const node = [...(preload ? ["--import", preload] : []), bin, ...args];
    return JSON.parse(await run("node", node, cwd)) as ResultEnvelope;
  };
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
    write: async (cwd = root, hook?: string) =>
      noticed(
        await call(
          ["issue", "create", "--title", "Kept", "--kind", "task"],
          cwd,
          hook,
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
    exclusion: async () =>
      (await run(process.execPath, [excluder, root], resolve("."))).trim(),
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

for (const [name, before, after, mode] of [
  ["a missing final newline", "*.log", `*.log\n${rule}\n`, 0o644],
  ["CRLF lines", "*.log\r\n*.tmp\r\n", `*.log\r\n*.tmp\r\n${rule}\n`, 0o664],
] as const)
  test(`existing exclude bytes and mode ${mode.toString(8)} are kept with ${name}`, async () => {
    using f = fixture();
    writeFileSync(f.exclude, before);
    chmodSync(f.exclude, mode);
    const kept = statSync(f.exclude).mode;
    expect(await f.write()).toEqual([]);
    expect(readFileSync(f.exclude, "utf8")).toBe(after);
    expect(statSync(f.exclude).mode).toBe(kept);
  });

test.skipIf(windows)("a new exclude file is private", async () => {
  using f = fixture();
  rmSync(f.exclude);
  expect(await f.write()).toEqual([]);
  expect(statSync(f.exclude).mode & 0o777).toBe(0o600);
});

test.skipIf(windows)(
  "a link swapped in right after the write leaves its target unchanged",
  async () => {
    using f = fixture();
    const info = join(f.top, ".git/info");
    const unrelated = join(info, "unrelated");
    writeFileSync(unrelated, "private\n");
    chmodSync(unrelated, 0o600);
    chmodSync(f.exclude, 0o644);
    await f.write(undefined, "swap-written-exclude.mjs");
    expect(readFileSync(join(info, "written"), "utf8")).toBe(`${rule}\n`);
    expect(lstatSync(f.exclude).isSymbolicLink()).toBe(true);
    expect(statSync(unrelated).mode & 0o777).toBe(0o600);
    expect(readFileSync(unrelated, "utf8")).toBe("private\n");
  },
);

test("a rule that a .gitignore overrides warns and is not added twice", async () => {
  using f = fixture();
  writeFileSync(join(f.top, ".gitignore"), "!.forge/state.sqlite\n");
  expect(await f.write()).toMatchObject(notIgnored);
  f.old();
  expect(await f.write()).toMatchObject(notIgnored);
  expect(f.rules()).toEqual([rule]);
});

function gitPort() {
  return createProcessPort({
    supervision: {
      cleanupTimeoutMs: 2000,
      pollIntervalMs: 20,
      drainTimeoutMs: 1000,
      maxConcurrent: 1,
    },
  });
}

for (const code of [
  "INPUT_CONFLICT",
  "INPUT_INVALID",
  "UNAVAILABLE",
  "EPERM",
] as const)
  for (const present of [true, false])
    test(`after ${code} Git decides the warning when the rule is ${present ? "present" : "absent"}`, async () => {
      using f = fixture();
      let writes = 0;
      const warning = await excludeStore(
        f.top,
        gitPort(),
        process.env,
        undefined,
        undefined,
        () => {
          writes++;
          if (present) writeFileSync(f.exclude, rule + "\n");
          if (code === "EPERM") throw Object.assign(new Error(code), { code });
          throw new ForgeFailure({ code, message: code, retry: "never" });
        },
      );
      expect(writes).toBe(present ? 1 : 4);
      expect(warning?.code).toBe(present ? undefined : "STORE_NOT_IGNORED");
    });

test("a transient Git read failure after publication retries without writing again", async () => {
  using f = fixture();
  const port = gitPort();
  let reads = 0;
  let writes = 0;
  const warning = await excludeStore(
    f.top,
    {
      ...port,
      async run(executable, args, options) {
        if (args[0] === "check-ignore" && ++reads === 2)
          throw new Error("busy");
        return port.run(executable, args, options);
      },
    },
    process.env,
    undefined,
    undefined,
    () => {
      writes++;
      writeFileSync(f.exclude, rule + "\n");
      throw new Error("busy");
    },
  );
  expect(writes).toBe(1);
  expect(reads).toBe(3);
  expect(warning).toBeUndefined();
});

test("a concurrent writer still syncing the published exclude rule needs no warning", async () => {
  using f = fixture();
  const port = gitPort();
  const lock = f.exclude + ".lock";
  const warning = await excludeStore(
    f.top,
    {
      ...port,
      async run(executable, args, options) {
        const result = await port.run(executable, args, options);
        if (args[0] === "check-ignore" && !existsSync(lock)) {
          writeFileSync(lock, rule + "\n");
          renameSync(f.exclude, f.exclude + ".original");
          linkSync(lock, f.exclude);
        }
        return result;
      },
    },
    process.env,
  );
  expect(lstatSync(f.exclude).nlink).toBe(2);
  expect(warning).toBeUndefined();
});

test("two processes at once leave one valid exclude file and no warning", async () => {
  using f = fixture();
  writeFileSync(f.exclude, "*.log");
  const outcomes = await Promise.all([f.exclusion(), f.exclusion()]);
  expect(outcomes).toEqual(["none", "none"]);
  expect(readFileSync(f.exclude, "utf8")).toBe(`*.log\n${rule}\n`);
});

test("a read-only exclude file is left alone and the write succeeds with one warning", async () => {
  using f = fixture();
  chmodSync(f.exclude, 0o444);
  const { mode } = statSync(f.exclude);
  expect(await f.write()).toMatchObject(notIgnored);
  expect(statSync(f.exclude).mode).toBe(mode);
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
  expect(await f.exclusion()).toBe("none");
  expect(existsSync(join(f.top, ".git"))).toBe(false);
});

test("a bare repository gets no rule and no warning", async () => {
  using f = fixture();
  f.git("config", "core.bare", "true");
  expect(await f.exclusion()).toBe("none");
  expect(readFileSync(f.exclude, "utf8")).toBe("");
});

test("Git metadata that cannot be read gives one warning instead of a failure", async () => {
  using f = fixture();
  rmSync(join(f.top, ".git"), { recursive: true });
  writeFileSync(join(f.top, ".git"), "gitdir: missing\n");
  expect(await f.exclusion()).toBe("STORE_NOT_IGNORED");
});
