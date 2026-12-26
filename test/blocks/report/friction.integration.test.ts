import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { failure } from "../../../src/surface/result.ts";
import { candidate, fakeCatalog } from "../../surface/fixtures/catalog.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import { namespace, ok } from "./probes.ts";

setDefaultTimeout(30_000);

type Row = Record<string, unknown>;

async function reportRows(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return owner?.list(namespace) ?? [];
  });
}

function values(rows: Awaited<ReturnType<typeof reportRows>>): Row[] {
  return rows.map((row) => row.value as Row);
}

function catalogAnswering(answers: Readonly<Record<string, ResultEnvelope>>) {
  const entries = Object.keys(answers).map((op) => candidate(op));
  const base = fakeCatalog(entries);
  return {
    ...base,
    invoke: (request: { op: string }) =>
      Promise.resolve(answers[request.op] ?? failure("INTERNAL", "missing")),
  };
}

test("revision-conflict-and-lease-held-are-captured-and-counted-in-top", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const conflictOp = "frictionconflict.write";
  const leaseOp = "frictionlease.write";
  const secretInput = "input-secret-friction";
  const secretHolder = "holder-secret-friction";
  const catalog = catalogAnswering({
    [conflictOp]: failure(
      "REVISION_CONFLICT",
      `revision named ${secretInput} and ${secretHolder}`,
    ),
    [leaseOp]: failure(
      "LEASE_HELD",
      `lease held by ${secretHolder} for ${secretInput}`,
    ),
  });
  await f.withAssembly(async ({ options }) => {
    for (const op of [conflictOp, leaseOp] as const) {
      const result = await dispatch(
        catalog,
        op,
        { id: secretInput, holder: secretHolder },
        options,
      );
      expect(result).toMatchObject({
        ok: false,
        error: { code: op === conflictOp ? "REVISION_CONFLICT" : "LEASE_HELD" },
      });
    }
  });
  const rows = values(await reportRows(f.device));
  expect(rows).toHaveLength(2);
  const byOp = new Map(rows.map((row) => [row.op, row]));
  expect(byOp.get(conflictOp)).toMatchObject({
    kind: "friction",
    code: "REVISION_CONFLICT",
    count: 1,
    summary: `FRICTION ${conflictOp}: REVISION_CONFLICT`,
  });
  expect(byOp.get(leaseOp)).toMatchObject({
    kind: "friction",
    code: "LEASE_HELD",
    count: 1,
    summary: `FRICTION ${leaseOp}: LEASE_HELD`,
  });
  const serialized = JSON.stringify(rows);
  expect(serialized).not.toContain(secretInput);
  expect(serialized).not.toContain(secretHolder);
  await f.withAssembly(async ({ cli }) => {
    const reply = await cli(["report", "top"]);
    const reports = ok(reply.envelope).reports as Row[];
    const topByOp = new Map(reports.map((row) => [row.op, row]));
    expect(topByOp.get(conflictOp)).toMatchObject({
      kind: "friction",
      code: "REVISION_CONFLICT",
      count: 1,
    });
    expect(topByOp.get(leaseOp)).toMatchObject({
      kind: "friction",
      code: "LEASE_HELD",
      count: 1,
    });
  });
});

test("same-op-and-input-failing-three-times-records-one-friction-report", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = "frictionrepeat.check";
  const secret = "repeat-input-secret";
  const catalog = catalogAnswering({
    [op]: failure("INPUT_INVALID", `failure details ${secret}`),
  });
  await f.withAssembly(async ({ options }) => {
    for (let count = 0; count < 4; count += 1) {
      const result = await dispatch(
        catalog,
        op,
        { value: secret, count: 7 },
        options,
      );
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
    }
  });
  const rows = values(await reportRows(f.device));
  expect(rows).toMatchObject([
    {
      kind: "friction",
      op,
      code: "INPUT_INVALID",
      count: 1,
      summary: `FRICTION repeated failure ${op}: INPUT_INVALID`,
    },
  ]);
  expect(JSON.stringify(rows)).not.toContain(secret);
});

test("three-cursor-continuations-record-one-overflow-friction-report", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = "frictionpage.read";
  const secret = "cursor-input-secret";
  const catalog = fakeCatalog([candidate(op)]);
  await f.withAssembly(async ({ options }) => {
    for (const cursor of ["one", "two", "three", "four"]) {
      const result = await dispatch(
        catalog,
        op,
        { value: secret, cursor },
        options,
      );
      expect(result).toMatchObject({ ok: true });
    }
  });
  const rows = values(await reportRows(f.device));
  expect(rows).toMatchObject([
    {
      kind: "friction",
      op,
      code: "CURSOR_CONTINUED",
      count: 1,
      summary: `FRICTION cursor continuations ${op}: CURSOR_CONTINUED`,
    },
  ]);
  expect(JSON.stringify(rows)).not.toContain(secret);
});

test("long-running-mcp-process-emits-a-session-retry-signal-once", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = "mcpfriction.repeat";
  const catalog = catalogAnswering({
    [op]: failure("INPUT_INVALID", "mcp retry fixture"),
  });
  await f.withAssembly(async ({ options }) => {
    const handlers = createMcpHandlers(catalog, {}, options);
    for (let count = 0; count < 4; count += 1) {
      const result = await handlers.callTool("mcpfriction_repeat", {
        value: "same",
      });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
    }
  });
  expect(values(await reportRows(f.device))).toMatchObject([
    {
      kind: "friction",
      op,
      code: "INPUT_INVALID",
      count: 1,
    },
  ]);
});

test("report-operations-never-self-report-friction", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  await f.withAssembly(async ({ assembly, options }) => {
    for (let count = 0; count < 3; count += 1) {
      const result = await dispatch(
        assembly.catalog,
        "report.top",
        { unexpected: true },
        options,
      );
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
    }
  });
  expect(await reportRows(f.device)).toEqual([]);
});

test("silenced-nouns-record-no-friction-signal", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = "silencedfriction.repeat";
  const catalog = catalogAnswering({
    [op]: failure("INPUT_INVALID", "silenced retry fixture"),
  });
  await f.withAssembly(async ({ options }) => {
    const silenced = { ...options, captureSilentNouns: ["silencedfriction"] };
    for (let count = 0; count < 3; count += 1)
      await dispatch(catalog, op, { value: "same" }, silenced);
  });
  expect(await reportRows(f.device)).toEqual([]);
});

test("read-only-exposure-does-not-turn-hidden-write-retries-into-friction", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = "readonlyfriction.write";
  const entry = candidate(op, { effects: ["readonlyfriction:write"] });
  const catalog = fakeCatalog([entry]);
  await f.withAssembly(async ({ options }) => {
    for (let count = 0; count < 3; count += 1) {
      const result = await dispatch(
        catalog,
        op,
        { value: "same" },
        { ...options, readOnly: true },
      );
      expect(result).toMatchObject({
        ok: false,
        error: { code: "UNKNOWN_COMMAND" },
      });
    }
  });
  expect(await reportRows(f.device)).toEqual([]);
});

async function initializeReportStore(device: string) {
  await withDeviceReportState(device, async (state) => {
    expect(await state.open(true)).toBeDefined();
  });
}

async function withHeldReportStore(device: string, run: () => Promise<void>) {
  const holderPath = join(device, "hold-report-lock.mjs");
  writeFileSync(
    holderPath,
    [
      'const spec = "Bun" in globalThis ? "bun:sqlite" : "node:sqlite";',
      "const { DatabaseSync, Database } = await import(spec);",
      "const db = new (DatabaseSync ?? Database)(process.argv[2]);",
      "const view = new Int32Array(new SharedArrayBuffer(4));",
      "const hold = () => {",
      '  db.exec("CREATE TABLE IF NOT EXISTS hold_lock (x INTEGER)");',
      '  process.stdout.write("ready\\n");',
      "  for (;;) Atomics.wait(view, 0, 0, 1000);",
      "};",
      'if ("Bun" in globalThis) db.transaction(hold)();',
      "else {",
      '  db.exec("BEGIN IMMEDIATE");',
      '  db.exec("CREATE TABLE IF NOT EXISTS hold_lock (x INTEGER)");',
      '  process.stdout.write("ready\\n");',
      "  for (;;) Atomics.wait(view, 0, 0, 1000);",
      "}",
    ].join("\n"),
  );
  const holder = spawn(
    process.execPath,
    [holderPath, join(device, "records.sqlite")],
    { windowsHide: true },
  );
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      holder.stdout?.once("data", () => resolveReady());
      holder.once("error", rejectReady);
      holder.once("close", () =>
        rejectReady(new Error("report store lock holder closed")),
      );
    });
    await run();
  } finally {
    holder.kill();
    await new Promise<void>((resolveExit) => {
      if (holder.exitCode !== null || holder.signalCode !== null) resolveExit();
      else holder.once("close", () => resolveExit());
    });
  }
}

test("capture-store-busy-never-changes-or-delays-the-original-result", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  const op = "busyfriction.write";
  const answer = failure("REVISION_CONFLICT", "busy store fixture");
  const catalog = catalogAnswering({ [op]: answer });
  await initializeReportStore(f.device);
  await withHeldReportStore(f.device, async () => {
    await f.withAssembly(async ({ options }) => {
      const started = Date.now();
      const result = await dispatch(catalog, op, { value: "x" }, options);
      expect(result).toEqual({
        ...answer,
        error: { ...answer.error, disposition: { retry: "unsafe" } },
      });
      expect(Date.now() - started).toBeLessThan(1500);
    });
  });
  expect(await reportRows(f.device)).toEqual([]);
});

test("a-renamed-report-block-never-reports-on-itself", async () => {
  using f = reportFixture();
  mkdirSync(f.device, { recursive: true });
  f.configure({
    report: {
      source: { builtin: "forge/report" },
      rename: { report: "feedback" },
    },
  });
  await f.withAssembly(async ({ assembly, options }) => {
    for (let count = 0; count < 3; count += 1)
      expect(
        await dispatch(
          assembly.catalog,
          "feedback.create",
          { unexpected: true },
          options,
        ),
      ).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
  });
  expect(await reportRows(f.device)).toEqual([]);
});
