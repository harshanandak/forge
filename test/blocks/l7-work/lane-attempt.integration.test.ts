import { acceptanceTable, noTableProblem } from "./lane-brief-fixture.ts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { childStdoutSync } from "./child-stdout-fixture.ts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { copySeededRoot } from "../../seed-copy.ts";
import { laneCommands } from "./lane-repository-fixture.ts";

type Lane = {
  issue: string;
  attempt?: string;
  branch: string;
  worktree: string;
};
type Reply = {
  ok: boolean;
  result: Record<string, unknown>;
  error?: { code: string; message: string };
};
const bin = resolve(import.meta.dirname, "../../../dist/bin/forge.js");
const brief = ".worktrees/briefs/lane.md";
let root: string, repo: string, template: string, id: string;
let commands: Awaited<ReturnType<typeof laneCommands>>;
function git(args: string[], cwd = repo) {
  const r = childStdoutSync("git", args, {
    cwd,
    timeout: 10000,
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}
function call(op: string, input: object = {}, session = "coordinator") {
  return commands.call(op, input, session);
}
function spawnedCall(
  op: string,
  input: object = {},
  session = "coordinator",
): Reply & { exit: number } {
  const r = childStdoutSync(
    "node",
    [bin, ...op.split("."), "--input", JSON.stringify(input)],
    {
      cwd: repo,
      timeout: 20000,
      env: {
        ...process.env,
        FORGE_DEVICE_ROOT: join(root, "device"),
        FORGE_SESSION: session,
        FORGE_DEVICE_ID: "lane-fixture",
      },
    },
  );
  expect(r.error).toBeUndefined();
  return Object.assign(JSON.parse(r.stdout), { exit: r.status }) as Reply & {
    exit: number;
  };
}
function spawnedGood(op: string, input: object = {}, session = "coordinator") {
  const r = spawnedCall(op, input, session);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.result;
}
async function good(op: string, input: object = {}, session = "coordinator") {
  const r = await call(op, input, session);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.result;
}
const local = (op: string, input: object = {}, session = "coordinator") =>
  commands.good(op, input, session);
const branchAt = (cwd: string) => git(["branch", "--show-current"], cwd);
const lanesFor = (id: string) => registry().filter((lane) => lane.issue === id);
const registry = () =>
  JSON.parse(
    readFileSync(join(repo, ".git/forge-lanes.json"), "utf8"),
  ) as Lane[];
async function cap(max: number) {
  await local("config.apply", {
    expectRevision: (await local("config.show")).revision,
    patch: [{ op: "set", path: "/blocks/work/config/lanes", value: { max } }],
  });
}
const args = (id: string, n: number, extra = {}) => ({
  id,
  attempt: `attempt-${n}`,
  branch: `feat/${id}-${n}`,
  brief,
  ...extra,
});
const path = (id: string, n: number) =>
  join(repo, ".worktrees", `${id}-attempt-${n}`);
function snapshot() {
  return {
    registry: existsSync(join(repo, ".git/forge-lanes.json")) ? registry() : [],
    branches: git([
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/heads",
    ]),
    trees: git(["worktree", "list", "--porcelain"]),
  };
}
async function refused(code: string, input: object, session = "B") {
  const before = snapshot();
  expect((await call("lane.attempt", input, session)).error?.code).toBe(code);
  expect(snapshot()).toEqual(before);
}
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-attempt-lanes-")));
  template = root;
  repo = join(root, "project");
  const origin = join(root, "origin.git");
  git(["init", "--bare", "--initial-branch=main", origin], root);
  git(["clone", origin, repo], root);
  git(["config", "user.name", "Lane test"]);
  git(["config", "user.email", "lane@example.test"]);
  writeFileSync(join(repo, "tracked"), "base\n");
  git(["add", "tracked"]);
  git(["commit", "-m", "base"]);
  git(["push", "origin", "main"]);
  git(["remote", "set-head", "origin", "main"]);
  git(["remote", "set-url", "origin", "../origin.git"]);
  mkdirSync(join(repo, ".forge"));
  writeFileSync(
    join(repo, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks:\n  work:\n    source: { builtin: forge/work }\n    bind: { state: core }\n    config: { idPrefix: sample, lanes: { max: 50 } }\n",
  );
  mkdirSync(join(repo, ".worktrees/briefs"), { recursive: true });
  writeFileSync(
    join(repo, brief),
    "Goal|Acceptance test|Files|Forbidden actions|Stop point|Prior art"
      .split("|")
      .map(
        (name) =>
          `## ${name}\nConcrete content.\n${name === "Acceptance test" ? acceptanceTable : ""}\n`,
      )
      .join("\n"),
  );
  writeFileSync(
    join(repo, ".worktrees/briefs/other.md"),
    readFileSync(join(repo, brief)),
  );
}, 30000);
afterAll(() => rmSync(template, { recursive: true, force: true }), 30000);
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-attempt-lanes-")));
  copySeededRoot(template, root);
  repo = join(root, "project");
  commands = await laneCommands(root, repo);
  id = String((await commands.good("issue.create", { title: "Attempts" })).id);
  await commands.good("issue.claim", { id });
  await commands.good("attempt.slots", { id, count: 2 });
  for (const session of ["B", "C"])
    await commands.good("attempt.reserve", { id }, session);
}, 30000);
afterEach(() => {
  const clean = () => rmSync(root, { recursive: true, force: true });
  return Promise.resolve(commands?.dispose()).finally(clean);
}, 30000);

test("a prefix alias cannot adopt an attempt checkout as a legacy lane", async () => {
  await good("lane.attempt", args(id, 1), "B");
  const config = join(repo, ".forge/config.yaml"),
    previous = readFileSync(config, "utf8");
  try {
    writeFileSync(
      config,
      previous.replace("idPrefix: sample", `idPrefix: ${id}-attempt`),
    );
    const before = snapshot();
    expect(
      (
        await call("lane.start", {
          id: `${id}-attempt-1`,
          branch: args(id, 1).branch,
          brief,
        })
      ).error?.code,
    ).toBe("INPUT_CONFLICT");
    expect(snapshot()).toEqual(before);
  } finally {
    writeFileSync(config, previous);
  }
}, 30000);

test("attempt holders create separate lanes and retry once", () => {
  const before = existsSync(join(repo, ".git/forge-lanes.json"))
    ? registry().length
    : 0;
  for (const [index, session] of ["B", "C"].entries()) {
    const n = index + 1;
    const lane = spawnedGood("lane.attempt", args(id, n), session);
    expect(lane).toMatchObject({
      issue: id,
      attempt: `attempt-${n}`,
      branch: args(id, n).branch,
    });
    expect(realpathSync(String(lane.worktree))).toBe(realpathSync(path(id, n)));
    expect(branchAt(path(id, n))).toBe(args(id, n).branch);
    expect(spawnedGood("lane.attempt", args(id, n), session)).toEqual(lane);
  }
  expect(registry()).toHaveLength(before + 2);
  expect(lanesFor(id).map((lane) => lane.attempt)).toEqual([
    "attempt-1",
    "attempt-2",
  ]);
}, 30000);

test("attempt lanes count against the shared cap and refuse conflicting reruns", async () => {
  await local("lane.attempt", args(id, 1), "B");
  await local("lane.attempt", args(id, 2), "C");
  await cap(registry().length);
  const next = String((await local("issue.create", { title: "Capped" })).id);
  expect(
    (await call("lane.start", { id: next, branch: "feat/capped", brief })).error
      ?.code,
  ).toBe("LIMIT_REACHED");
  expect(git(["branch", "--list", "feat/capped"])).toBe("");
  await refused("INPUT_CONFLICT", args(id, 1, { branch: "feat/different" }));
  await refused(
    "INPUT_CONFLICT",
    args(id, 1, { brief: ".worktrees/briefs/other.md" }),
  );
}, 30000);

test("attempt authority refusals create no branch, worktree or registry row", async () => {
  const { good: setup } = commands;
  await refused("LEASE_NOT_HELD", args(id, 2));
  await refused("NOT_FOUND", args(id, 99));
  await setup("attempt.release", { id, attempt: "attempt-1" }, "B");
  await refused("LEASE_NOT_HELD", args(id, 1));
  const reserved = await setup("attempt.reserve", { id, ttlSeconds: 1 }, "B");
  await Bun.sleep(1100);
  await refused("LEASE_EXPIRED", { ...args(id, 3), attempt: reserved.id });
  for (const n of [1, 2, 3, 99]) expect(existsSync(path(id, n))).toBe(false);
  await setup(
    "attempt.evidence",
    { id, attempt: "attempt-2", sha: git(["rev-parse", "HEAD"]) },
    "C",
  );
  await setup("attempt.select", {
    id,
    attempt: "attempt-2",
    reason: "Fixture selection",
  });
  await setup("issue.close", { id, withoutReceipt: "Fixture closed" });
  await refused("INPUT_CONFLICT", args(id, 2), "C");
}, 30000);

test("selection preserves competing branches, worktrees and lane rows", async () => {
  await local("lane.attempt", args(id, 2), "C");
  for (const [index, session] of ["B", "C"].entries()) {
    await local(
      "attempt.evidence",
      { id, attempt: `attempt-${index + 1}`, sha: git(["rev-parse", "HEAD"]) },
      session,
    );
  }
  const before = snapshot();
  await good("attempt.select", {
    id,
    attempt: "attempt-1",
    reason: "Keep all work",
  });
  expect(snapshot()).toEqual(before);
  expect(existsSync(path(id, 2))).toBe(true);
}, 30000);

test("a failed registry write preserves work and retries adopt only their own checkout", async () => {
  const other = await local("lane.attempt", args(id, 2), "C");
  const before = registry();
  const lock = join(repo, ".git/forge-lanes.json.lock");
  writeFileSync(lock, "held", { flag: "wx" });
  try {
    const failed = await call("lane.attempt", args(id, 1), "B");
    expect(failed.error?.code).toBe("INPUT_CONFLICT");
    expect(failed.error?.message).toContain("same arguments");
    expect(existsSync(path(id, 1))).toBe(true);
    expect(registry()).toEqual(before);
    writeFileSync(join(path(id, 1), "kept"), "user work");
  } finally {
    rmSync(lock);
  }
  const adopted = await good("lane.attempt", args(id, 1), "B");
  expect(readFileSync(join(path(id, 1), "kept"), "utf8")).toBe("user work");
  expect(await good("lane.attempt", args(id, 1), "B")).toEqual(adopted);
  const { lease: _lease, ...record } = adopted;
  expect([...before, record]).toEqual(registry());
  expect(branchAt(String(other.worktree))).toBe(other.branch as string);
}, 30000);

test("adoption refuses a checkout owned by a different branch", async () => {
  git(["worktree", "add", "-b", "feat/foreign", path(id, 1), "HEAD"]);
  await refused("INPUT_CONFLICT", args(id, 1));
  expect(branchAt(path(id, 1))).toBe("feat/foreign");
}, 30000);

test("legacy show, start, close and release preserve both attempt lanes and status rows", async () => {
  await commands.good("lane.attempt", args(id, 1), "B");
  const missing = await commands.call("lane.show", { id });
  expect(missing.error?.code).toBe("NOT_FOUND");
  const input = { id, branch: `feat/${id}-legacy`, brief };
  const legacy = await good("lane.start", input);
  expect(realpathSync(String(legacy.worktree))).toBe(
    realpathSync(join(repo, ".worktrees", id)),
  );
  expect(await commands.good("lane.show", { id })).toMatchObject(legacy);
  expect(await commands.good("lane.start", input)).toEqual(legacy);
  type StatusRow = { id: string; attempt?: string };
  const status = async () =>
    (await commands.good("lane.status")).lanes as StatusRow[];
  const previous = (await status()).find(
    (row) => row.id === id && row.attempt === undefined,
  );
  await commands.good("lane.attempt", args(id, 2), "C");
  const rows = (await status()).filter((row) => row.id === id);
  expect(
    rows
      .filter((row) => row.attempt)
      .map((row) => row.attempt)
      .sort(),
  ).toEqual(["attempt-1", "attempt-2"]);
  const legacyRow = rows.find((row) => row.attempt === undefined);
  expect(legacyRow).toBeDefined();
  expect(legacyRow).toEqual(previous);
  const attempts = lanesFor(id).filter((lane) => lane.attempt);
  expect((await call("lane.release", { id })).error?.code).toBe(
    "INPUT_CONFLICT",
  );
  await good("lane.close", { id, noPr: true, dropped: "Fixture finished" });
  expect(lanesFor(id)).toEqual(attempts);
  for (const lane of attempts)
    expect(branchAt(lane.worktree)).toBe(lane.branch);
  expect(existsSync(String(legacy.worktree))).toBe(false);
}, 30000);

test("legacy release preserves both attempt lanes after a hand close", async () => {
  // A hand-closed legacy lane can be released without touching attempt lanes.
  const next = id;
  for (const [n, session] of ["B", "C"].entries())
    await local("lane.attempt", args(next, n + 1), session);
  const release = await local("lane.start", {
    id: next,
    branch: `feat/${next}-legacy`,
    brief,
  });
  await local(
    "attempt.evidence",
    { id: next, attempt: "attempt-1", sha: git(["rev-parse", "HEAD"]) },
    "B",
  );
  await local("attempt.select", {
    id: next,
    attempt: "attempt-1",
    reason: "Fixture hand selection",
  });
  await local("issue.close", {
    id: next,
    withoutReceipt: "Fixture hand closed",
  });
  await local("issue.release", { id: next });
  const kept = lanesFor(next).filter((lane) => lane.attempt);
  await good("lane.release", { id: next });
  expect(lanesFor(next)).toEqual(kept);
  expect(existsSync(String(release.worktree))).toBe(false);
  for (const lane of kept) expect(branchAt(lane.worktree)).toBe(lane.branch);
}, 30000);

test("attempt lane rejects a no-table brief without creating anything", async () => {
  const file = ".worktrees/briefs/no-table.md";
  writeFileSync(
    join(repo, file),
    readFileSync(join(repo, brief), "utf8").replaceAll(
      acceptanceTable,
      "Concrete prose only.",
    ),
  );
  const before = snapshot();
  const run = await call("lane.attempt", args(id, 1, { brief: file }), "B");
  expect(run).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID", message: noTableProblem },
  });
  expect(run.exit).toBe(6);
  expect(snapshot()).toEqual(before);
  expect(existsSync(path(id, 1))).toBe(false);
}, 30000);
