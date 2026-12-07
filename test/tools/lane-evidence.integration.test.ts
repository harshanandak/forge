import * as BunTest from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalState } from "../../src/assembly/state.ts";
import schema from "../../src/blocks/work/schemas/lane-evidence.input.json" with { type: "json" };
import actionSchema from "../../src/blocks/work/schemas/lane-next.output.json" with { type: "json" };
import { validateWithSchema } from "../../src/contract/schema.ts";
import type { InspectRefusal } from "../../tools/lane-step-contract.ts";
import { bindingFor } from "../assembly/cloud-fixture.ts";
import { laneCli, laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";
import * as fixture from "../blocks/work/lane-evidence-fixture.ts";
import { laneEvidenceRefusalGroups } from "./lane-evidence-cases.ts";
import {
  copyLaneFixtureTree,
  emptyLaneFixtureDirectory,
} from "./lane-fixture-copy.ts";
import {
  cliFixture,
  cliFixtureSeed,
  expectedContext,
  prepareLaneStepRepository,
  restoredCliFixture,
} from "./lane-step-fixture.ts";

const { afterEach, beforeEach, afterAll, expect, setDefaultTimeout, test } =
  BunTest;
setDefaultTimeout(30_000);
const read = (file: string) => readFileSync(file, "utf8");
const session = "lane-step-builder";
const dotPrs = [".", ".."].map((repo) => ({
  pr: fixture.evidenceInput.pr.replace("project", repo),
}));
type Sample = InspectRefusal | { status: "verified" };
const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-evidence-")));
let f: Awaited<ReturnType<typeof setup>>;
let template: string | undefined;
let laneTemplate:
  { files: string; seed: ReturnType<typeof cliFixtureSeed> } | undefined;
let laneTemplateRoot: string | undefined;
let laneTemplateVerified = false;
let laneGeneration: number | undefined;
function prepared(target: string) {
  template ??= realpathSync(
    mkdtempSync(join(tmpdir(), "forge-evidence-base-")),
  );
  if (!existsSync(join(template, "project")))
    prepareLaneStepRepository(template, ".worktrees/briefs/lane.md");
  for (const name of ["project", "origin.git", "bin"])
    cpSync(join(template, name), join(target, name), { recursive: true });
  const repo = join(target, "project");
  const origin = join(target, "origin.git");
  laneGit(["remote", "set-url", "origin", origin], repo);
  return { repo, origin };
}
beforeEach(async () => {
  f = await setup(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
afterAll(() => {
  if (template !== undefined)
    rmSync(template, { recursive: true, force: true });
  if (laneTemplateRoot !== undefined)
    rmSync(laneTemplateRoot, { recursive: true, force: true });
});

async function store(repo: string) {
  const db = await fixture.openEvidenceStore(repo, ".forge/state.sqlite", true);
  try {
    return db.snapshot();
  } finally {
    await db.close();
  }
}

function observe(target: string) {
  const log = join(target, "effects.log"),
    preload = new URL("./lane-evidence-observer.mjs", import.meta.url);
  writeFileSync(log, "");
  return {
    log,
    args: ["--import", preload.href],
    reset: () => writeFileSync(log, ""),
    effects: () => read(log).split("\n").filter(Boolean),
  };
}

async function setup(target: string) {
  let cli: ReturnType<typeof cliFixture>;
  if (laneTemplate) {
    copyLaneFixtureTree(laneTemplate.files, target);
    cli = restoredCliFixture(target, laneTemplate.seed);
  } else {
    emptyLaneFixtureDirectory(target);
    cli = cliFixture(target, undefined, prepared);
    laneTemplateRoot ??= mkdtempSync(
      join(tmpdir(), "forge-evidence-lane-template-"),
    );
    const files = join(laneTemplateRoot, "files");
    cpSync(target, files, { recursive: true });
    laneTemplate = { files, seed: cliFixtureSeed(target, cli) };
  }
  const { issue: id } = cli.request;
  const context = expectedContext({ ...cli.request, expectedHead: cli.head() });
  const request = { context, step: { kind: "verify-brief" } };
  async function sample() {
    const { stdout, stderr, exitCode } = await cli.run(
      request,
      [],
      ["consume"],
    );
    const result = JSON.parse(stdout) as Sample;
    expect(exitCode, stderr).toBe(result.status === "verified" ? 0 : 2);
    return result;
  }
  let generation = laneGeneration ?? cli.generation;
  if (!laneTemplateVerified) {
    expect(await sample()).toEqual({ status: "verified" });
    const shown = cli.forge(["lane", "show", id]);
    generation = (shown.lease as { generation: number }).generation;
    expect(generation).toBeGreaterThan(0);
    laneTemplateVerified = true;
    laneGeneration = generation;
  }
  const { issue: _issue, ...binding } = context;
  const input = { ...fixture.evidenceInput, ...binding, id, generation };
  const observer = observe(target);
  const env = {
    FORGE_DEVICE_ID: "lane-step-fixture",
    FORGE_EVIDENCE_OBSERVER_LOG: observer.log,
  };
  function call(args: string[], who = session, input?: string) {
    return laneCli(target, cli.repo, args, who, env, observer.args, input);
  }
  const probe = spawnSync("node", [...observer.args, "-e", ""], {
    cwd: cli.repo,
    env: { ...process.env, ...env, FORGE_EVIDENCE_OBSERVER_PROBE: "1" },
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  expect(probe.status, probe.stderr).toBe(0);
  expect(observer.effects()).toEqual(["node", "node"]);
  let calls = 0;
  function evidence(changes: Record<string, unknown> = {}, hook = false) {
    calls++;
    observer.reset();
    const json = JSON.stringify({ ...input, ...changes });
    const result = hook
      ? call(["--hook", "lane.evidence"], session, json)
      : call(["lane", "evidence", "--input", json]);
    expect(observer.effects()).toEqual([]);
    return result;
  }
  const state = () => store(cli.repo);
  const snapshot = async () => ({ ...cli.snapshot(), state: await state() });
  const invoked = () => calls;
  return { cli, call, evidence, sample, snapshot, state, input, id, invoked };
}

const faults = {
  release() {
    const { cli, id, call, input } = f;
    cli.forge(["issue", "release", id]);
    expect(cli.forge(["issue", "show", id]).lease).toBeUndefined();
    const moved = call(["issue", "claim", id], "other-builder");
    expect(moved.ok).toBe(true);
    expect(moved.result.generation).toBe(input.generation + 1);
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
    expect(
      f.cli.forge(["lane", "stop", "--input", '{"all":true}']).stopped,
    ).toBe("all"),
};

function refuses(
  reply: ReturnType<typeof laneCli>,
  exit: number,
  code: string,
) {
  const expected = [exit, false, code];
  expect([reply.exit, reply.ok, reply.error?.code]).toEqual(expected);
}
const cases = Object.entries(faults);
test.each(cases)("B4/B6/B7 refuses %s", async (fault, inject) => {
  inject();
  const before = await f.snapshot();
  if (fault !== "release" && !fault.startsWith("stop")) {
    const field = fault === "dirty" ? "workspace" : fault;
    const code = fault === "dirty" ? "WORKTREE_DIRTY" : "CONTEXT_MISMATCH";
    expect(await f.sample()).toEqual({ status: "refused", field, code });
    expect(f.invoked()).toBe(0);
    if (fault === "workspace")
      expect(f.evidence().error?.code).toBe("INPUT_CONFLICT");
  } else {
    const reply = f.evidence();
    const code = fault === "release" ? "LEASE_NOT_HELD" : "INPUT_CONFLICT";
    refuses(reply, 4, code);
  }
  expect(await f.snapshot()).toEqual(before);
});

test("B6 native evidence rejects a mismatched registered branch", async () => {
  const before = await f.snapshot();
  refuses(f.evidence({ branch: "feat/other" }), 4, "INPUT_CONFLICT");
  expect(await f.snapshot()).toEqual(before);
});

test("B9 only one writer can use the same expected evidence revision", async () => {
  const before = await f.state();
  const [first, second] = [f.evidence(), f.evidence()];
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
  fixture.expectUnrelated(after, before);
});

const refusalGroupNames = [
  "forbidden-fields",
  "required-shape-url",
  "revision-transition-action",
  "hook-size-settlement",
] as const;

test.each(refusalGroupNames)("B1/B11/B15 CLI refuses %s", async (groupName) => {
  const groups = laneEvidenceRefusalGroups(
    { id: f.id, pr: f.input.pr },
    process.execPath,
  );
  const group = groups.find((candidate) => candidate.name === groupName);
  expect(group).toBeDefined();
  if (group === undefined)
    throw new Error(`missing refusal group ${groupName}`);
  if (groupName === "hook-size-settlement") {
    const [oversizedCase, missingCase] = group.cases;
    expect(oversizedCase?.name).toBe("oversized-hook-pr");
    expect(missingCase?.name).toBe("settlement-missing-reservation");
    if (oversizedCase === undefined || missingCase === undefined)
      throw new Error("missing hook-size-settlement case");
    const before = await f.snapshot();
    refuses(
      f.evidence(oversizedCase.patch, oversizedCase.transport === "hook"),
      6,
      "INPUT_INVALID",
    );
    expect(await f.snapshot()).toEqual(before);
    expect(f.evidence().exit).toBe(0);
    const pending = await f.snapshot();
    refuses(f.evidence(missingCase.patch), 6, "INPUT_INVALID");
    expect(await f.snapshot()).toEqual(pending);
    return;
  }
  if (groupName === "required-shape-url") {
    const { id: _id, ...missingId } = f.input;
    expect(validateWithSchema(schema, missingId)[0]?.pointer).toBe("/id");
  }
  if (groupName === "revision-transition-action") {
    const actionCase = group.cases.find((item) =>
      Object.hasOwn(item.patch, "action"),
    );
    expect(actionCase).toBeDefined();
    if (actionCase === undefined)
      throw new Error("missing arbitrary-action case");
    expect(
      validateWithSchema(actionSchema, actionCase.patch["action"]),
    ).toEqual([]);
  }
  const before = await f.snapshot();
  for (const item of group.cases) {
    const reply = f.evidence(item.patch, item.transport === "hook");
    const code = Object.hasOwn(item.patch, "id")
      ? "CONTEXT_MISSING"
      : "INPUT_INVALID";
    refuses(reply, 6, code);
    if (Object.hasOwn(item.patch, "action"))
      expect(reply.error?.message).toContain('Unknown field "action"');
  }
  expect(await f.snapshot()).toEqual(before);
});

async function ownerRefusesInvalidEvidence() {
  const local = new LocalState(join(f.cli.repo, ".forge/state.sqlite"));
  try {
    const owner = (await local.open(true))!;
    const ns = "forge/work",
      fence = owner.lease(ns, fixture.subject)!;
    const { holder, generation } = fence;
    const value = { ...fixture.evidenceRecord, holder, generation };
    const opts = { expectRevision: 0, fence };
    const put = (fields: object) =>
      owner.put(ns, fixture.key, { ...value, ...fields }, holder.actor, opts);
    for (const fields of [{ result: "PASS" }, { id: "work-2" }, ...dotPrs])
      expect(fixture.errorCode(() => put(fields))).toBe("INPUT_INVALID");
  } finally {
    await local.close();
  }
}

test("B2/B3/B14/B15 production owner admission and fresh readback", async () => {
  const { state: before, ...files } = await f.snapshot();
  await ownerRefusesInvalidEvidence();
  expect(await f.state()).toEqual(before);
  const original = fixture.evidenceInput.pr;
  const repo = "dotted." + "a".repeat(512 - original.length);
  const pr = original.replace("project", repo);
  expect(pr).toHaveLength(512);
  const cases = [
    ["ci-observe", "observed"],
    ["gate", "PASS"],
    ["reserve-fix", "reserved"],
  ] as const;
  for (const [index, [kind, result]] of cases.entries()) {
    const reservation = index + 1;
    const usage = {
      reservation,
      kind,
      actions: reservation,
      reviewRounds: Number(index >= 1),
      ciFixRounds: Number(index === 2),
    };
    const completion = { transition: "settle", reservation, result };
    for (const [offset, fields] of [{}, completion].entries()) {
      const expectRevision = index * 2 + offset;
      expect(await f.sample()).toEqual({ status: "verified" });
      const reply = f.evidence({ ...fields, kind, expectRevision, pr });
      const phase = offset === 0 ? "reserved" : "settled";
      const outcome = offset === 0 ? {} : { result };
      expect(reply.exit).toBe(0);
      const value = { ...usage, phase, pr, ...outcome };
      const expected = { revision: expectRevision + 1, value };
      expect(reply.result).toMatchObject(expected);
      expect(f.cli.forge(["lane", "show", f.id]).evidence).toEqual(
        reply.result,
      );
    }
  }
  const { state: after, ...latestFiles } = await f.snapshot();
  expect(latestFiles).toEqual(files);
  fixture.expectUnrelated(after, before);
  expect(after.events).toHaveLength(before.events.length + 6);
});

test("B13 a cloud binding refuses without a local evidence write", async () => {
  const before = await f.state(),
    binding = bindingFor();
  const manifest = { schema: 1, id: binding.identity };
  const dotForge = join(f.cli.repo, ".forge");
  writeFileSync(join(dotForge, "project.json"), JSON.stringify(manifest));
  writeFileSync(join(dotForge, "cloud.json"), JSON.stringify(binding));
  const reply = f.evidence();
  refuses(reply, 6, "INPUT_INVALID");
  expect(reply.error?.message).toContain("not served by the cloud authority");
  expect(await f.state()).toEqual(before);
});
