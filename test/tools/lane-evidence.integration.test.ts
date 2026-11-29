import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { exitCode, failure } from "../../src/surface/result.ts";
import type { InspectRefusal } from "../../tools/lane-step-contract.ts";
import { bindingFor } from "../assembly/cloud-fixture.ts";
import { laneCli, laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";
import { cliFixture, expectedContext } from "./lane-step-fixture.ts";

setDefaultTimeout(30_000);
const manifest = new URL(
  "../../src/blocks/work/forge.block.json",
  import.meta.url,
);
const read = (file: string | URL) => readFileSync(file, "utf8");
const { operations } = JSON.parse(read(manifest)) as { operations: object };
const hasEvidence = Object.hasOwn(operations, "lane.evidence");
const session = "lane-step-builder";
let root: string, f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-evidence-")));
  f = await fixture();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function store(repo: string) {
  const path = join(repo, ".forge/state.sqlite");
  const opened = await createSqliteStore(repo).open({ path, readOnly: true });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    const owner = new StateOwner(opened.handle.value, { now: Date.now });
    const { image: _image, ...snapshot } = owner.export();
    return snapshot;
  } finally {
    await opened.handle.close();
  }
}

function observe() {
  const log = join(root, "effects.log"),
    preload = join(root, "observe.mjs");
  writeFileSync(log, "");
  writeFileSync(
    preload,
    `import cp from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
for (const method of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const launch = cp[method];
  cp[method] = function (file, args, ...options) {
    const exe = String(file).split(/[\\\\/]/).at(-1).toLowerCase().replace(/\\.(exe|cmd)$/, "");
    const flags = Array.isArray(args) ? args : [];
    if (/^(claude|codex|opencode|pi|forge|gh)$/.test(exe) ||
        (exe === "git" && flags.some((arg) => /^(merge|push|commit|remove)$/.test(arg))) ||
        flags.some((arg) => /(?:^|[/\\\\])forge\\.js$/.test(arg)))
      appendFileSync(${JSON.stringify(log)}, "effect\\n");
    return launch.call(this, file, args, ...options);
  };
}
syncBuiltinESMExports();
if (process.env.FORGE_EVIDENCE_OBSERVER_PROBE === "1") cp.spawnSync("git", ["push", "-h"]);`,
  );
  return {
    args: ["--import", pathToFileURL(preload).href],
    reset: () => writeFileSync(log, ""),
    effects: () => read(log).split("\n").filter(Boolean),
  };
}

async function fixture() {
  const cli = cliFixture(root);
  const { issue: id, workspace } = cli.request;
  const config = ".forge/config.yaml";
  mkdirSync(join(workspace, ".forge"));
  copyFileSync(join(cli.repo, config), join(workspace, config));
  laneGit(["add", "-f", config], workspace);
  laneGit(["commit", "-m", "bind linked checkout config"], workspace);
  const context = expectedContext({ ...cli.request, expectedHead: cli.head() });
  const request = { context, step: { kind: "verify-brief" } };
  const consume = () => cli.run(request, [], ["consume"]);
  const reply = await consume();
  expect(reply.exitCode, reply.stderr || reply.stdout).toBe(0);
  expect(JSON.parse(reply.stdout)).toEqual({ status: "verified" });
  const shown = cli.forge(["lane", "show", id]);
  const { generation } = shown.lease as { generation: number };
  expect(generation).toBeGreaterThan(0);
  const { issue: _issue, ...binding } = context;
  const input = {
    ...binding,
    id,
    generation,
    pr: "https://github.com/fixture/repo/pull/7",
    expectRevision: 0,
    transition: "reserve",
    kind: "gate",
  };
  const observer = observe();
  function call(args: string[], cwd = workspace, who = session, probe = "0") {
    const env = {
      FORGE_DEVICE_ID: "lane-step-fixture",
      FORGE_EVIDENCE_OBSERVER_PROBE: probe,
    };
    return laneCli(root, cwd, args, who, env, observer.args);
  }
  expect(call(["lane", "show", id], workspace, session, "1").ok).toBe(true);
  expect(observer.effects()).toContain("effect");
  let calls = 0;
  function evidence(changes: Record<string, unknown> = {}) {
    calls++;
    const candidate = { ...input, ...changes };
    const { head } = candidate;
    const mergeGate = { head, verdict: "MERGE", reviewer: "RED witness" };
    const command = hasEvidence ? "evidence" : "record";
    const body = hasEvidence ? candidate : { id, mergeGate };
    observer.reset();
    const result = call(["lane", command, "--input", JSON.stringify(body)]);
    expect(observer.effects()).toEqual([]);
    return result;
  }
  async function checked(changes: Record<string, unknown> = {}) {
    if (!hasEvidence) return evidence(changes);
    const sample = await consume();
    const result = JSON.parse(sample.stdout) as
      InspectRefusal | { status: "verified" };
    if (result.status === "verified") {
      expect(sample.exitCode).toBe(0);
      return evidence(changes);
    }
    expect(sample.exitCode).toBe(2);
    expect(["workspace", "head", "branch"]).toContain(result.field);
    expect(["CONTEXT_MISMATCH", "WORKTREE_DIRTY"]).toContain(result.code);
    const envelope = failure("INPUT_CONFLICT", result.code);
    return { ...envelope, exit: exitCode(envelope), result: {} };
  }
  const state = () => store(cli.repo);
  const snapshot = async () => ({ ...cli.snapshot(), state: await state() });
  const invoked = () => calls;
  return { cli, call, evidence, checked, snapshot, state, input, id, invoked };
}

const faults = {
  release() {
    const { cli, id, call, input } = f;
    cli.forge(["issue", "release", id]);
    expect(cli.forge(["issue", "show", id]).lease).toBeUndefined();
    if (hasEvidence) {
      const moved = call(["issue", "claim", id], cli.repo, "other-builder");
      expect(moved.ok).toBe(true);
      expect(moved.result.generation).toBe(input.generation + 1);
    }
  },
  head() {
    laneGit(["commit", "--allow-empty", "-m", "move HEAD"], f.input.workspace);
    expect(f.cli.head()).not.toBe(f.input.head);
  },
  branch() {
    const branch = "feat/switched";
    const { workspace } = f.input;
    laneGit(["switch", "-c", branch], workspace);
    expect(laneGit(["branch", "--show-current"], workspace)).toBe(branch);
    expect(f.cli.head()).toBe(f.input.head);
  },
  dirty() {
    const { workspace } = f.input;
    writeFileSync(join(workspace, "after-consume"), "untracked");
    const status = laneGit(["status", "--porcelain"], workspace);
    expect(status).toContain("?? after-consume");
  },
  workspace() {
    const path = join(f.cli.repo, ".git/forge-lanes.json");
    const rows = JSON.parse(read(path)) as { worktree: string }[];
    expect(rows).toHaveLength(1);
    rows[0]!.worktree = f.cli.repo;
    writeFileSync(path, JSON.stringify(rows));
  },
  stop: () => expect(f.cli.forge(["lane", "stop", f.id]).stopped).toBe(f.id),
  "stop-all": () =>
    expect(f.cli.forge(["lane", "stop", "--all", "true"]).stopped).toBe("all"),
};

for (const [fault, inject] of Object.entries(faults)) {
  const row =
    fault === "release" ? "B4" : fault.startsWith("stop") ? "B7" : "B6";
  test(`${row} evidence refuses after successful consume and ${fault}`, async () => {
    inject();
    const before = await f.snapshot();
    const result = row === "B6" ? await f.checked() : f.evidence();
    const after = await f.snapshot();
    expect(
      [result.exit, result.ok, after.state],
      `refusal after ${fault} must leave the owner state unchanged`,
    ).toEqual([4, false, before.state]);
    expect(result.error?.code).toBe(
      fault === "release" ? "LEASE_NOT_HELD" : "INPUT_CONFLICT",
    );
    expect(after).toEqual(before);
    if (row === "B6" && hasEvidence) expect(f.invoked()).toBe(0);
  });
}

type Store = Awaited<ReturnType<typeof store>>;
function unrelated(after: Store, before: Store) {
  const keep = ({ key }: { key: string }) => !key.startsWith("lane-evidence:");
  expect(after.records.filter(keep)).toEqual([...before.records]);
  expect(after.events.filter(keep)).toEqual([...before.events]);
  expect(after.leases).toEqual(before.leases);
  expect(after.requests).toEqual(before.requests);
}

test("B9 only one writer can use the same expected evidence revision", async () => {
  const before = await f.state();
  const first = f.evidence(),
    second = f.evidence();
  const after = await f.state();
  expect(
    [first.exit, second.exit],
    "the second writer must lose the expected revision",
  ).toEqual([0, 4]);
  expect(second.error?.code).toBe("REVISION_CONFLICT");
  const rows = after.records.filter(({ key }) =>
    key.startsWith("lane-evidence:"),
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    revision: 1,
    value: { reservation: 1, phase: "reserved" },
  });
  unrelated(after, before);
});

test("B1/B11/B15 CLI refuses malformed input and arbitrary actions", async () => {
  const before = await f.snapshot();
  const forbidden = ["holder", "command", "argv", "env", "prompt"];
  const invalid = [
    ...forbidden.map((field) => ({ [field]: {} })),
    { head: undefined },
    { id: undefined },
    { head: "short" },
    { digest: "sha256:short" },
    { workspace: "relative" },
    { branch: "HEAD" },
    { pr: "https://example.com/a/b/pull/1" },
    { generation: 0 },
    { expectRevision: Number.MAX_SAFE_INTEGER + 1 },
    { transition: "run" },
    { kind: "harness" },
    { reservation: 1 },
    { result: "PASS" },
    { transition: "settle", reservation: 1 },
    { transition: "settle", reservation: 1, result: "observed" },
    {
      action: {
        lane: "sample-1",
        step: "merge",
        n: 1,
        kind: "forge",
        why: "fixture",
        expect: {},
        budget: {},
        argv: ["pr", "merge", "7"],
      },
    },
  ];
  for (const input of invalid) {
    const reply = f.evidence(input);
    expect([reply.exit, reply.ok, reply.error?.code]).toEqual([
      6,
      false,
      "INPUT_INVALID",
    ]);
  }
  expect(await f.snapshot()).toEqual(before);
});

test("B2/B3/B15 reserve and settle all closed kinds with fresh CLI readback", async () => {
  const { state: before, ...files } = await f.snapshot();
  const cases = [
    ["ci-observe", "observed"],
    ["gate", "PASS"],
    ["reserve-fix", "reserved"],
  ] as const;
  for (const [index, [kind, result]] of cases.entries()) {
    const reservation = index + 1;
    const usage = { reservation, kind, actions: reservation };
    const completion = { transition: "settle", reservation, result };
    for (const [offset, fields] of [{}, completion].entries()) {
      const expectRevision = index * 2 + offset;
      const reply = await f.checked({ ...fields, kind, expectRevision });
      const phase = offset === 0 ? "reserved" : "settled";
      const outcome = offset === 0 ? {} : { result };
      expect(reply.exit).toBe(0);
      const value = { ...usage, phase, ...outcome };
      const expected = { revision: expectRevision + 1, value };
      expect(reply.result).toMatchObject(expected);
      expect(f.cli.forge(["lane", "show", f.id]).evidence).toEqual(
        reply.result,
      );
    }
  }
  const { state: after, ...latestFiles } = await f.snapshot();
  expect(latestFiles).toEqual(files);
  unrelated(after, before);
  expect(after.events).toHaveLength(before.events.length + 6);
});

test("B13 a cloud binding refuses without a local evidence write", async () => {
  const before = await f.state(),
    binding = bindingFor();
  for (const cwd of [f.cli.repo, f.input.workspace]) {
    const manifest = { schema: 1, id: binding.identity };
    writeFileSync(join(cwd, ".forge/project.json"), JSON.stringify(manifest));
    writeFileSync(join(cwd, ".forge/cloud.json"), JSON.stringify(binding));
  }
  const reply = f.evidence();
  expect(reply.exit).toBe(1);
  expect(reply.ok).toBe(false);
  expect(reply.error?.code).toBe("UNAVAILABLE");
  expect(await f.state()).toEqual(before);
});
