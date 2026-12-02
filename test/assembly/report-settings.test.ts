import { expect, setDefaultTimeout, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ownerApproval,
  ApprovalRequired,
} from "../../src/assembly/approval.ts";
import {
  prepareReportSettings,
  readReportSettings,
  type ReportConfiguration,
} from "../../src/assembly/report-settings.ts";
import { LocalState } from "../../src/assembly/state.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { OwnerApproval } from "../../src/core/trust/index.ts";
import {
  readDeviceReport,
  reportFixture,
  withDeviceReportState,
} from "../blocks/report/fixtures.ts";
import { fingerprint, keyFor, namespace } from "../blocks/report/probes.ts";
import { approvalReply } from "../fixtures/owner-approval.mjs";

setDefaultTimeout(30_000);

type Fixture = ReturnType<typeof reportFixture>;
type Prepared = Awaited<ReturnType<typeof prepareReportSettings>>;
type Evidence = ReturnType<typeof approvalReply>;
const settingsNamespace = "~builtin/forge-report-settings-v1";
const operation = "report.configure";
const actor = { kind: "human", id: "report-settings-fixture" } as const;
const storeId = "a2b3c4d5e6f78901";
const projectId = "7d7775a5-3784-4869-9eaf-369406fa2a45";
const replacementId = "cc424fc6-1a83-463b-aa8d-4cde59031fa7";
const issue = "fixture-1";
const otherFingerprint = keyFor("A different device report");
const debug = { level: "debug" } as const;
const local = { level: "local" } as const;
const prepared = (f: Fixture, input: ReportConfiguration, op = operation) =>
  prepareReportSettings(f.device, op, input, f.home);
const saved = (f: Fixture) =>
  readDeviceReport(f.device, settingsNamespace, "settings");

async function outcome<T>(run: () => Promise<T>) {
  try {
    return { result: await run() };
  } catch (error) {
    if (error instanceof ForgeFailure) return { code: error.error.code };
    throw error;
  }
}

async function relay<T>(
  f: Fixture,
  next: Prepared,
  op: string,
  run: (reply: (evidence?: Evidence) => OwnerApproval) => T,
): Promise<T> {
  const trust = new LocalState(join(f.device, "trust.sqlite"));
  try {
    const owner = (await trust.open(true))!;
    const args = {
      state: owner.client("forge/core-approvals", actor),
      op,
      deviceRoot: f.device,
      projectRoot: f.root,
      ask: next.ask,
      relay: { harness: "fixture", id: "packed-owner-chat", pid: process.pid },
    };
    return run((approval) =>
      ownerApproval({
        ...args,
        input: {
          ...next.binding,
          ...(approval === undefined ? {} : { approval }),
        },
      }),
    );
  } finally {
    await trust.close();
  }
}

function evidenceFor(reply: (evidence?: Evidence) => OwnerApproval): Evidence {
  try {
    reply();
  } catch (error) {
    if (!(error instanceof ApprovalRequired)) throw error;
    return approvalReply({
      ok: false,
      error: error.error,
      result: { request: error.request },
    });
  }
  throw new Error("Expected an owner approval request");
}

function approve(
  f: Fixture,
  next: Prepared,
  evidence?: Evidence,
  op = operation,
) {
  return relay(f, next, op, (reply) => reply(evidence ?? evidenceFor(reply)));
}

function ask(f: Fixture, next: Prepared) {
  return relay(f, next, operation, evidenceFor);
}

async function apply(f: Fixture, input: ReportConfiguration) {
  const next = await prepared(f, input);
  return next.apply(await approve(f, next));
}

async function register(f: Fixture, secondPrefix = "fixture") {
  f.configure({});
  const root = realpathSync.native(f.root);
  const manifest = join(root, ".forge", "project.json");
  writeFileSync(manifest, JSON.stringify({ schema: 1, id: projectId }));
  const state = new LocalState(join(root, ".forge", "state.sqlite"));
  try {
    const owner = (await state.open(true))!;
    owner.put(
      "forge/core-project",
      "identity",
      { id: storeId, projectId },
      actor,
      {
        expectRevision: 0,
      },
    );
    for (const sequence of [1, 2]) {
      const id = `work-${sequence}`;
      owner.put(
        "forge/work",
        `issue:${id}`,
        { id, prefix: sequence === 1 ? "fixture" : secondPrefix },
        actor,
        { expectRevision: 0 },
      );
    }
  } finally {
    await state.close();
  }
  await withDeviceReportState(f.device, async (device) => {
    const owner = (await device.open(true))!;
    owner.put(
      "forge/core-projects",
      `project/${storeId}`,
      { name: "tracker", root },
      actor,
      { expectRevision: 0 },
    );
    for (const key of [fingerprint, otherFingerprint])
      owner.put(namespace, key, { fingerprint: key }, actor, {
        expectRevision: 0,
      });
  });
  return { root, manifest };
}

test("private report settings record the owner's device choice and return a root-free receipt", async () => {
  using f = reportFixture();
  using another = reportFixture();
  const { root } = await register(f);
  const input = { ...debug, tracker: storeId };
  expect((await saved(f)).rows).toEqual([]);
  expect(
    await outcome(() => apply(f, input)),
    "approved private setting persists",
  ).toEqual({
    result: { level: "debug", revision: 1 },
  });
  const record = await saved(f);
  expect(record.row).toMatchObject({
    revision: 1,
    value: { ...debug, tracker: { root, storeId, projectId }, links: {} },
  });
  expect((await prepared(f, input)).ask).not.toContain(root);
  expect(await apply(f, local)).toEqual({ level: "local", revision: 2 });
  expect((await saved(f)).row?.value).toMatchObject({ level: "local" });
  expect((await saved(another)).rows).toEqual([]);
  expect(readReportSettings(undefined)).toEqual({ ...local, links: {} });
  expect(readReportSettings({ ...debug, tracker: { storeId: 5 } })).toEqual({
    ...local,
    links: {},
  });
});

test("exact owner evidence is consumed only for its device, verb and revision", async () => {
  using f = reportFixture();
  using foreign = reportFixture();
  const planned = await outcome(() => prepared(f, debug));
  expect(
    planned.result?.ask ?? planned.code,
    "device setting prepares an owner approval",
  ).toContain("debug");
  const first = planned.result!;
  const anotherDevice = await prepared(foreign, debug);
  const renamed = await prepared(f, debug, "feedback.configure");
  const pending = await ask(f, first);
  const replay = await ask(f, first);
  expect(await outcome(() => approve(foreign, anotherDevice, pending))).toEqual(
    { code: "APPROVAL_REQUIRED" },
  );
  const otherProof = await approve(foreign, anotherDevice);
  expect(await outcome(() => first.apply(otherProof))).toEqual({
    code: "APPROVAL_REQUIRED",
  });
  const wrongVerb = await approve(f, renamed, undefined, "feedback.configure");
  expect(await outcome(() => first.apply(wrongVerb))).toEqual({
    code: "APPROVAL_REQUIRED",
  });
  const proof = await approve(f, first, pending);
  const competing = await approve(f, first);
  expect(await first.apply(proof)).toEqual({ level: "debug", revision: 1 });
  expect(await outcome(() => first.apply(proof))).toEqual({
    code: "APPROVAL_REQUIRED",
  });
  expect(await outcome(() => first.apply(competing))).toEqual({
    code: "REVISION_CONFLICT",
  });
  const latest = await prepared(f, debug);
  expect(await outcome(() => approve(f, latest, replay))).toEqual({
    code: "APPROVAL_REQUIRED",
  });
  expect((await saved(f)).events).toHaveLength(1);
  expect((await saved(foreign)).rows).toEqual([]);
});

test("a link binds the selected report and existing local issue", async () => {
  using f = reportFixture();
  await register(f);
  const input = { ...debug, tracker: storeId, fingerprint, issue };
  expect(
    await outcome(() => apply(f, input)),
    "approved link persists",
  ).toEqual({
    result: { level: "debug", revision: 1 },
  });
  const next = await prepared(f, input);
  const evidence = await ask(f, next);
  for (const changes of [
    { fingerprint: otherFingerprint },
    { issue: "fixture-2" },
  ]) {
    const substitute = await prepared(f, { ...input, ...changes });
    expect(await outcome(() => approve(f, substitute, evidence))).toEqual({
      code: "APPROVAL_REQUIRED",
    });
  }
  expect(
    await outcome(() =>
      prepared(f, { ...input, fingerprint: keyFor("Absent") }),
    ),
  ).toEqual({ code: "NOT_FOUND" });
  expect(
    await outcome(() => prepared(f, { ...input, issue: "fixture-3" })),
  ).toEqual({ code: "NOT_FOUND" });
  expect(await outcome(() => prepared(f, { ...debug, fingerprint }))).toEqual({
    code: "INPUT_INVALID",
  });
  expect((await saved(f)).row?.value).toEqual({
    ...debug,
    tracker: { root: realpathSync.native(f.root), storeId, projectId },
    links: { [fingerprint]: issue },
  });
});

test("changing the report tracker discloses that it clears existing report links", async () => {
  using f = reportFixture();
  await register(f);
  const previousStoreId = "f1e2d3c4b5a69780";
  await withDeviceReportState(f.device, async (device) => {
    const owner = (await device.open(true))!;
    owner.put(
      settingsNamespace,
      "settings",
      {
        ...debug,
        tracker: {
          root: join(f.root, "previous-tracker"),
          storeId: previousStoreId,
          projectId: replacementId,
        },
        links: { [fingerprint]: issue },
      },
      actor,
      { expectRevision: 0 },
    );
  });
  const next = await prepared(f, { ...debug, tracker: storeId });
  expect(next.ask).toContain("clears existing report links");
  await next.apply(await approve(f, next));
  expect((await saved(f)).row?.value).toMatchObject({ links: {} });
}, 30_000);

test("linking an old issue accepts the current and historical tracker prefixes", async () => {
  using f = reportFixture();
  await register(f, "previous");
  f.configure({
    work: {
      source: { builtin: "forge/work" },
      config: { idPrefix: "current" },
    },
  });
  const input = { ...debug, tracker: storeId, fingerprint };
  expect(
    await outcome(() => prepared(f, { ...input, issue: "foreign-1" })),
    "an unrelated tracker prefix stays refused",
  ).toEqual({ code: "NOT_FOUND" });
  expect(
    await outcome(() => apply(f, { ...input, issue: "current-1" })),
    "linking an old issue through the current display prefix succeeds",
  ).toEqual({ result: { level: "debug", revision: 1 } });
  expect(
    await outcome(() => apply(f, { ...input, issue: "previous-1" })),
    "a prefix minted for another issue in this tracker still resolves",
  ).toEqual({ result: { level: "debug", revision: 2 } });
});

test("a replaced identity or cloud binding refuses a pinned local tracker", async () => {
  using f = reportFixture();
  const { root, manifest } = await register(f);
  const input = { ...debug, tracker: storeId };
  expect(
    await outcome(() => apply(f, input)),
    "local tracker pins before replacement",
  ).toEqual({
    result: { level: "debug", revision: 1 },
  });
  const next = await prepared(f, input);
  const approval = await approve(f, next);
  writeFileSync(manifest, JSON.stringify({ schema: 1, id: replacementId }));
  expect(await outcome(() => prepared(f, input))).toEqual({
    code: "INPUT_CONFLICT",
  });
  expect(await outcome(() => next.apply(approval))).toEqual({
    code: "INPUT_CONFLICT",
  });
  writeFileSync(manifest, JSON.stringify({ schema: 1, id: projectId }));
  writeFileSync(
    join(root, ".forge", "cloud.json"),
    JSON.stringify({
      schema: 1,
      identity: projectId,
      origin: "https://forge.example",
      project: "fixture",
    }),
  );
  expect(await outcome(() => prepared(f, input))).toEqual({
    code: "UNAVAILABLE",
  });
  expect((await saved(f)).events).toHaveLength(1);
  expect(await apply(f, local)).toEqual({ level: "local", revision: 2 });
});
