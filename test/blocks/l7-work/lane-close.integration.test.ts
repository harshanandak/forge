import {
  laneCommands,
  laneRepository,
  landFixtureMerge,
  pullFiles,
} from "./lane-repository-fixture.ts";
import {
  brief,
  call,
  cli,
  configure,
  countGit,
  git,
  issue,
  origin,
  repo,
  root,
  setup,
  spawnedCli,
  start,
  teardown,
} from "./lane-start-fixture.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";

beforeAll(async () => {
  await setup();
  await configure(30);
}, 30000);
afterAll(teardown, 30000);

test("hosted lane close records CI Gate evidence and frees the cap without changing a failed receipt", async () => {
  const sandbox = realpathSync(
    mkdtempSync(join(tmpdir(), "forge-hosted-close-")),
  );
  let commands: Awaited<ReturnType<typeof laneCommands>> | undefined;
  try {
    const { repo } = laneRepository(sandbox, brief, {
      max: 1,
      base: "main",
      checkExit: 1,
    });
    commands = await laneCommands(sandbox, repo);
    const { call, cli, good } = commands;
    const start = (id: string) =>
      call("lane.start", { id, branch: `feat/${id}`, brief });
    const addIssue = async (title: string) =>
      String((await good("issue.create", { title })).id);
    const id = await addIssue("Hosted lane");
    const started = await start(id);
    expect(started.ok).toBe(true);
    const head = String(started.result.base);
    await good("issue.claim", { id });
    const blocked = await addIssue("Replacement lane");
    expect((await start(blocked)).error?.code).toBe("LIMIT_REACHED");
    const failed = await call("check.run", { checks: ["acceptance"] });
    expect(failed.ok, JSON.stringify(failed)).toBe(false);
    expect(failed.error?.code).toBe("CHECK_FAIL");
    const failedReceipt = String(failed.result.id);
    const failedBefore = (await call("check.show", { id: failedReceipt }))
      .result;
    expect(failedBefore).toMatchObject({ status: "FAIL" });
    const url = "https://github.com/harshanandak/forge/pull/42";
    const pr = {
      state: "MERGED",
      headRefName: `feat/${id}`,
      baseRefName: "main",
      headRefOid: head,
      mergeCommit: { oid: landFixtureMerge(repo, head) },
      url,
      baseRefOid: head,
      mergeStateStatus: "UNKNOWN",
      changedFiles: 1,
    };
    const gate = {
      __typename: "CheckRun",
      databaseId: 17,
      name: "CI Gate",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      isRequired: true,
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: { workflow: { databaseId: 10 } },
        commit: { oid: head },
        repository: { nameWithOwner: "harshanandak/forge" },
      },
    };
    const contexts = {
      totalCount: 1,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [gate],
    };
    const object = { oid: head, statusCheckRollup: { contexts } };
    pullFiles(sandbox);
    writeFileSync(join(sandbox, "bin/pull.json"), JSON.stringify(pr));
    writeFileSync(
      join(sandbox, "bin/checks.json"),
      JSON.stringify([{ data: { repository: { object } } }]),
    );
    const result = await cli([
      "lane",
      "close",
      id,
      "--pr",
      "42",
      "--hosted-evidence",
    ]);
    expect(result.result, JSON.stringify(result)).toMatchObject({
      status: "closed",
      removed: true,
    });
    const evidence = `github-actions:check-run:17:${head}:success`;
    expect((await call("issue.show", { id })).result).toMatchObject({
      receipt: evidence,
    });
    expect((await call("check.show", { id: failedReceipt })).result).toEqual(
      failedBefore,
    );
    expect((await call("check.show", { id: evidence })).error?.code).toBe(
      "INPUT_INVALID",
    );
    expect(registry(repo).some((lane) => lane.issue === id)).toBe(false);
    expect((await start(blocked)).ok).toBe(true);
    expect((await call("issue.claim", { id: blocked })).ok).toBe(true);
    expect(
      (
        await call("lane.close", {
          id: blocked,
          noPr: true,
          dropped: "Fixture complete",
        })
      ).ok,
    ).toBe(true);
  } finally {
    try {
      await commands?.dispose();
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }
}, 30_000);

async function closeFixture(deliveredFile?: string) {
  const id = await issue();
  const closeRecord = (await start(id)).result;
  expect((await call("issue.claim", { id })).ok).toBe(true);
  const worktree = String(closeRecord.worktree);
  let head = git(["rev-parse", "HEAD"], worktree);
  const firstParent = deliveredFile === undefined ? undefined : head;
  if (deliveredFile !== undefined) {
    writeFileSync(join(worktree, deliveredFile), "fixture delivery\n");
    git(["add", "--", deliveredFile], worktree);
    git(["commit", "-m", "Deliver fixture file"], worktree);
    head = git(["rev-parse", "HEAD"], worktree);
  }
  const merge = landFixtureMerge(repo, head, firstParent);
  git(["merge", "--ff-only", merge]);
  const pull = {
    state: "MERGED",
    headRefName: closeRecord.branch,
    baseRefName: "main",
    headRefOid: head,
    mergeCommit: { oid: merge },
    url: "https://github.com/example/project/pull/42",
  };
  writeFileSync(join(root, "pull.json"), JSON.stringify(pull));
  writeFileSync(
    join(root, "bin/gh.cjs"),
    `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(join(root, "pull.json"))}, 'utf8'));`,
  );
  writeFileSync(
    join(root, "bin/gh"),
    `#!/bin/sh\nexec node "${join(root, "bin/gh.cjs").replaceAll("\\", "/")}" "$@"\n`,
  );
  chmodSync(join(root, "bin/gh"), 0o755);
  writeFileSync(
    join(root, "bin/gh.cmd"),
    `@echo off\r\nnode "${join(root, "bin/gh.cjs")}" %*\r\n`,
  );
  return { id, lane: closeRecord, head, pull };
}
function localClose(id: string, extra: Record<string, unknown>) {
  return call("lane.close", { id, pr: 42, ...extra });
}
function close(
  id: string,
  extra: Record<string, unknown>,
  cwd = repo,
  session = "lane-acceptance",
  nodeArgs: readonly string[] = [],
) {
  const args = ["--input", JSON.stringify({ id, pr: 42, ...extra })];
  return spawnedCli(
    ["lane", "close", ...args],
    cwd,
    session,
    join(root, "bin") + delimiter + process.env.PATH,
    nodeArgs,
  );
}

test("lane close drops a clean no-PR lane at base and records the reason", async () => {
  const { id, lane } = await closeFixture();
  const result = close(id, {
    pr: undefined,
    noPr: true,
    dropped: "Abandoned before PR",
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(existsSync(String(lane.worktree))).toBe(false);
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect((await call("issue.show", { id })).result.status).toBe("open");
  expect(
    JSON.stringify((await call("issue.comments", { id })).result),
  ).toContain("Abandoned before PR");
}, 30000);

test.each(["no-pr", "merged keep-open"])(
  "a repeated %s close cannot bypass a different session's lease",
  async (mode) => {
    const { id, head } = await closeFixture();
    const input =
      mode === "no-pr"
        ? { pr: undefined, noPr: true, dropped: "Paused work" }
        : { receipt: await receipt(), keepOpen: true };
    expect((await localClose(id, input)).ok).toBe(true);
    expect((await call("issue.release", { id })).ok).toBe(true);
    expect(spawnedCli(["issue", "claim", id], repo, "lane-second").ok).toBe(
      true,
    );
    const { result: secondCheckout } = await start(id);
    if (mode === "merged keep-open")
      git(["reset", "--keep", head], String(secondCheckout.worktree));
    const before = git(["rev-parse", String(secondCheckout.branch)]);
    expect((await localClose(id, input)).ok).toBe(false);
    expect(existsSync(String(secondCheckout.worktree))).toBe(true);
    expect(git(["rev-parse", String(secondCheckout.branch)])).toBe(before);
    const closed = close(id, input, repo, "lane-second");
    expect(closed.ok, JSON.stringify(closed)).toBe(true);
    if (mode === "no-pr") {
      const directory = join(repo, ".git/forge-lane-runs", id);
      const archives = readdirSync(directory).filter((name) =>
        name.startsWith("close-no-pr-"),
      );
      expect(archives).toHaveLength(2);
      for (const name of archives)
        expect(
          JSON.parse(readFileSync(join(directory, name), "utf8")),
        ).toMatchObject({ dropped: "Paused work" });
    }
  },
  30000,
);

test("no-PR close explains how to repair a legacy lane without a recorded base", async () => {
  const { id, lane } = await closeFixture();
  writeFileSync(
    join(repo, ".git/forge-lanes.json"),
    JSON.stringify(registry().map(({ base: _base, ...row }) => row)),
  );
  const result = close(id, {
    pr: undefined,
    noPr: true,
    dropped: "Legacy lane",
  });
  expect(result.error?.message).toContain(
    "Re-record its verified starting commit",
  );
  expect(result.error?.message).toContain("--pr instead of --no-pr");
  expect(existsSync(String(lane.worktree))).toBe(true);
  expect(git(["branch", "--list", String(lane.branch)])).toContain(
    String(lane.branch),
  );
}, 30000);

test("lane close refuses a dirty no-PR drop and preserves ahead commits", async () => {
  const { id, lane } = await closeFixture(),
    laneDirectory = String(lane.worktree);
  writeFileSync(join(laneDirectory, "unfinished"), "keep");
  const input = { pr: undefined, noPr: true, dropped: "Paused work" };
  expect(close(id, input).error?.code).toBe("INPUT_CONFLICT");
  expect(existsSync(laneDirectory)).toBe(true);
  git(["add", "unfinished"], laneDirectory);
  git(["commit", "-m", "preserve this work"], laneDirectory);
  const head = git(["rev-parse", "HEAD"], laneDirectory);
  const result = close(id, input);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(existsSync(laneDirectory)).toBe(false);
  expect(git(["rev-parse", String(lane.branch)])).toBe(head);
  const notes = JSON.stringify((await call("issue.comments", { id })).result);
  expect(notes).toContain(head);
  expect(notes).toContain("preserve this work");
}, 30000);

test("lane close invoked inside the lane finishes post-removal cleanup", async () => {
  const { id, lane } = await closeFixture();
  const proof = await receipt(),
    laneDirectory = String(lane.worktree);
  mkdirSync(join(laneDirectory, ".forge"));
  writeFileSync(
    join(laneDirectory, ".forge/config.yaml"),
    readFileSync(join(repo, ".forge/config.yaml")),
  );
  writeFileSync(join(repo, ".git/info/exclude"), ".worktrees/\n.forge/\n");
  const result = close(
    id,
    { receipt: proof, discardIgnored: true },
    laneDirectory,
  );
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(existsSync(String(lane.worktree))).toBe(false);
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect(registry().some((row) => row.issue === id)).toBe(false);
}, 30000);

test("lane close discards an ignored worktree tree natively within its close budget", async () => {
  const { id, lane } = await closeFixture(),
    proof = await receipt(),
    laneDirectory = String(lane.worktree);
  const exclude = join(repo, ".git/info/exclude");
  writeFileSync(
    exclude,
    `${readFileSync(exclude, "utf8")}node_modules/\nkeep.env\n`,
  );
  for (let index = 0; index < 25; index++) {
    const directory = join(laneDirectory, "node_modules", `fixture-${index}`);
    mkdirSync(directory, { recursive: true });
    for (let file = 0; file < 8; file++)
      writeFileSync(join(directory, `file-${file}.js`), "fixture\n");
  }
  mkdirSync(join(laneDirectory, "cloud", "node_modules", "fixture"), {
    recursive: true,
  });
  writeFileSync(
    join(laneDirectory, "cloud", "node_modules", "fixture", "index.js"),
    "fixture\n",
  );
  writeFileSync(join(laneDirectory, "keep.env"), "TOKEN=fixture\n");
  const refused = await localClose(id, { receipt: proof });
  expect(refused.error?.code, JSON.stringify(refused)).toBe("INPUT_CONFLICT");
  expect(refused.error?.message).toContain("keep.env");
  expect(existsSync(join(laneDirectory, "node_modules"))).toBe(true);
  const result = close(id, { receipt: proof, discardIgnored: true });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result.result).toMatchObject({
    issue: id,
    status: "closed",
    removed: true,
  });
  expect(result.result.discarded).toContain("node_modules/");
  expect(existsSync(laneDirectory)).toBe(false);
  expect(
    readdirSync(join(repo, ".worktrees")).filter((name) =>
      name.startsWith(".discard-"),
    ),
  ).toEqual([]);
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect(registry().some((row) => row.issue === id)).toBe(false);
}, 30000);

test.each([
  ["skip-worktree", "--skip-worktree", "--no-skip-worktree"],
  ["assume-unchanged", "--assume-unchanged", "--no-assume-unchanged"],
] as const)(
  "lane close refuses a %s file with hidden edits even with --discard-ignored until cleared",
  async (name, setFlag, clearFlag) => {
    const file = `${name}-tracked.txt`;
    const { id, lane } = await closeFixture(file),
      proof = await receipt(),
      laneDirectory = String(lane.worktree),
      tracked = join(laneDirectory, file);
    git(["update-index", setFlag, "--", file], laneDirectory);
    writeFileSync(tracked, "hidden local edit\n");
    expect(
      git(["status", "--porcelain", "--untracked-files=all"], laneDirectory),
    ).toBe("");
    const expectedMessage = `Clear assume-unchanged or skip-worktree flags before closing the lane: ${file}`;
    for (const extra of [
      { receipt: proof },
      { receipt: proof, discardIgnored: true },
    ]) {
      const refused = await localClose(id, extra);
      expect(refused.ok, JSON.stringify(refused)).toBe(false);
      expect(refused.error?.code).toBe("INPUT_CONFLICT");
      expect(refused.error?.message).toBe(expectedMessage);
      expect(readFileSync(tracked, "utf8")).toBe("hidden local edit\n");
      expect(existsSync(laneDirectory)).toBe(true);
      expect(git(["branch", "--list", String(lane.branch)])).toContain(
        String(lane.branch),
      );
      expect((await call("issue.show", { id })).result.status).toBe("open");
      expect((await call("issue.comments", { id })).result.records).toEqual([]);
      expect(existsSync(join(repo, `.git/forge-lane-close-${id}.json`))).toBe(
        false,
      );
    }
    git(["update-index", clearFlag, "--", file], laneDirectory);
    git(["checkout", "--", file], laneDirectory);
    const closed = close(id, { receipt: proof });
    expect(closed.ok, JSON.stringify(closed)).toBe(true);
    expect(closed.result).toMatchObject({
      issue: id,
      status: "closed",
      removed: true,
    });
    expect(existsSync(laneDirectory)).toBe(false);
    expect(git(["branch", "--list", String(lane.branch)])).toBe("");
    expect((await call("issue.show", { id })).result.status).toBe("closed");
  },
  30000,
);

async function receipt() {
  const result = await call("check.run", { checks: ["acceptance"] });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return String(result.result.id);
}
function registry(cwd = repo) {
  return JSON.parse(
    readFileSync(join(cwd, ".git/forge-lanes.json"), "utf8"),
  ) as Record<string, unknown>[];
}

test("lane close CLI learns delivered files on a legacy issue with a verified receipt", async () => {
  const path = "legacy-delivery.txt";
  const { id, lane, pull } = await closeFixture(path),
    proof = await receipt();
  const previous = (await call("issue.show", { id })).result;
  expect(previous).not.toHaveProperty("expectedFiles");
  expect(previous).not.toHaveProperty("actualFiles");
  expect(previous).not.toHaveProperty("filesAt");
  expect((await localClose(id, { receipt: "missing" })).error?.code).toBe(
    "RECEIPT_INVALID",
  );
  expect(existsSync(join(repo, `.git/forge-lane-close-${id}.json`))).toBe(
    false,
  );
  const contender = `
const fs = require('node:fs');
const staged = fs.mkdtempSync(${JSON.stringify(join(root, "contender-"))});
fs.writeFileSync(staged + '/owner', 'held');
try { fs.renameSync(staged, ${JSON.stringify(join(repo, `.git/forge-lane-${id}.lock`))}); fs.writeFileSync(${JSON.stringify(join(root, "contender"))}, 'entered'); }
catch { fs.writeFileSync(${JSON.stringify(join(root, "contender"))}, 'excluded'); }
finally { fs.rmSync(staged, { recursive: true, force: true }); }
`;
  const ghScript = join(root, "bin/gh.cjs");
  writeFileSync(ghScript, contender + readFileSync(ghScript, "utf8"));
  const result = close(id, { receipt: proof });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(readFileSync(join(root, "contender"), "utf8")).toBe("excluded");
  expect(result.result).toMatchObject({
    issue: id,
    status: "closed",
    removed: true,
  });
  expect((await call("issue.show", { id })).result).toMatchObject({
    status: "closed",
    receipt: proof,
    expectedFiles: [path],
    actualFiles: [path],
    filesAt: pull.mergeCommit.oid,
  });
  expect(result.result.leftover).toBeUndefined();
  expect(existsSync(String(lane.worktree))).toBe(false);
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect(registry().some((row) => row.issue === id)).toBe(false);
}, 30000);

test("lane close finishes and names a lane directory another process still uses", async () => {
  const { id, lane } = await closeFixture(),
    proof = await receipt(),
    laneDirectory = String(lane.worktree);
  const holder = spawn("node", ["-e", "setInterval(() => {}, 1000)"], {
    cwd: laneDirectory,
    stdio: "ignore",
    windowsHide: true,
  });
  const stopped = new Promise((done) => holder.once("exit", done));
  let result: ReturnType<typeof close>;
  try {
    result = close(id, { receipt: proof });
  } finally {
    holder.kill();
    await stopped;
  }
  expect(result.exit).toBe(process.platform === "win32" ? 2 : 0);
  const held = process.platform === "win32";
  expect(existsSync(laneDirectory)).toBe(held);
  expect(result.result).toMatchObject({
    issue: id,
    status: "closed",
    removed: true,
  });
  const leftover = result.result.leftover as
    { path: string; reason: string; next: string[][] } | undefined;
  if (held) {
    const lanePath = relative(repo, laneDirectory).replaceAll("\\", "/");
    expect(leftover).toMatchObject({
      path: lanePath,
      next: [["rmdir", lanePath]],
    });
    expect(leftover?.reason).toContain("failed to delete");
    expect(leftover).toMatchObject({ empty: true });
  } else expect(leftover).toBeUndefined();
  expect((await call("issue.show", { id })).result.status).toBe("closed");
  expect(git(["worktree", "list", "--porcelain"])).not.toContain(
    `branch refs/heads/${String(lane.branch)}`,
  );
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect(registry().some((row) => row.issue === id)).toBe(false);
  expect(existsSync(join(repo, `.git/forge-lane-close-${id}.json`))).toBe(
    false,
  );
  if (held) {
    expect(readdirSync(laneDirectory)).toEqual([]);
    rmdirSync(laneDirectory);
  }
}, 30000);

test("lane close names the closed issue and the worktree git kept, and the retry removes it", async () => {
  const { id, lane } = await closeFixture(),
    proof = await receipt(),
    laneDirectory = String(lane.worktree);
  git(["worktree", "lock", laneDirectory]);
  const failed = await localClose(id, { receipt: proof });
  expect(failed.ok, JSON.stringify(failed)).toBe(false);
  expect(failed.error?.code).toBe("INPUT_CONFLICT");
  const lanePath = relative(repo, laneDirectory).replaceAll("\\", "/");
  expect(failed.error?.message).toContain(`Issue ${id} is closed`);
  expect(failed.error?.message).toContain(lanePath);
  expect(failed.error?.message).not.toContain(laneDirectory);
  expect(failed.error?.message).not.toContain(repo.replaceAll("\\", "/"));
  expect(failed.error?.message).toContain("locked");
  expect((await call("issue.show", { id })).result.status).toBe("closed");
  expect(existsSync(laneDirectory)).toBe(true);
  git(["worktree", "unlock", laneDirectory]);
  const events = (await call("issue.events", { id })).result.events;
  const comments = (await call("issue.comments", { id })).result.records;
  const result = close(id, { receipt: proof });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result.result.leftover).toBeUndefined();
  expect(existsSync(laneDirectory)).toBe(false);
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect(registry().some((row) => row.issue === id)).toBe(false);
  expect((await call("issue.events", { id })).result.events).toEqual(events);
  expect((await call("issue.comments", { id })).result.records).toEqual(
    comments,
  );
}, 30000);

test("a close retried after git left an empty lane directory finishes without repeating the close", async () => {
  const { id, lane } = await closeFixture(),
    proof = await receipt(),
    laneDirectory = String(lane.worktree),
    branchLock = join(repo, ".git/refs/heads", `${String(lane.branch)}.lock`),
    lanePath = relative(repo, laneDirectory).replaceAll("\\", "/");
  writeFileSync(branchLock, "", { flag: "wx" });
  try {
    const failed = await localClose(id, { receipt: proof });
    expect(failed.error?.code, JSON.stringify(failed)).toBe("INPUT_CONFLICT");
  } finally {
    rmSync(branchLock);
  }
  expect(existsSync(laneDirectory)).toBe(false);
  mkdirSync(laneDirectory);
  expect((await call("issue.show", { id })).result.status).toBe("closed");
  const events = (await call("issue.events", { id })).result.events;
  const comments = (await call("issue.comments", { id })).result.records;
  const result = close(id, { receipt: proof });
  expect(result).toMatchObject({ ok: false, status: "INCOMPLETE", exit: 2 });
  expect(result.result).toMatchObject({
    issue: id,
    status: "closed",
    removed: true,
    leftover: { path: lanePath, next: [["rmdir", lanePath]] },
  });
  expect(result.result.leftover).toMatchObject({ empty: true });
  expect((await call("issue.events", { id })).result.events).toEqual(events);
  expect((await call("issue.comments", { id })).result.records).toEqual(
    comments,
  );
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect(registry().some((row) => row.issue === id)).toBe(false);
  expect(existsSync(join(repo, `.git/forge-lane-close-${id}.json`))).toBe(
    false,
  );
  expect(readdirSync(laneDirectory)).toEqual([]);
  rmdirSync(laneDirectory);
}, 30000);

test("a close retried through a linked .worktrees after the lane directory is gone finishes cleanup", async () => {
  const { id, lane } = await closeFixture(),
    proof = await receipt(),
    laneDirectory = String(lane.worktree),
    lanes = join(repo, ".worktrees"),
    moved = join(root, `lanes-${id}`),
    branchLock = join(repo, ".git/refs/heads", `${String(lane.branch)}.lock`);
  writeFileSync(branchLock, "", { flag: "wx" });
  try {
    const failed = await localClose(id, { receipt: proof });
    expect(failed.error?.code, JSON.stringify(failed)).toBe("INPUT_CONFLICT");
  } finally {
    rmSync(branchLock);
  }
  expect(existsSync(laneDirectory)).toBe(false);
  renameSync(lanes, moved);
  symlinkSync(moved, lanes, "junction");
  try {
    const result = close(id, { receipt: proof });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.result.leftover).toBeUndefined();
  } finally {
    unlinkSync(lanes);
    renameSync(moved, lanes);
  }
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect(registry().some((row) => row.issue === id)).toBe(false);
  expect(existsSync(join(repo, `.git/forge-lane-close-${id}.json`))).toBe(
    false,
  );
}, 30000);

test("a close retried through a .worktrees linked outside the checkout finishes cleanup and offers rmdir for an empty leftover", async () => {
  const { id, lane } = await closeFixture(),
    proof = await receipt(),
    laneDirectory = String(lane.worktree),
    lanes = join(repo, ".worktrees"),
    moved = join(root, `lanes-${id}`),
    branchLock = join(repo, ".git/refs/heads", `${String(lane.branch)}.lock`);
  writeFileSync(branchLock, "", { flag: "wx" });
  try {
    const failed = await localClose(id, { receipt: proof });
    expect(failed.error?.code, JSON.stringify(failed)).toBe("INPUT_CONFLICT");
  } finally {
    rmSync(branchLock);
  }
  expect(existsSync(laneDirectory)).toBe(false);
  renameSync(lanes, moved);
  symlinkSync(moved, lanes, "junction");
  try {
    mkdirSync(laneDirectory);
    const result = close(id, { receipt: proof });
    expect(result).toMatchObject({ ok: false, status: "INCOMPLETE", exit: 2 });
    const lanePath = relative(repo, laneDirectory).replaceAll("\\", "/");
    expect(result.result.leftover).toMatchObject({
      path: lanePath,
      empty: true,
      next: [["rmdir", lanePath]],
    });
    expect(readdirSync(laneDirectory)).toEqual([]);
  } finally {
    rmdirSync(laneDirectory);
    unlinkSync(lanes);
    renameSync(moved, lanes);
  }
  expect(git(["branch", "--list", String(lane.branch)])).toBe("");
  expect(registry().some((row) => row.issue === id)).toBe(false);
  expect(existsSync(join(repo, `.git/forge-lane-close-${id}.json`))).toBe(
    false,
  );
}, 30000);

test("lane close CLI drops a closed unmerged PR and keeps the issue and branch", async () => {
  const { id, lane, pull } = await closeFixture();
  git(["config", "user.name", "Lane test"], origin);
  git(["config", "user.email", "lane@example.test"], origin);
  const remoteHead = git(["commit-tree", "HEAD^{tree}", "-p", "HEAD"], origin);
  git(["--git-dir", origin, "update-ref", "refs/pull/42/head", remoteHead]);
  writeFileSync(
    join(root, "pull.json"),
    JSON.stringify({
      ...pull,
      headRefOid: remoteHead,
      state: "CLOSED",
      mergeCommit: null,
    }),
  );
  const result = close(id, { dropped: "Replaced by another approach" });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect((await call("issue.show", { id })).result.status).toBe("open");
  expect(existsSync(String(lane.worktree))).toBe(false);
  expect(git(["branch", "--list", String(lane.branch)])).toContain(
    String(lane.branch),
  );
  const records = (await call("issue.comments", { id })).result.records as {
    value: { body: string };
  }[];
  expect(
    records.filter((row) =>
      row.value.body.includes("Replaced by another approach"),
    ),
  ).toHaveLength(1);
}, 30000);

test("lane close CLI refuses a receipt for another merged PR on the same issue", async () => {
  const { id, lane, pull } = await closeFixture();
  const otherUrl = "https://github.com/example/project/pull/43";
  git(["switch", "--detach"]);
  let proof: string, otherHead: string;
  try {
    git(["commit", "--allow-empty", "-m", "other merged PR"]);
    otherHead = git(["rev-parse", "HEAD"]);
    proof = await receipt();
  } finally {
    git(["switch", "main"]);
  }
  expect(otherHead).not.toBe(pull.mergeCommit.oid);
  for (const url of [pull.url, otherUrl])
    expect(
      (await call("issue.link", { id, relation: "delivers", url })).ok,
    ).toBe(true);
  writeFileSync(
    join(root, "pull-43.json"),
    JSON.stringify({
      ...pull,
      url: otherUrl,
      headRefOid: otherHead,
      mergeCommit: { oid: otherHead },
    }),
  );
  writeFileSync(
    join(root, "bin/gh.cjs"),
    `const file = process.argv[4].endsWith('/43') ? 'pull-43.json' : 'pull.json';
process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(root)} + '/' + file, 'utf8'));`,
  );
  const result = close(id, { receipt: proof });
  expect(result.error?.code, JSON.stringify(result)).toBe(
    "RECEIPT_HEAD_MISMATCH",
  );
  expect((await call("issue.show", { id })).result.status).toBe("open");
  expect(existsSync(String(lane.worktree))).toBe(true);
  expect(existsSync(join(repo, `.git/forge-lane-close-${id}.json`))).toBe(
    false,
  );
  const run = join(repo, ".git", "forge-lane-runs", id, "builder");
  mkdirSync(run, { recursive: true });
  const reply = join(run, "reply.md");
  writeFileSync(reply, "builder report");
  const correct = await localClose(id, { receipt: await receipt() });
  expect(readFileSync(reply, "utf8")).toBe("builder report");
  expect(correct.ok, JSON.stringify(correct)).toBe(true);
  expect(existsSync(String(lane.worktree))).toBe(false);
}, 30000);

test("lane close CLI retries failed cleanup without another close event or comment", async () => {
  const { id, lane } = await closeFixture(),
    proof = await receipt();
  expect((await call("issue.release", { id })).ok).toBe(true);
  expect(close(id, { receipt: proof }).error?.code).toBe("CONTEXT_MISSING");
  expect((await call("issue.claim", { id })).ok).toBe(true);
  const lock = join(repo, ".git/forge-lanes.json.lock");
  writeFileSync(lock, "held", { flag: "wx" });
  try {
    const failed = await localClose(id, { receipt: proof });
    expect(failed.error?.code, JSON.stringify(failed)).toBe("INPUT_CONFLICT");
  } finally {
    rmSync(lock);
  }
  const accepted = (await call("issue.show", { id })).result;
  expect(accepted).toMatchObject({ status: "closed", receipt: proof });
  expect(existsSync(String(lane.worktree))).toBe(false);
  expect((await call("issue.release", { id })).ok).toBe(true);
  const released = (await call("issue.show", { id })).result;
  expect(released.lease).toBeUndefined();
  const beforeEvents = (await call("issue.events", { id })).result.events;
  const beforeComments = (await call("issue.comments", { id })).result.records;
  expect(beforeComments).toHaveLength(1);
  const result = close(id, { receipt: proof });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect((await call("issue.show", { id })).result).toEqual(released);
  expect((await call("issue.events", { id })).result.events).toEqual(
    beforeEvents,
  );
  expect((await call("issue.comments", { id })).result.records).toEqual(
    beforeComments,
  );
  expect(existsSync(join(repo, `.git/forge-lane-close-${id}.json`))).toBe(
    false,
  );
}, 30000);

test("lane close CLI refuses a nonempty run lock", async () => {
  const { id, lane } = await closeFixture(),
    lock = join(repo, `.git/forge-lane-${id}.lock`);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), "held");
  try {
    const result = close(id, { receipt: "unused" });
    expect(result.error?.code).toBe("INPUT_CONFLICT");
    expect(result.error?.message).toContain("run lock");
    expect(existsSync(String(lane.worktree))).toBe(true);
  } finally {
    rmSync(lock, { recursive: true });
  }
}, 30000);

test("lane close CLI refuses an unmerged PR before tracker or checkout changes", async () => {
  const { id, lane, pull } = await closeFixture();
  writeFileSync(
    join(root, "pull.json"),
    JSON.stringify({ ...pull, state: "OPEN", mergeCommit: null }),
  );
  expect(close(id, { receipt: "unused" }).error?.code).toBe("PR_NOT_MERGED");
  expect((await call("issue.show", { id })).result.status).toBe("open");
  expect(existsSync(String(lane.worktree))).toBe(true);
}, 30000);

test("lane close CLI resumes the helper journal after registry removal without duplicate comments", async () => {
  const { id, lane, head, pull } = await closeFixture(),
    proof = await receipt();
  const body = `PR #42 landed: ${pull.url}\nMerge commit: ${pull.mergeCommit.oid}\nReceipt: ${proof}\nChecks: acceptance: PASS`;
  expect((await call("issue.comment", { id, body })).ok).toBe(true);
  const journal = join(repo, `.git/forge-lane-close-${id}.json`);
  writeFileSync(
    journal,
    JSON.stringify({
      pr: 42,
      receipt: proof,
      keepOpen: false,
      dropped: "",
      branch: lane.branch,
      worktree: lane.worktree,
      head,
      mergeCommit: pull.mergeCommit.oid,
      claimed: true,
    }),
  );
  writeFileSync(
    join(repo, ".git/forge-lanes.json"),
    JSON.stringify(registry().filter((row) => row.issue !== id)),
  );
  expect(close(id, { receipt: proof }).ok).toBe(true);
  const records = (await call("issue.comments", { id })).result.records as {
    value: { body: string };
  }[];
  expect(records.filter((row) => row.value.body === body)).toHaveLength(1);
  expect(existsSync(journal)).toBe(false);
  expect(existsSync(String(lane.worktree))).toBe(false);
}, 30000);

test("lane registry survives a reverted display prefix for show, start and close", async () => {
  const id = await issue();
  const setPrefix = async (value: string) => {
    const current = await cli(["config", "show"]);
    expect(
      (
        await call("config.apply", {
          expectRevision: current.result.revision,
          patch: [{ op: "set", path: "/blocks/work/config/idPrefix", value }],
        })
      ).ok,
    ).toBe(true);
  };
  await setPrefix("temporary");
  const temporary = id.replace(/^sample-/, "temporary-"),
    lane = (await start(temporary)).result;
  await setPrefix("sample");
  expect((await call("lane.show", { id })).ok).toBe(true);
  expect((await start(id, { branch: lane.branch })).ok).toBe(true);
  expect((await start(await issue())).ok).toBe(true);
  const old = registry().map(({ issueId: _identity, ...row }) => row);
  writeFileSync(join(repo, ".git/forge-lanes.json"), JSON.stringify(old));
  expect((await call("lane.show", { id })).ok).toBe(true);
  expect((await call("issue.claim", { id })).ok).toBe(true);
  const head = git(["rev-parse", "HEAD"], String(lane.worktree));
  writeFileSync(
    join(root, "pull.json"),
    JSON.stringify({
      state: "CLOSED",
      headRefName: lane.branch,
      headRefOid: head,
      mergeCommit: null,
      url: "https://github.com/example/project/pull/42",
    }),
  );
  expect(close(id, { dropped: "Prefix recovery" }).ok).toBe(true);
}, 30000);

test.each(["direct", "retry", "edit"])(
  "set aside after fast-forward handles %s",
  async (mode) => {
    const { id, lane, head } = await closeFixture("delivery-" + mode);
    const dir = String(lane.worktree);
    const input = { receipt: await receipt(), setAside: true };
    git(["--git-dir", origin, "update-ref", "refs/pull/42/head", head]);
    git(["reset", "--hard", "HEAD^"], dir);
    const exclude = join(repo, ".git/info/exclude");
    const previous = readFileSync(exclude, "utf8");
    writeFileSync(exclude, previous + "\nignored-draft\n");
    try {
      mkdirSync(join(dir, "dist"));
      writeFileSync(join(dir, "dist", "ignored-draft"), "ignored");
      const files = ["tracked", "draft"];
      for (const file of files) writeFileSync(join(dir, file), file + " edit");
      if (mode !== "direct") {
        git(["worktree", "lock", dir]);
        const stopped = close(id, input);
        git(["worktree", "unlock", dir]);
        expect(stopped.error?.message).toContain("locked");
        if (mode === "edit") {
          writeFileSync(join(dir, "draft"), "later");
          expect(close(id, input).error?.message).toContain(
            "Lane changed after saving",
          );
          expect(readFileSync(join(dir, "draft"), "utf8")).toBe("later");
          writeFileSync(join(dir, "draft"), "draft edit");
        }
      }
      const count = join(root, "close-git-count");
      const result =
        mode === "direct"
          ? close(id, input, repo, "lane-acceptance", countGit(count))
          : close(id, input);
      if (mode === "direct") {
        const commands = readFileSync(count, "utf8").trim().split("\n");
        expect(commands).toContain("worktree remove");
        expect(commands.length).toBeLessThanOrEqual(71);
      }
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(existsSync(dir)).toBe(false);
      const ref = String(result.result.setAside);
      expect(git(["rev-parse", ref + "~2"])).toBe(head);
      expect(result.result.ignoredCount).toBe(1);
      expect(git(["ls-tree", ref, "dist/ignored-draft"])).toBe("");
      for (const file of files)
        expect(git(["show", ref + ":" + file])).toBe(file + " edit");
    } finally {
      writeFileSync(exclude, previous);
    }
  },
  60000,
);

const asideInput = {
  pr: undefined,
  noPr: true,
  dropped: "Save for later",
  setAside: true,
};

test("set aside restores raw bytes, staged content and deletions without moving a branch, stash or main index", async () => {
  const { id, lane, head } = await closeFixture();
  const dir = String(lane.worktree);
  const index = join(repo, ".git/index");
  const before = readFileSync(index);
  const stash = git(["stash", "list"]);
  const data = Buffer.from([0, 255, 13, 10, 0, 9]);
  writeFileSync(join(dir, "tracked"), "staged");
  git(["add", "tracked"], dir);
  unlinkSync(join(dir, "tracked"));
  writeFileSync(join(dir, "new file"), data);
  mkdirSync(join(dir, "dist"));
  const exclude = join(repo, ".git/info/exclude");
  const previous = readFileSync(exclude, "utf8");
  writeFileSync(exclude, previous + "\ndist/\n");
  writeFileSync(join(dir, "dist", "never-saved"), "ignored");
  try {
    const result = close(id, asideInput);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const ref = String(result.result.setAside);
    expect(ref.startsWith("refs/forge/set-aside/" + id + "/")).toBe(true);
    expect(result.result.ignoredCount).toBe(1);
    expect(JSON.stringify(result.result)).not.toContain("never-saved");
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(index)).toEqual(before);
    expect(git(["stash", "list"])).toBe(stash);
    expect(git(["rev-parse", String(lane.branch)])).toBe(head);
    expect(git(["show", ref + "^:tracked"])).toBe("staged");
    const [command, ...args] = result.result.restore as string[];
    expect(command).toBe("git");
    git(args);
    expect(readFileSync(join(dir, "new file"))).toEqual(data);
    expect(existsSync(join(dir, "tracked"))).toBe(false);
    expect(existsSync(join(dir, "dist", "never-saved"))).toBe(false);
    git(["worktree", "remove", dir]);
  } finally {
    writeFileSync(exclude, previous);
  }
}, 30000);

test("set aside restores changed bytes without checkout conversions", async () => {
  const { id, lane } = await closeFixture();
  const dir = String(lane.worktree);
  const files = {
    "encoded.txt": Buffer.from("changed\n", "utf16le"),
    "lines.txt": Buffer.from("one\ntwo\n"),
    "filtered.txt": Buffer.from("spaces   \n"),
  };
  git(["config", "filter.laneproof.smudge", "git stripspace"]);
  try {
    writeFileSync(
      join(dir, ".gitattributes"),
      "encoded.txt working-tree-encoding=UTF-16LE\nlines.txt text eol=crlf\nfiltered.txt filter=laneproof\n",
    );
    git(["add", "--", ".gitattributes"], dir);
    git(["commit", "-m", "Track checkout attributes"], dir);
    for (const [name, bytes] of Object.entries(files)) {
      writeFileSync(join(dir, name), bytes);
      git(["add", "--", name], dir);
      writeFileSync(join(dir, name), Buffer.concat([bytes, bytes]));
    }
    const result = close(id, asideInput);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    git((result.result.restore as string[]).slice(1));
    for (const [name, bytes] of Object.entries(files))
      expect(readFileSync(join(dir, name))).toEqual(
        Buffer.concat([bytes, bytes]),
      );
    git(["worktree", "remove", "--force", dir]);
  } finally {
    git(["config", "--unset", "filter.laneproof.smudge"]);
  }
}, 30000);

test.each([
  [
    "encoded.txt",
    "working-tree-encoding=UTF-16LE",
    Buffer.from("hello\n", "utf16le"),
  ],
  ["filtered.txt", "filter=laneproof", Buffer.from("spaces   \n")],
  ["ident.txt", "ident", Buffer.from("$Id$\n")],
])(
  "an unchanged %s refuses set aside and leaves the lane untouched",
  async (name, attr, bytes) => {
    const { id, lane } = await closeFixture();
    const dir = String(lane.worktree);
    git(["config", "filter.laneproof.smudge", "git stripspace"]);
    try {
      writeFileSync(join(dir, ".gitattributes"), `${name} ${attr}\n`);
      writeFileSync(join(dir, name), bytes);
      git(["add", "--", ".gitattributes", name], dir);
      git(["commit", "-m", "Track converted file"], dir);
      const saved = readFileSync(join(dir, name));
      writeFileSync(join(dir, "draft"), "keep me");
      const result = close(id, asideInput);
      expect(result.ok, JSON.stringify(result)).toBe(false);
      expect(result.error?.code).toBe("INPUT_CONFLICT");
      expect(result.error?.message).toContain(name);
      expect(result.error?.message).toContain("by hand");
      expect(git(["for-each-ref", "refs/forge/set-aside/" + id])).toBe("");
      expect(existsSync(dir)).toBe(true);
      expect(readFileSync(join(dir, "draft"), "utf8")).toBe("keep me");
      expect(readFileSync(join(dir, name))).toEqual(saved);
      expect((await call("issue.show", { id })).result.status).toBe("open");
    } finally {
      git(["config", "--unset", "filter.laneproof.smudge"]);
    }
  },
  30000,
);

test("set aside still works with unchanged text and eol attributes", async () => {
  const { id, lane } = await closeFixture();
  const dir = String(lane.worktree);
  writeFileSync(join(dir, ".gitattributes"), "* text=auto eol=lf\n");
  writeFileSync(join(dir, "plain.txt"), "one\ntwo\n");
  git(["add", "--", ".gitattributes", "plain.txt"], dir);
  git(["commit", "-m", "Track line ending attributes"], dir);
  writeFileSync(join(dir, "draft"), "saved");
  const result = close(id, asideInput);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  const ref = String(result.result.setAside);
  expect(git(["show", ref + ":draft"])).toBe("saved");
  expect(existsSync(dir)).toBe(false);
}, 30000);

test("external checkout attributes refuse set aside before removal", async () => {
  const { id, lane } = await closeFixture();
  const dir = String(lane.worktree);
  const attributes = join(repo, ".git/info/attributes");
  writeFileSync(join(dir, "draft"), "line\n");
  writeFileSync(attributes, "draft text eol=crlf\n");
  try {
    expect(close(id, asideInput).error?.message).toContain(
      "External Git attributes",
    );
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("line\n");
    expect(git(["for-each-ref", "refs/forge/set-aside/" + id])).toBe("");
    expect((await call("issue.show", { id })).result.status).toBe("open");
  } finally {
    unlinkSync(attributes);
  }
}, 30000);

test("sensitive paths stop set aside before publishing or closing", async () => {
  const { id, lane } = await closeFixture();
  const dir = String(lane.worktree);
  writeFileSync(join(dir, "credentials.pem"), "private");
  const index = git(["rev-parse", "--absolute-git-dir"], dir);
  const before = readFileSync(join(index, "index"));
  expect(close(id, asideInput).error?.message).toContain("sensitive");
  expect(git(["for-each-ref", "refs/forge/set-aside/" + id])).toBe("");
  expect(readFileSync(join(index, "index"))).toEqual(before);
  expect(readFileSync(join(dir, "credentials.pem"), "utf8")).toBe("private");
  expect((await call("issue.show", { id })).result.status).toBe("open");
}, 30000);

test("an edit on publication refuses close and keeps both versions", async () => {
  const { id, lane } = await closeFixture();
  const dir = String(lane.worktree);
  const hook = join(repo, ".git/hooks/reference-transaction");
  writeFileSync(join(dir, "draft"), "first");
  writeFileSync(
    hook,
    `#!/bin/sh\nif test "$1" = committed && grep -q refs/forge/set-aside/; then printf second > "${dir.replaceAll("\\", "/")}/draft"; fi\nexit 0\n`,
    { flag: "wx", mode: 0o755 },
  );
  try {
    expect(close(id, asideInput).error?.message).toContain(
      "changed after saving",
    );
    const ref = git([
      "for-each-ref",
      "--format=%(refname)",
      "refs/forge/set-aside/" + id,
    ]);
    expect(git(["show", ref + ":draft"])).toBe("first");
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("second");
    expect((await call("issue.show", { id })).result.status).toBe("open");
  } finally {
    unlinkSync(hook);
  }
}, 30000);

test("set aside keeps the recovery ref when Windows holds the lane directory open", async () => {
  const { id, lane } = await closeFixture();
  const dir = String(lane.worktree);
  writeFileSync(join(dir, "draft"), "kept");
  const holder = spawn("node", ["-e", "setInterval(()=>{},1000)"], {
    cwd: dir,
    stdio: "ignore",
    windowsHide: true,
  });
  const stopped = new Promise((done) => holder.once("exit", done));
  try {
    const reply = close(id, asideInput);
    expect(reply.exit, JSON.stringify(reply)).toBe(
      process.platform === "win32" ? 2 : 0,
    );
    expect(git(["show", String(reply.result.setAside) + ":draft"])).toBe(
      "kept",
    );
    if (process.platform === "win32")
      expect(reply.result.leftover).toMatchObject({ empty: true });
  } finally {
    holder.kill();
    await stopped;
  }
}, 30000);

test("a rejected private ref keeps the issue and dirty lane open", async () => {
  const { id, lane } = await closeFixture();
  const dir = String(lane.worktree);
  const hook = join(repo, ".git/hooks/reference-transaction");
  writeFileSync(join(dir, "draft"), "not saved");
  const { setAside, ...normal } = asideInput;
  expect(setAside).toBe(true);
  expect(close(id, normal).error?.message).toContain("not clean");
  writeFileSync(
    hook,
    '#!/bin/sh\nif test "$1" = prepared && grep -q refs/forge/set-aside/; then exit 1; fi\nexit 0\n',
    { flag: "wx", mode: 0o755 },
  );
  try {
    expect(close(id, asideInput).ok).toBe(false);
    expect(git(["for-each-ref", "refs/forge/set-aside/" + id])).toBe("");
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("not saved");
    expect((await call("issue.show", { id })).result.status).toBe("open");
  } finally {
    unlinkSync(hook);
  }
}, 30000);
