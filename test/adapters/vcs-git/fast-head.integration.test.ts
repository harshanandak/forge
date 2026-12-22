import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProcessPort } from "../../../src/adapters/process/index.ts";
import {
  checkoutScopeRoot,
  createVcsPort,
  mainCheckoutPath,
} from "../../../src/adapters/vcs-git/index.ts";
import type { ProcessPort } from "../../../src/ports/process.ts";
import { childStep } from "../../child-step.ts";
import { NO_BACKGROUND_WORKTREE_PRUNE } from "../../support/git-history.ts";
import { fakeProcess } from "../process/fake-process.ts";

setDefaultTimeout(60_000);

const realProcess = createProcessPort({
  supervision: {
    cleanupTimeoutMs: 5000,
    pollIntervalMs: 25,
    drainTimeoutMs: 250,
    maxConcurrent: 1,
  },
});
const baseEnv: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) {
  if (value !== undefined) baseEnv[name] = value;
}
const identity = [
  ...NO_BACKGROUND_WORKTREE_PRUNE,
  "-c",
  "user.name=Forge Test",
  "-c",
  "user.email=test@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "init.defaultBranch=main",
];

let work: string;
let counter = 0;

function countingProcess(): ProcessPort & { readonly calls: string[][] } {
  const calls: string[][] = [];
  return {
    ...realProcess,
    calls,
    run(executable, args, options) {
      calls.push([...args]);
      return realProcess.run(executable, args, options);
    },
  };
}

function zeroSpawnVcs() {
  return createVcsPort({
    process: fakeProcess([]),
    env: baseEnv,
    timeoutMs: 1000,
    maxOutputBytes: 1000,
  });
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = { ...baseEnv };
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith("GIT_")) delete env[name];
  }
  const found = realProcess.resolve("git", env);
  if (found.kind !== "resolved") throw new Error("git is not installed");
  return childStep(`git ${args.join(" ")}`, async () => {
    const result = await realProcess.run(found, [...identity, ...args], {
      cwd,
      env,
      timeoutMs: 20_000,
      maxOutputBytes: 1_000_000,
    });
    if (result.exitCode !== 0)
      throw new Error(`exit ${result.exitCode}: ${result.stderr}`);
    return result.stdout.trim();
  });
}

async function createRepo(branch = "main"): Promise<string> {
  const dir = join(work, `repo-${++counter}`);
  mkdirSync(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", branch);
  writeFileSync(join(dir, "file.txt"), "one\n");
  await git(dir, "add", "file.txt");
  await git(dir, "commit", "-q", "-m", "initial");
  return dir;
}

beforeAll(() => {
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "forge-fast-head-")));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

test("normal repository reads root, branch, detached HEAD, and commit OID without spawning git", async () => {
  const repo = await createRepo("main");
  const nested = join(repo, "a", "b");
  mkdirSync(nested, { recursive: true });
  const vcs = zeroSpawnVcs();

  expect(await vcs.root(nested)).toBe(repo);
  expect(await vcs.currentBranch(repo)).toBe("main");
  const head = await git(repo, "rev-parse", "HEAD");
  expect(await vcs.revision(repo, "HEAD")).toBe(head);
  expect(await vcs.revision(repo, "refs/heads/main")).toBe(head);
  expect(await vcs.revision(repo, "main")).toBe(head);

  await git(repo, "checkout", "-q", "--detach");
  expect(await vcs.currentBranch(repo)).toBeUndefined();
  expect(await vcs.revision(repo, "HEAD")).toBe(head);

  await git(repo, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
  await git(repo, "symbolic-ref", "HEAD", "refs/heads/alias");
  expect(await vcs.currentBranch(repo)).toBe("main");
  expect(await vcs.revision(repo, "HEAD")).toBe(head);
});

test("unborn branch reads branch name without spawning git", async () => {
  const unborn = join(work, `unborn-${++counter}`);
  mkdirSync(unborn, { recursive: true });
  await git(unborn, "init", "-q", "-b", "trunk");
  const vcs = zeroSpawnVcs();
  expect(await vcs.currentBranch(unborn)).toBe("trunk");
});

test("packed refs and remote HEAD resolve cleanly with zero git spawns", async () => {
  const origin = await createRepo("release/main");
  const clone = join(work, `clone-${++counter}`);
  await git(work, "clone", "-q", origin, clone);
  await git(clone, "checkout", "-q", "-b", "feature/packed");
  writeFileSync(join(clone, "file.txt"), "two\n");
  await git(clone, "commit", "-q", "-am", "second");
  await git(clone, "pack-refs", "--all");

  const vcs = zeroSpawnVcs();
  const head = await git(clone, "rev-parse", "HEAD");
  expect(await vcs.revision(clone, "HEAD")).toBe(head);
  expect(await vcs.revision(clone, "feature/packed")).toBe(head);
  expect(await vcs.defaultBranch(clone, "origin")).toBe("release/main");
  expect(await vcs.defaultBranch(clone, "upstream")).toMatchObject({
    kind: "unavailable",
  });
});

test("symlink crossing into another repository discovers the target repository", async () => {
  const outer = await createRepo("outer");
  const inner = await createRepo("inner");
  const sub = join(inner, "sub");
  mkdirSync(sub, { recursive: true });
  const link = join(outer, "link-to-inner");
  symlinkSync(sub, link, "junction");

  const vcs = zeroSpawnVcs();
  expect(await vcs.root(link)).toBe(inner);
  expect(await vcs.currentBranch(link)).toBe("inner");
});

test("linked worktrees match real git across mainCheckoutPath, checkoutScopeRoot, and VcsPort with zero spawns", async () => {
  const origin = await createRepo("main");
  const mainRepo = join(work, `main-wt-${++counter}`);
  await git(work, "clone", "-q", origin, mainRepo);
  const linked = join(work, `linked-wt-${++counter}`);
  await git(mainRepo, "worktree", "add", "-q", "-b", "wt/topic", linked);
  const nestedLinked = join(linked, "sub", "dir");
  const nestedMain = join(mainRepo, "sub", "dir");
  mkdirSync(nestedLinked, { recursive: true });
  mkdirSync(nestedMain, { recursive: true });

  const zeroProc = fakeProcess([]);
  const opts = {
    process: zeroProc,
    env: baseEnv,
    timeoutMs: 1000,
    maxOutputBytes: 1000,
  };
  expect(await mainCheckoutPath(nestedLinked, opts)).toBe(nestedMain);
  expect(await checkoutScopeRoot(nestedLinked, opts)).toBe(mainRepo);

  const vcs = zeroSpawnVcs();
  const linkedHead = await git(linked, "rev-parse", "HEAD");
  expect(await vcs.root(nestedLinked)).toBe(linked);
  expect(await vcs.currentBranch(linked)).toBe("wt/topic");
  expect(await vcs.revision(linked, "HEAD")).toBe(linkedHead);
  expect(await vcs.defaultBranch(linked, "origin")).toBe("main");
});

test("ambiguous refs, annotated tags, short hashes, and env overrides fall back to real git", async () => {
  const repo = await createRepo("shared");
  writeFileSync(join(repo, "file.txt"), "two\n");
  await git(repo, "commit", "-q", "-am", "second");
  await git(repo, "tag", "-a", "shared", "-m", "tag on second");
  await git(repo, "tag", "-a", "v1", "-m", "annotated");
  const tagOid = await git(repo, "rev-parse", "v1");
  await git(repo, "update-ref", "refs/remotes/origin/tag", tagOid);

  const proc = countingProcess();
  const vcs = createVcsPort({
    process: proc,
    env: baseEnv,
    timeoutMs: 10_000,
    maxOutputBytes: 1_000_000,
  });

  const head = await git(repo, "rev-parse", "HEAD");
  expect(await vcs.revision(repo, "v1")).toBe(head);
  expect(await vcs.revision(repo, "refs/remotes/origin/tag")).toBe(head);
  expect(await vcs.revision(repo, "shared")).toBe(head);
  expect(await vcs.revision(repo, head.slice(0, 7))).toBe(head);
  expect(await vcs.revision(repo, "HEAD~1")).toBe(
    await git(repo, "rev-parse", "HEAD~1"),
  );
  expect(await vcs.revision(repo, "missing-ref")).toMatchObject({
    kind: "unavailable",
  });
  expect(proc.calls.length).toBe(6);

  const overProc = countingProcess();
  const overridden = createVcsPort({
    process: overProc,
    env: { ...baseEnv, GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'" },
    timeoutMs: 10_000,
    maxOutputBytes: 1_000_000,
  });
  expect(await overridden.currentBranch(repo)).toBe("shared");
  expect(overProc.calls.length).toBe(1);
});

test("reftable markers fall back to git instead of reading plain refs", async () => {
  const repo = await createRepo("main");
  mkdirSync(join(repo, ".git", "reftable"), { recursive: true });
  writeFileSync(
    join(repo, ".git", "config"),
    "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable\n",
  );

  const fakeGit = fakeProcess(["git"], () => ({
    stdout: "refs/heads/reftable-branch\n",
  }));
  const vcs = createVcsPort({
    process: fakeGit,
    env: baseEnv,
    timeoutMs: 1000,
    maxOutputBytes: 1000,
  });
  expect(await vcs.currentBranch(repo)).toBe("reftable-branch");
  expect(fakeGit.runs.map((run) => [...run.args])).toEqual([
    ["symbolic-ref", "--quiet", "HEAD"],
  ]);
});

test("malformed ref names, main-worktree namespace, private worktree refs, missing commit objects, and invalid core booleans behave like git", async () => {
  const repo = await createRepo("main");
  const head = await git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, ".git", "refs", "heads", ".hidden"), `${head}\n`);
  writeFileSync(join(repo, ".git", "refs", "heads", "trailing."), `${head}\n`);

  const proc = countingProcess();
  const vcs = createVcsPort({
    process: proc,
    env: baseEnv,
    timeoutMs: 10_000,
    maxOutputBytes: 1_000_000,
  });
  expect(await vcs.revision(repo, "refs/heads/.hidden")).toMatchObject({
    kind: "unavailable",
  });
  expect(await vcs.revision(repo, "refs/heads/trailing.")).toMatchObject({
    kind: "unavailable",
  });

  await git(repo, "branch", "main-worktree/HEAD", head);
  writeFileSync(join(repo, "file.txt"), "two\n");
  await git(repo, "commit", "-q", "-am", "second");
  const second = await git(repo, "rev-parse", "HEAD");
  expect(await vcs.revision(repo, "main-worktree/HEAD")).toBe(second);

  const missingObj = join(
    repo,
    ".git",
    "objects",
    second.slice(0, 2),
    second.slice(2),
  );
  rmSync(missingObj, { force: true });
  expect(await vcs.revision(repo, "HEAD")).toMatchObject({
    kind: "unavailable",
  });

  const linkedRepo = await createRepo("main");
  const linkedWt = join(work, `priv-wt-${++counter}`);
  await git(linkedRepo, "worktree", "add", "-q", "-b", "topic", linkedWt);
  await git(
    linkedRepo,
    "update-ref",
    "--no-deref",
    "refs/worktree/branch",
    "HEAD",
  );
  await git(
    linkedRepo,
    "symbolic-ref",
    "refs/worktree/branch",
    "refs/heads/main",
  );
  await git(
    linkedWt,
    "symbolic-ref",
    "refs/worktree/branch",
    "refs/heads/topic",
  );
  await git(
    linkedWt,
    "symbolic-ref",
    "refs/heads/alias-private",
    "refs/worktree/branch",
  );
  await git(linkedWt, "symbolic-ref", "HEAD", "refs/heads/alias-private");
  expect(await zeroSpawnVcs().currentBranch(linkedWt)).toBe("topic");

  const badBool = await createRepo("main");
  writeFileSync(
    join(badBool, ".git", "config"),
    "[core]\n\trepositoryformatversion = 0\n\tignorecase = maybe\n",
  );
  const badProc = countingProcess();
  const badVcs = createVcsPort({
    process: badProc,
    env: baseEnv,
    timeoutMs: 10_000,
    maxOutputBytes: 1_000_000,
  });
  await expect(badVcs.currentBranch(badBool)).rejects.toThrow(/bad boolean/i);
  expect(badProc.calls.length).toBe(1);
});
