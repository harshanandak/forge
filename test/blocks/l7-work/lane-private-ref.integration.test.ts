import { acceptanceTable } from "./lane-brief-fixture.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { childStdoutSync } from "./child-stdout-fixture.ts";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createCloneFilesLease } from "../../../src/adapters/fs/clone-files.ts";

const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const brief = ".worktrees/briefs/lane.md";
const briefText = [
  "Goal",
  "Acceptance test",
  "Files",
  "Forbidden actions",
  "Stop point",
  "Prior art",
]
  .map(
    (name) =>
      `## ${name}\nConcrete content.\n${name === "Acceptance test" ? acceptanceTable : ""}\n`,
  )
  .join("\n");
let root: string, repo: string, origin: string, other: string;
let sequence = 0;

function git(args: string[], cwd = repo) {
  const result = childStdoutSync("git", args, {
    cwd,
    timeout: 10000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}
function forge(args: string[]) {
  const result = childStdoutSync("node", [bin, ...args], {
    cwd: repo,
    env: {
      ...process.env,
      PATH: join(root, "bin") + delimiter + process.env.PATH,
      FORGE_DEVICE_ROOT: join(root, "device"),
      FORGE_SESSION: "lane-private-ref",
    },
    timeout: 20000,
  });
  expect(result.error).toBeUndefined();
  return JSON.parse(result.stdout) as {
    ok: boolean;
    result: Record<string, unknown>;
    error?: { code: string; message: string };
  };
}
function call(op: string, input: unknown) {
  return forge([...op.split("."), "--input", JSON.stringify(input)]);
}
function newIssue() {
  const created = call("issue.create", { title: `Lane ${++sequence}` });
  expect(created.ok, JSON.stringify(created)).toBe(true);
  return String(created.result.id);
}
function start(id: string) {
  return call("lane.start", { id, branch: `feat/${id}`, brief });
}
/** What a fetch may touch besides the private ref: tracking refs, tags and the private namespace. */
const tracked = () =>
  git([
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/remotes",
    "refs/tags",
  ]);
const privateRefs = () =>
  git(["for-each-ref", "--format=%(refname)", "refs/forge/"]);
/** A new main commit and tag on origin, so a leaking fetch has something to update. */
function advanceOrigin() {
  const tag = `v${++sequence}`;
  git(["pull", "--ff-only", "origin", "main"], other);
  writeFileSync(join(other, "tracked"), `${tag}\n`);
  git(["commit", "-am", tag], other);
  git(["tag", tag], other);
  git(["push", "origin", "main", tag], other);
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-private-ref-")));
  origin = join(root, "origin.git");
  repo = join(root, "project");
  other = join(root, "other");
  git(["init", "--bare", "--initial-branch=main", origin], root);
  git(["clone", origin, repo], root);
  git(["config", "user.name", "Lane test"]);
  git(["config", "user.email", "lane@example.test"]);
  writeFileSync(join(repo, "tracked"), "base\n");
  git(["add", "tracked"]);
  git(["commit", "-m", "base"]);
  git(["push", "origin", "main"]);
  git(["remote", "set-head", "origin", "main"]);
  git(["clone", origin, other], root);
  git(["config", "user.name", "Lane test"], other);
  git(["config", "user.email", "lane@example.test"], other);
  mkdirSync(join(repo, ".forge"));
  writeFileSync(
    join(repo, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  work:\n    source: { builtin: forge/work }\n    bind: { state: core }\n    config: { idPrefix: sample, lanes: { max: 30 } }\n",
  );
  mkdirSync(join(repo, ".worktrees/briefs"), { recursive: true });
  writeFileSync(join(repo, brief), briefText);
  mkdirSync(join(root, "bin"));
  const gh = join(root, "bin/gh.cjs");
  writeFileSync(
    gh,
    `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(join(root, "pull.json"))}, 'utf8'));`,
  );
  writeFileSync(
    join(root, "bin/gh"),
    `#!/bin/sh\nexec node "${gh.replaceAll("\\", "/")}" "$@"\n`,
  );
  chmodSync(join(root, "bin/gh"), 0o755);
  writeFileSync(join(root, "bin/gh.cmd"), `@echo off\r\nnode "${gh}" %*\r\n`);
}, 30000);
afterAll(() => rmSync(root, { recursive: true, force: true }), 30000);

/** A started lane whose PR claims a merge commit that is not on main. */
function offMainLane() {
  const id = newIssue(),
    lane = start(id).result;
  expect(call("issue.claim", { id }).ok).toBe(true);
  const worktree = String(lane.worktree);
  git(["commit", "--allow-empty", "-m", "lane work"], worktree);
  const head = git(["rev-parse", "HEAD"], worktree);
  writeFileSync(
    join(root, "pull.json"),
    JSON.stringify({
      state: "MERGED",
      headRefName: lane.branch,
      baseRefName: "main",
      headRefOid: head,
      mergeCommit: { oid: head },
      url: "https://github.com/example/project/pull/42",
    }),
  );
  return id;
}
const closeLane = (id: string) =>
  call("lane.close", { id, pr: 42, receipt: "unused" });

test("lane start's base fetch leaves tracking refs and tags alone and leaves no private ref", () => {
  advanceOrigin();
  const before = tracked();
  const started = start(newIssue());
  expect(started.ok, JSON.stringify(started)).toBe(true);
  expect(tracked()).toBe(before);
  expect(privateRefs()).toBe("");
}, 30000);

test("a refused lane close leaves tracking refs and tags alone and leaves no private ref", () => {
  const id = offMainLane();
  advanceOrigin();
  const before = tracked();
  expect(closeLane(id).error?.code).toBe("PR_NOT_MERGED");
  expect(tracked()).toBe(before);
  expect(privateRefs()).toBe("");
}, 30000);

test("the next lane close removes a stale private ref and keeps a fresh one", () => {
  const id = offMainLane(),
    commit = git(["rev-parse", "HEAD"]),
    fresh = `refs/forge/lane-close/${Date.now()}-11111111-2222-4333-8444-555555555555`;
  git([
    "update-ref",
    "refs/forge/lane-close/1-11111111-2222-4333-8444-555555555555",
    commit,
  ]);
  git([
    "update-ref",
    "refs/forge/lane-base/1-11111111-2222-4333-8444-555555555555",
    commit,
  ]);
  git(["update-ref", fresh, commit]);
  expect(closeLane(id).error?.code).toBe("PR_NOT_MERGED");
  expect(privateRefs()).toBe(fresh);
  git(["update-ref", "-d", fresh]);
}, 30000);

test("the next lane start removes a stale private ref", () => {
  git([
    "update-ref",
    "refs/forge/lane-base/1-11111111-2222-4333-8444-555555555555",
    git(["rev-parse", "HEAD"]),
  ]);
  const started = start(newIssue());
  expect(started.ok, JSON.stringify(started)).toBe(true);
  expect(privateRefs()).toBe("");
}, 30000);

const UUID = "11111111-2222-4333-8444-555555555555";

test("the sweep removes a stale symbolic private ref without deleting the branch it points at", () => {
  const commit = git(["rev-parse", "HEAD"]);
  git(["update-ref", "refs/heads/sentinel-symref", commit]);
  git([
    "symbolic-ref",
    `refs/forge/lane-base/1-${UUID}`,
    "refs/heads/sentinel-symref",
  ]);
  try {
    const started = start(newIssue());
    expect(started.ok, JSON.stringify(started)).toBe(true);
    expect(privateRefs()).toBe("");
    expect(git(["rev-parse", "refs/heads/sentinel-symref"])).toBe(commit);
  } finally {
    git(["update-ref", "-d", "refs/heads/sentinel-symref"]);
  }
}, 30000);

/** Runs one lane fetch under a hostile configuration and shows what survives. */
function hostileFetch(op: "start" | "close") {
  let act: () => void;
  if (op === "start")
    act = () => {
      const started = start(newIssue());
      expect(started.ok, JSON.stringify(started)).toBe(true);
    };
  else {
    const id = offMainLane();
    act = () => expect(closeLane(id).error?.code).toBe("PR_NOT_MERGED");
  }
  const commit = git(["rev-parse", "HEAD"]);
  git(["update-ref", "refs/heads/sentinel", commit]);
  git(["update-ref", "refs/remotes/origin/gone", commit]);
  git(["tag", "local-only"]);
  git([
    "config",
    "--add",
    "remote.origin.fetch",
    "+refs/heads/main:refs/heads/sentinel",
  ]);
  git(["config", "fetch.prune", "true"]);
  git(["config", "fetch.pruneTags", "true"]);
  try {
    advanceOrigin();
    const before = tracked();
    act();
    expect(git(["rev-parse", "refs/heads/sentinel"])).toBe(commit);
    expect(tracked()).toBe(before);
    expect(tracked()).toContain("refs/remotes/origin/gone");
    expect(tracked()).toContain("refs/tags/local-only");
    expect(privateRefs()).toBe("");
  } finally {
    git(["config", "--unset", "remote.origin.fetch", "sentinel"]);
    git(["config", "--unset", "fetch.prune"]);
    git(["config", "--unset", "fetch.pruneTags"]);
    git(["tag", "-d", "local-only"]);
    git(["update-ref", "-d", "refs/remotes/origin/gone"]);
    git(["update-ref", "-d", "refs/heads/sentinel"]);
  }
}
test("lane start's fetch ignores a forced custom mapping and fetch.prune", () => {
  hostileFetch("start");
}, 30000);
test("lane close's fetch ignores a forced custom mapping and fetch.prune", () => {
  hostileFetch("close");
}, 30000);

test("the private fetch leaves a populated submodule's remote-tracking refs alone", () => {
  const subOrigin = join(root, "sub-origin.git"),
    subWork = join(root, "sub-work"),
    sub = join(repo, "sub"),
    submoduleRefs = () =>
      git(
        ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"],
        sub,
      );
  git(["init", "--bare", "--initial-branch=main", subOrigin], root);
  git(["clone", subOrigin, subWork], root);
  git(["config", "user.name", "Lane test"], subWork);
  git(["config", "user.email", "lane@example.test"], subWork);
  writeFileSync(join(subWork, "file"), "one\n");
  git(["add", "file"], subWork);
  git(["commit", "-m", "one"], subWork);
  git(["push", "origin", "main"], subWork);
  git([
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    subOrigin,
    "sub",
  ]);
  git(["commit", "-m", "add submodule"]);
  git(["config", "protocol.file.allow", "always"]);
  git(["config", "protocol.file.allow", "always"], sub);
  git(["config", "fetch.recurseSubmodules", "true"]);
  writeFileSync(join(subWork, "file"), "two\n");
  git(["commit", "-am", "two"], subWork);
  git(["push", "origin", "main"], subWork);
  try {
    const before = submoduleRefs();
    const started = start(newIssue());
    expect(started.ok, JSON.stringify(started)).toBe(true);
    expect(submoduleRefs()).toBe(before);
  } finally {
    git(["config", "--unset", "fetch.recurseSubmodules"]);
  }
}, 30000);

type Handler = (call: {
  input: Record<string, unknown>;
  config: unknown;
  services: unknown;
  signal: AbortSignal;
  deadline: number;
}) => Promise<{ base: string }>;
let startOperation: Handler;
const globals = globalThis as Record<string, unknown>;
const previousFail = globals.fail;
beforeAll(() => {
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  const operations = require(
    resolve(import.meta.dirname, "../../../src/blocks/work/entry.cts"),
  ) as Record<string, Handler>;
  startOperation = operations["lane.start"]!;
});
afterAll(() => {
  if (previousFail === undefined) delete globals.fail;
  else globals.fail = previousFail;
});

function fixture() {
  const calls: string[][] = [],
    refs = new Set<string>(),
    hooks = {
      afterFetch: undefined as (() => void) | undefined,
      failRevParse: false,
      failUpdateRef: false,
      failWorktree: undefined as string | undefined,
      refuse: false,
      uuid: "11111111-2222-4333-8444-555555555555",
    };
  let pinned = "";
  const held = new Set<string>();
  const probes: string[] = [];
  const time = { value: Date.now() };
  const services = {
    clock: { now: () => time.value },
    state: {
      acquire() {},
      lease() {},
      get: () => ({ value: { id: "work-1", status: "open", dependsOn: [] } }),
    },
    files: {
      root: "/project",
      reserveLane: () => ({ owned: () => false, abandon() {} }),
      canonicalDirectory: (path: string) => path,
      read: (path: string) =>
        path === "forge-lanes.json" ? undefined : briefText,
      write() {},
      lock: ([name]: string[]) => {
        if (
          name !== `forge-lane-ref-${hooks.uuid}.lock` &&
          name?.startsWith("forge-lane-ref-")
        )
          probes.push(name);
        if (held.has(name!)) throw new Error(`held: ${name}`);
        held.add(name!);
        return { release: () => void held.delete(name!) };
      },
    },
    environment: { platform: "linux", select: () => ({}) },
    crypto: { randomUUID: () => hooks.uuid },
    process: {
      resolve: () => ({ kind: "resolved", path: "git" }),
      run: (
        _git: unknown,
        args: string[],
        options?: { signal?: AbortSignal },
      ) => {
        if (hooks.refuse || options?.signal?.aborted)
          return Promise.reject(new Error(`SERVICE_EXPIRED: ${args[0]}`));
        calls.push(args);
        let stdout = "",
          exitCode = 0;
        if (args[0] === "fetch") {
          pinned = args[2]!.split(":")[1]!;
          refs.add(pinned);
          hooks.afterFetch?.();
        } else if (args[0] === "update-ref") {
          if (hooks.failUpdateRef) exitCode = 1;
          else refs.delete(args[2]!);
        } else if (args[0] === "for-each-ref") stdout = [...refs].join("\n");
        else if (args[0] === "check-ref-format") stdout = "feat/test";
        else if (args[0] === "rev-parse") {
          if (hooks.failRevParse) exitCode = 1;
          stdout =
            args[2] === pinned + "^{commit}" ? "a".repeat(40) : "b".repeat(40);
        } else if (args[0] === "worktree" && args[1] === hooks.failWorktree)
          return Promise.resolve({
            exitCode: 1,
            stdout: "",
            stderr: "",
            timedOut: false,
            truncated: false,
          });
        else if (args[0] === "worktree" && args[1] === "list")
          stdout = "worktree /project\0branch refs/heads/main\0\0";
        return Promise.resolve({
          exitCode,
          stdout,
          stderr: exitCode ? "boom" : "",
          timedOut: false,
          truncated: false,
        });
      },
    },
  };
  const run = (call: { signal?: AbortSignal; deadline?: number } = {}) =>
    startOperation({
      input: { id: "work-1", branch: "feat/test", brief: "brief.md" },
      config: { lanes: { base: "main" } },
      services,
      signal: call.signal ?? new AbortController().signal,
      deadline: call.deadline ?? Number.MAX_SAFE_INTEGER,
    });
  return { calls, refs, held, hooks, run, time, probes, services };
}

test("the base fetch writes only its own ref", async () => {
  const f = fixture();
  await f.run();
  const fetch = f.calls.find((args) => args[0] === "fetch");
  expect(fetch?.slice(3)).toEqual([
    "--refmap=",
    "--no-tags",
    "--no-prune",
    "--no-recurse-submodules",
  ]);
}, 30_000);

async function runLater(f: ReturnType<typeof fixture>) {
  f.hooks.refuse = false;
  f.hooks.afterFetch = undefined;
  f.time.value += 2 * 3600000;
  await f.run();
}

test("a signal aborted right after the fetch reports the original error and the next start removes the leftover ref", async () => {
  const f = fixture(),
    controller = new AbortController();
  f.hooks.afterFetch = () => {
    controller.abort();
    f.hooks.refuse = true;
  };
  await expect(f.run({ signal: controller.signal })).rejects.toThrow(
    "SERVICE_EXPIRED: rev-parse",
  );
  await runLater(f);
  expect(f.refs.size).toBe(0);
}, 30_000);

test("a deadline that expires right after the fetch reports the original error and the next start removes the leftover ref", async () => {
  const f = fixture(),
    deadline = f.time.value + 60_000;
  f.hooks.afterFetch = () => {
    f.time.value = deadline + 1;
    f.hooks.refuse = true;
  };
  await expect(f.run({ deadline })).rejects.toThrow("INVOCATION_TIMEOUT");
  await runLater(f);
  expect(f.refs.size).toBe(0);
}, 30_000);

test("a failed cleanup does not replace the original error", async () => {
  const f = fixture();
  f.hooks.failRevParse = true;
  f.hooks.failUpdateRef = true;
  await expect(f.run()).rejects.toThrow("git rev-parse --verify failed: boom");
}, 30_000);

for (const [step, label] of [
  ["list", "git worktree list --porcelain -z failed: no diagnostic"],
  ["add", "git worktree add failed: no diagnostic"],
] as const)
  test(`a silent worktree ${step} failure names the step without paths or branch`, async () => {
    const f = fixture();
    f.hooks.failWorktree = step;
    const error = await f.run().then(
      () => undefined,
      (caught: unknown) => String(caught),
    );
    expect(error).toContain(label);
    expect(error).not.toContain("feat/test");
    expect(error).not.toContain("/project");
  }, 30_000);

test("the next start removes a stale private ref and keeps a fresh one", async () => {
  const f = fixture(),
    fresh = `refs/forge/lane-base/${f.time.value}-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
  f.refs.add("refs/forge/lane-base/1-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  f.refs.add(fresh);
  await f.run();
  expect([...f.refs]).toEqual([fresh]);
}, 30_000);

const own = "forge-lane-ref-11111111-2222-4333-8444-555555555555.lock";
const stale = (ms: number, uuid: string) =>
  `refs/forge/lane-base/${ms}-${uuid}`;

test.each([{ live: false }, { live: true }])(
  "the sweep preserves foreign owner markers and both private refs when its PID is locally live=$live",
  async ({ live }) => {
    const f = fixture();
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "forge-foreign-ref-")),
    );
    const uuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const lockPath = `forge-lane-ref-${uuid}.lock`;
    const path = join(root, lockPath);
    const marker = "owner-12345-bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const record = JSON.stringify({
      hostIdentity: "fedcba9876543210",
      startTime: "linux-starttime-v1:100",
    });
    const lease = createCloneFilesLease({
      projectRoot: root,
      gitDirectory: root,
      commonDirectory: root,
      read: true,
      write: true,
      signal: new AbortController().signal,
      hostIdentity: "0123456789abcdef",
      processProbe: () => {
        if (!live) throw Object.assign(new Error("dead"), { code: "ESRCH" });
      },
      processStartTime: () => "linux-starttime-v1:101",
    });
    mkdirSync(path);
    writeFileSync(join(path, marker), record);
    const refs = [stale(1, uuid), `refs/forge/lane-close/1-${uuid}`];
    for (const ref of refs) f.refs.add(ref);
    const original = f.services.files.lock;
    f.services.files.lock = ([name]: string[]) => {
      if (name !== lockPath) return original([name!]);
      const held = lease.service.lock([name], { recoverDeadOwner: true });
      return { release: () => void held.release() };
    };
    try {
      await f.run();
      expect([...f.refs]).toEqual(refs);
      expect(readdirSync(path)).toEqual([marker]);
      expect(readFileSync(join(path, marker), "utf8")).toBe(record);
      expect(
        f.calls.filter(
          (args) => args[0] === "update-ref" && refs.includes(args[2]!),
        ),
      ).toEqual([]);
    } finally {
      lease.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test("the start holds an exclusion lock for its ref while it fetches and releases it after", async () => {
  const f = fixture();
  let heldDuringFetch = false;
  f.hooks.afterFetch = () => {
    heldDuringFetch = f.held.has(own);
  };
  await f.run();
  expect(heldDuringFetch).toBe(true);
  expect(f.held.size).toBe(0);
}, 30_000);

test("the sweep keeps a ref older than an hour while its owner still holds the lock", async () => {
  const f = fixture(),
    uuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    behind = stale(f.time.value - 3 * 3600000, uuid);
  f.refs.add(behind);
  f.held.add(`forge-lane-ref-${uuid}.lock`);
  await f.run();
  expect([...f.refs]).toEqual([behind]);
}, 30_000);

test("the sweep removes a ref dated more than an hour ahead when no owner holds it", async () => {
  const f = fixture(),
    ahead = stale(
      f.time.value + 3 * 3600000,
      "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    );
  f.refs.add(ahead);
  await f.run();
  expect(f.refs.size).toBe(0);
}, 30_000);

test("the sweep keeps a ref dated more than an hour ahead while its owner holds the lock", async () => {
  const f = fixture(),
    uuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    ahead = stale(f.time.value + 3 * 3600000, uuid);
  f.refs.add(ahead);
  f.held.add(`forge-lane-ref-${uuid}.lock`);
  await f.run();
  expect([...f.refs]).toEqual([ahead]);
}, 30_000);

for (const live of [false, true]) {
  test(`a sweep probes at most 32 ${live ? "live" : "abandoned"} owners and the next sweep continues`, async () => {
    const f = fixture();
    for (let index = 0; index < 40; index++) {
      const uuid = `${index.toString(16).padStart(8, "0")}-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
      f.refs.add(stale(1, uuid));
      if (live) f.held.add(`forge-lane-ref-${uuid}.lock`);
    }
    await f.run();
    expect(f.probes).toHaveLength(32);
    expect(f.refs.size).toBe(live ? 40 : 8);
    if (live) f.held.clear();
    f.probes.length = 0;
    await f.run();
    expect(f.probes).toHaveLength(live ? 32 : 8);
    expect(f.refs.size).toBe(live ? 8 : 0);
    expect(f.held.size).toBe(0);
  }, 30_000);
}

test("rotating sweeps reach abandoned refs while the first 32 owners stay live", async () => {
  const f = fixture();
  const liveRefs: string[] = [];
  for (let index = 0; index < 40; index++) {
    const uuid = `${index.toString(16).padStart(8, "0")}-bbbb-4ccc-8ddd-eeeeeeeeeeee`;
    const ref = stale(1, uuid);
    f.refs.add(ref);
    if (index < 32) {
      f.held.add(`forge-lane-ref-${uuid}.lock`);
      liveRefs.push(ref);
    }
  }
  for (const offset of [0, 32]) {
    f.hooks.uuid = `${offset.toString(16).padStart(8, "0")}-2222-4333-8444-555555555555`;
    f.probes.length = 0;
    await f.run();
    expect(f.probes).toHaveLength(32);
    expect(f.held.size).toBe(32);
    expect(liveRefs.every((ref) => f.refs.has(ref))).toBe(true);
    if (offset === 0) expect(f.refs.size).toBe(40);
  }
  expect([...f.refs]).toEqual(liveRefs);
}, 30_000);
