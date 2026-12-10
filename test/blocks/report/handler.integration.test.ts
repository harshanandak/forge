import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { nodeRunIsolation } from "../../../src/adapters/node-runtime/isolation.ts";
import { blockCapture } from "../../../src/assembly/capture.ts";
import { createStateClient } from "../../../src/assembly/state-client.ts";
import { privateReportResult } from "../../../src/assembly/reports.ts";
import { recordOccurrence } from "../../../src/blocks/report/store.ts";
import { Catalog, captureBlock } from "../../../src/core/catalog/index.ts";
import { Runtime } from "../../../src/core/runtime/index.ts";
import { admit, grant, TrustStore } from "../../fixtures/owner-approval.ts";
import {
  readDeviceReport,
  reportFixture,
  withDeviceReportState,
} from "./fixtures.ts";

setDefaultTimeout(30_000);

const namespace = "forge/report";
const actor = { kind: "human", id: "report-fixture" } as const;
const message = "Show a short confirmation";
const context = { forgeVersion: "1.2.3", os: "linux", harness: "cli" };
const firstSeen = "2026-01-01T00:00:00.000Z";
const repeatedAt = "2026-01-02T00:00:00.000Z";
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const fingerprint =
  "fp1:" +
  sha256(JSON.stringify(["fp1", "report.create", "unknown", "bug", message]));

function invoke(
  device: string,
  at = firstSeen,
  overrides: { input?: unknown; dryRun?: boolean } = {},
  granted = true,
) {
  const block = captureBlock(
    resolve(import.meta.dirname, "../../../dist/src/blocks/report"),
    blockCapture,
  );
  const catalog = new Catalog(
    {
      schemaVersion: "forge.config/1",
      blocks: { report: { source: { path: "./report" } } },
    },
    new Map([["report", block]]),
    undefined,
    ["forge.state@1.0.0", "forge.crypto@1.0.0"],
  );
  const trust = new TrustStore();
  admit(trust, block.digest);
  if (granted) grant(trust, block.digest, ["report:write"]);
  return withDeviceReportState(device, (store) => {
    const runtime = new Runtime(catalog, trust, {
      isolation: nodeRunIsolation,
      services: async (_instance, bound, scope) => {
        const write = scope.effects.includes("report:write");
        const client = createStateClient({
          owner: await store.open(write),
          namespace,
          context: bound,
          write,
          requestId: request.requestId,
        });
        return {
          ownership: "borrowed",
          value: {
            state: {
              ...client,
              host: { labels: [], context, now: () => Date.parse(at) },
            },
            crypto: { sha256 },
          },
        };
      },
    });
    return runtime.invoke({ ...request, ...overrides });
  });
}

const request = {
  schemaVersion: "forge.invocation/1",
  requestId: "report-fixture",
  op: "report.create",
  input: { message },
  caller: "human",
  context: { actor, device: { id: "fixture-device" } },
} as const;

const read = (device: string) =>
  readDeviceReport(device, namespace, fingerprint);

test("report.create persists the exact fingerprint row after the runtime closes", async () => {
  using f = reportFixture();
  const result = await invoke(f.device);
  expect(result).toMatchObject({
    ok: true,
    result: { fingerprint, count: 1, promotion: "unpromoted" },
  });
  const first = await read(f.device);
  const { row } = first;
  expect(
    row,
    "persisted report row for the exact returned fingerprint",
  ).toBeDefined();
  const firstValue = {
    v: 1,
    fingerprintVersion: "fp1",
    fingerprint,
    kind: "bug",
    op: "report.create",
    code: "unknown",
    summary: message,
    context,
    count: 1,
    firstSeen,
    lastSeen: firstSeen,
  };
  expect(row?.value).toEqual(firstValue);
  expect(first.rows.length).toBe(1);
  expect(first.events).toMatchObject([
    { namespace, key: fingerprint, revision: 1, actor, data: firstValue },
  ]);

  const repeated = await invoke(f.device, repeatedAt);
  expect(repeated).toMatchObject({
    ok: true,
    result: { fingerprint, count: 2, promotion: "unpromoted" },
  });
  const second = await read(f.device);
  const secondValue = {
    ...firstValue,
    count: 2,
    lastSeen: repeatedAt,
  };
  expect(second.row?.value).toEqual(secondValue);
  expect(second.rows.length).toBe(1);
  expect(second.events).toMatchObject([
    { namespace, key: fingerprint, revision: 1, actor, data: firstValue },
    { namespace, key: fingerprint, revision: 2, actor, data: secondValue },
  ]);
  expect(await invoke(f.device, firstSeen)).toMatchObject({
    ok: true,
    result: { fingerprint, count: 3 },
  });
  expect((await read(f.device)).row).toMatchObject({
    revision: 3,
    value: { ...secondValue, count: 3 },
  });
});

function code(result: Awaited<ReturnType<typeof invoke>>) {
  return result.ok ? undefined : result.error.code;
}

test("invalid input, missing report grant and dry run leave device rows and events absent", async () => {
  using f = reportFixture();
  const empty = await read(f.device);
  expect(empty).toEqual({ row: undefined, rows: [], events: [] });
  for (const [label, input] of [
    ["missing", {}],
    ["empty", { message: "" }],
    ["blank", { message: " \t " }],
    ["CR", { message: "Line\rBreak" }],
    ["LF", { message: "Line\nBreak" }],
    ["vertical tab", { message: "Line\u000bBreak" }],
    ["form feed", { message: "Line\u000cBreak" }],
    ["NEL", { message: "Line\u0085Break" }],
    ["Unicode line separator", { message: "Line\u2028Break" }],
    ["Unicode paragraph separator", { message: "Line\u2029Break" }],
    ["too long", { message: "a".repeat(4097) }],
    ["extra field", { message, labels: ["Fixture"] }],
    ["invalid kind", { message, kind: "comment" }],
  ] as const) {
    expect(code(await invoke(f.device, firstSeen, { input })), label).toBe(
      "INPUT_INVALID",
    );
    expect(await read(f.device), label).toEqual(empty);
  }
  expect(code(await invoke(f.device, firstSeen, {}, false))).toBe(
    "GRANT_REQUIRED",
  );
  expect(await read(f.device)).toEqual(empty);
  expect(code(await invoke(f.device, firstSeen, { dryRun: true }))).toBe(
    "UNAVAILABLE",
  );
  expect(await read(f.device)).toEqual(empty);
});

test.each(["--password ,", "--password ;", "password=,", "password=;"])(
  "masks punctuation-leading credentials after %j in the reopened row and event",
  async (prefix) => {
    using f = reportFixture();
    const input = {
      message: `Deploy ${prefix}FixtureOnlyValue now`,
    };
    const reply = await invoke(f.device, firstSeen, { input });
    if (!reply.ok) throw new Error("Report filing failed");
    const { fingerprint: key } = reply.result as { fingerprint: string };
    const { row, rows, events } = await readDeviceReport(
      f.device,
      namespace,
      key,
    );
    const summary = "Deploy [redacted] now";
    expect(row?.value).toMatchObject({ summary });
    expect(rows).toHaveLength(1);
    expect(events).toMatchObject([{ key, data: { summary } }]);
    const expected = sha256(
      JSON.stringify(["fp1", "report.create", "unknown", "bug", summary]),
    );
    expect(key).toBe("fp1:" + expected);
  },
);

test("the report state client refuses a write with a writable owner", async () => {
  using f = reportFixture();
  const before = await read(f.device);
  await withDeviceReportState(f.device, async (store) => {
    const owner = await store.open(true);
    if (!owner) throw new Error("Device records owner did not open");
    const client = createStateClient({
      owner,
      namespace,
      context: { variant: "device", ...request.context },
      write: false,
      requestId: request.requestId,
    });
    expect(() =>
      recordOccurrence(request.input, {
        state: {
          ...client,
          host: { labels: [], context, now: () => Date.parse(firstSeen) },
        },
        crypto: { sha256 },
      }),
    ).toThrow(/^GRANT_REQUIRED:/);
  });
  expect(await read(f.device)).toEqual(before);
});

const valid = { count: 1, firstSeen, lastSeen: firstSeen };
test.each([
  [null],
  [{ ...valid, count: 0 }],
  [{ ...valid, count: 1.5 }],
  [{ ...valid, count: "1" }],
  [{ ...valid, count: Number.MAX_SAFE_INTEGER }],
  [{ ...valid, firstSeen: "invalid" }],
  [{ ...valid, lastSeen: "invalid" }],
  [{ ...valid, lastSeen: "2026-02-30T00:00:00.000Z" }],
  [{ ...valid, lastSeen: "2025-01-01T00:00:00.000Z" }],
] as const)(
  "corrupt prior occurrence %j leaves state unchanged and returns the private failure",
  async (value) => {
    using f = reportFixture();
    await withDeviceReportState(f.device, async (state) => {
      const owner = await state.open(true);
      if (!owner) throw new Error("Device records owner did not open");
      owner.put(namespace, fingerprint, value, actor, { expectRevision: 0 });
    });
    const before = await read(f.device);
    expect(before).toMatchObject({ row: { value }, events: [{ data: value }] });
    const result = await invoke(f.device, repeatedAt);
    expect(privateReportResult("report.create", result)).toMatchObject({
      ok: false,
      status: "FAIL",
      error: {
        code: "BLOCK_EXECUTION_FAILED",
        retry: "reconcile_first",
        message: "Could not file a device report.",
      },
    });
    expect(await read(f.device)).toEqual(before);
  },
);
