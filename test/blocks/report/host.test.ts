import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { projectManifestRoot } from "../../../src/assembly/providers.ts";
import {
  reportObservations,
  saveReportBundle,
} from "../../../src/assembly/report-debug.ts";
import {
  REPORT_ACTOR,
  exposesReport,
  isReportFiling,
  isReportTop,
  privateReportResult,
  reportHost,
} from "../../../src/assembly/reports.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { recordOccurrence } from "../../../src/blocks/report/store.ts";
import { selectMcpTools } from "../../../src/contract/mcp.ts";
import { candidate } from "../../surface/fixtures/catalog.ts";
import { version } from "../../../src/version.ts";
import { redactReport } from "../../../src/blocks/report/redact.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";

test("report filing and top require built-in provenance, identity, and original operation", () => {
  const filing = {
    builtin: true,
    blockId: "forge/report",
    declaredOp: "report.create",
    op: "feedback.create",
  };
  const top = { ...filing, declaredOp: "report.top", op: "feedback.top" };
  expect(isReportFiling(filing)).toBe(true);
  expect(isReportTop(filing)).toBe(false);
  expect(isReportTop(top)).toBe(true);
  expect(isReportFiling(top)).toBe(false);
  for (const base of [filing, top]) {
    for (const value of [
      { ...base, builtin: false },
      { ...base, blockId: "example.org/report" },
      { ...base, declaredOp: "report.list" },
      undefined,
    ]) {
      expect(isReportFiling(value)).toBe(false);
      expect(isReportTop(value)).toBe(false);
    }
  }
}, 5000);

test("report filing bypasses the expose list only with built-in provenance", () => {
  const filing = {
    ...candidate("report.create", {
      args: ["message"],
      effects: ["report:write"],
    }),
    builtin: true,
    blockId: "forge/report",
    declaredOp: "report.create",
  };
  expect(exposesReport(filing, undefined)).toBe(true);
  expect(exposesReport(filing, { expose: [] })).toBe(true);
  expect(exposesReport(filing, { expose: ["report.show"] })).toBe(true);
  expect(exposesReport(filing, { readOnly: true })).toBe(false);
  expect(exposesReport(filing, { expose: [], readOnly: true })).toBe(false);
  for (const fake of [
    { ...filing, builtin: false },
    { ...filing, blockId: "example.org/report" },
  ])
    expect(isReportFiling(fake)).toBe(false);
  const pinned = { ...filing, pinned: true };
  expect(
    selectMcpTools([pinned], { expose: [] }).tools.map(({ name }) => name),
  ).toEqual(["report_create"]);
  expect(
    selectMcpTools([pinned], { expose: [], readOnly: true }).tools,
  ).toEqual([]);
  expect(selectMcpTools([filing], { expose: [] }).tools).toEqual([]);
  const top = candidate("report.top", { effects: [] });
  const tight = selectMcpTools([pinned, top], {
    expose: ["report.top"],
    budget: 1,
  });
  expect(tight.tools.map(({ name }) => name)).toEqual(["report_top"]);
  expect(tight.overflow).toEqual(["report.create"]);
  for (const [op, effects] of [
    ["report.show", []],
    ["report.top", []],
  ] as const) {
    const entry = {
      ...candidate(op, { effects }),
      builtin: true,
      blockId: "forge/report",
      declaredOp: op,
    };
    expect(exposesReport(entry, undefined)).toBe(false);
  }
}, 5000);

test("report host takes labels only from the selected home and checkout", () => {
  using fixture = reportFixture();
  const nested = join(fixture.root, "private-nested-directory");
  const manifest = join(fixture.root, ".forge/project.json");
  mkdirSync(join(fixture.root, ".git"));
  mkdirSync(nested);
  writeFileSync(
    manifest,
    JSON.stringify({
      schema: 1,
      id: "12345678-1234-4123-a123-123456789012",
      name: "planted-project",
    }),
  );
  const checkout = projectManifestRoot(nested);
  expect(checkout).toBe(fixture.root);
  const sharedScope = join(fixture.root, "..", "shared-scope");
  mkdirSync(sharedScope);
  const host = reportHost(checkout, sharedScope, fixture.home, false);
  const homeLabel = basename(fixture.home);
  expect(homeLabel).not.toBe(userInfo().username);
  expect(
    redactReport(
      `Seen near ${homeLabel.replaceAll(" ", "  ")} today`,
      host.labels,
    ),
  ).toBe("Seen near [redacted] today");
  expect(host.labels).toEqual([
    homeLabel,
    "report-checkout",
    userInfo().username,
    "planted-project",
  ]);
  expect(host.context).toEqual({
    forgeVersion: version,
    os: process.platform,
    harness: "cli",
  });
  writeFileSync(manifest, "{ malformed");
  const safeLabels = host.labels.slice(0, -1);
  expect(reportHost(checkout, sharedScope, fixture.home, true)).toMatchObject({
    labels: safeLabels,
    context: { harness: "mcp" },
  });
  rmSync(manifest);
  mkdirSync(manifest);
  expect(reportHost(checkout, sharedScope, fixture.home, false).labels).toEqual(
    safeLabels,
  );
}, 5000);

test("report replies clear warnings and retain the invoked name and failure class", () => {
  const op = "feedback.create";
  const warnings = [{ code: "TEST_WARNING", message: "private-warning" }];
  expect(
    privateReportResult(op, {
      ok: true,
      op,
      status: "OK",
      result: { count: 1 },
      warnings,
    }),
  ).toEqual({
    ok: true,
    op,
    status: "OK",
    result: { count: 1 },
    warnings: [],
  });
  expect(
    privateReportResult(op, {
      ok: false,
      op: "report.create",
      status: "INCOMPLETE",
      error: {
        code: "UNAVAILABLE",
        retry: "reconcile_first",
        message: "private-error",
        repair: "private-repair",
      },
      result: { message: "private-result" },
      warnings,
    }),
  ).toEqual({
    ok: false,
    op,
    status: "INCOMPLETE",
    error: {
      code: "UNAVAILABLE",
      retry: "reconcile_first",
      message: "Could not file a device report.",
    },
    warnings: [],
  });
}, 5000);

const REPORT_NAMESPACE = "~builtin/forge-report-v1";
const SETTINGS_NAMESPACE = "~builtin/forge-report-settings-v1";
const REPORT_TIME = Date.parse("2026-01-01T00:00:00.000Z");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function debugHost(
  owner: NonNullable<Awaited<ReturnType<LocalState["open"]>>>,
  obs: ReturnType<typeof reportObservations>,
  outcomes: Array<ReturnType<typeof saveReportBundle>>,
) {
  return {
    labels: [] as string[],
    context: {},
    now: () => REPORT_TIME,
    saveDebug(
      occurrence: Parameters<typeof saveReportBundle>[2],
    ): "saved" | "not-attempted" | "unknown" {
      const saved = saveReportBundle(
        owner,
        REPORT_NAMESPACE,
        occurrence,
        undefined,
        false,
        obs,
      );
      outcomes.push(saved);
      return Array.isArray(saved) ? "saved" : saved;
    },
  };
}

test("forge-1964 concurrent normal-level filings retry through saveReportBundle and reach count 2", async () => {
  using fixture = reportFixture();
  await withDeviceReportState(fixture.device, async (state) => {
    const owner = (await state.open(true))!;
    const obs = reportObservations(fixture.device, fixture.root);
    const outcomes: Array<ReturnType<typeof saveReportBundle>> = [];
    const client = owner.client(REPORT_NAMESPACE, REPORT_ACTOR);
    let raced = false;
    const second = () =>
      recordOccurrence(
        { message: "Concurrent normal report" },
        {
          crypto: { sha256 },
          state: { ...client, host: debugHost(owner, obs, outcomes) },
        },
      );
    let other: ReturnType<typeof recordOccurrence> | undefined;
    const first = recordOccurrence(
      { message: "Concurrent normal report" },
      {
        crypto: { sha256 },
        state: {
          ...client,
          put(key, value, options) {
            if (!raced) {
              raced = true;
              other = second();
            }
            return client.put(key, value, options);
          },
          host: debugHost(owner, obs, outcomes),
        },
      },
    );
    expect(other?.count).toBe(1);
    expect(first.count).toBe(2);
    expect(outcomes).toEqual([
      "not-attempted",
      "not-attempted",
      "not-attempted",
    ]);
    const saved = owner.get(REPORT_NAMESPACE, first.fingerprint);
    expect(saved).toMatchObject({ revision: 2, value: { count: 2 } });
    expect(owner.events(REPORT_NAMESPACE)).toHaveLength(2);
  });
}, 5000);

test("forge-1964 debug failure before putMany allows retry while unknown outcome stops retry", async () => {
  using prewrite = reportFixture();
  await withDeviceReportState(prewrite.device, async (state) => {
    const owner = (await state.open(true))!;
    owner.put(
      SETTINGS_NAMESPACE,
      "settings",
      { level: "debug", links: {} },
      REPORT_ACTOR,
      { expectRevision: 0 },
    );
    const obs = reportObservations(prewrite.device, prewrite.root);
    const outcomes: Array<ReturnType<typeof saveReportBundle>> = [];
    const client = owner.client(REPORT_NAMESPACE, REPORT_ACTOR);
    const realGet = owner.get.bind(owner);
    let failed = false;
    owner.get = (ns, key) => {
      if (!failed && ns === REPORT_NAMESPACE && key.startsWith("bundle/")) {
        failed = true;
        throw new Error("bundle lookup failed");
      }
      return realGet(ns, key);
    };
    let raced = false;
    const first = recordOccurrence(
      { message: "Debug prewrite failure" },
      {
        crypto: { sha256 },
        state: {
          ...client,
          put(key, value, options) {
            if (!raced) {
              raced = true;
              recordOccurrence(
                { message: "Debug prewrite failure" },
                {
                  crypto: { sha256 },
                  state: { ...client, host: debugHost(owner, obs, outcomes) },
                },
              );
            }
            return client.put(key, value, options);
          },
          host: debugHost(owner, obs, outcomes),
        },
      },
    );
    expect(failed).toBe(true);
    expect(first.count).toBe(2);
    expect(outcomes[0]).toBe("not-attempted");
    expect(Array.isArray(outcomes[1])).toBe(true);
    expect(Array.isArray(outcomes[2])).toBe(true);
    expect(realGet(REPORT_NAMESPACE, first.fingerprint)).toMatchObject({
      revision: 2,
      value: { count: 2 },
    });
  });

  using unknown = reportFixture();
  await withDeviceReportState(unknown.device, async (state) => {
    const owner = (await state.open(true))!;
    owner.put(
      SETTINGS_NAMESPACE,
      "settings",
      { level: "debug", links: {} },
      REPORT_ACTOR,
      { expectRevision: 0 },
    );
    const obs = reportObservations(unknown.device, unknown.root);
    const outcomes: Array<ReturnType<typeof saveReportBundle>> = [];
    const client = owner.client(REPORT_NAMESPACE, REPORT_ACTOR);
    const realPutMany = owner.putMany.bind(owner);
    const seed = recordOccurrence(
      { message: "Debug unknown outcome" },
      {
        crypto: { sha256 },
        state: { ...client, host: debugHost(owner, obs, outcomes) },
      },
    );
    expect(seed.count).toBe(1);
    expect(Array.isArray(outcomes[0])).toBe(true);
    let thrown = false;
    owner.putMany = (ns, entries, actor, options) => {
      const written = realPutMany(ns, entries, actor, options);
      if (
        !thrown &&
        ns === REPORT_NAMESPACE &&
        entries.some((entry) => entry.key.startsWith("bundle/"))
      ) {
        thrown = true;
        throw new Error("lost ack");
      }
      return written;
    };
    let puts = 0;
    expect(() =>
      recordOccurrence(
        { message: "Debug unknown outcome" },
        {
          crypto: { sha256 },
          state: {
            ...client,
            put(key, value, options) {
              puts += 1;
              return client.put(key, value, options);
            },
            host: debugHost(owner, obs, outcomes),
          },
        },
      ),
    ).toThrow("REVISION_CONFLICT");
    expect(thrown).toBe(true);
    expect(outcomes[1]).toBe("unknown");
    expect(puts).toBe(1);
    expect(owner.get(REPORT_NAMESPACE, seed.fingerprint)).toMatchObject({
      revision: 2,
      value: { count: 2 },
    });
  });
}, 5000);
