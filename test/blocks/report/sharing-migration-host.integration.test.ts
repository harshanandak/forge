import { attendedSession } from "../../support/attended-session.ts";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { directApproval } from "../../../src/assembly/approval.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import {
  LEGACY_SHARING_NAMESPACE,
  retireLegacySharing,
} from "../../../src/assembly/report-sharing-migration.ts";
import { readSharing } from "../../../src/assembly/report-sharing-preview.ts";
import {
  prepareReportSharing,
  SHARING_NAMESPACE,
} from "../../../src/assembly/report-sharing.ts";
import type { StateOwner } from "../../../src/core/state/index.ts";
import { dispatch } from "../../../src/surface/dispatch.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import { fingerprint, ok, summary } from "./probes.ts";

setDefaultTimeout(30_000);

const actor = { kind: "human", id: "fixture" } as const;
const LOCKED_CREATE_BUDGET_MS = 1000;
const REPORT_WRITE_NO_WAIT_MS = 0;
const LOCKED_CREATE_OUTCOME = {
  exit: 1,
  ok: false,
  status: "FAIL",
  result: null,
  error: {
    code: "BLOCK_EXECUTION_FAILED",
    retry: "never",
    message: "Could not file a device report.",
    disposition: { retry: "unsafe" },
  },
  warnings: [],
} as const;
const built = "../../../dist/src/";
const mcpConfig = { expose: ["report.create"] };
const seed = (owner: StateOwner, space = LEGACY_SHARING_NAMESPACE) =>
  owner.put(space, "policy", { enabled: true }, actor, { expectRevision: 0 });
const writeMcpConfig = (
  f: ReturnType<typeof reportFixture>,
  expose: string[],
) =>
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {},
      mcp: { expose },
    }),
  );
const distStateOwner = () =>
  import(built + "core/state/index.js") as Promise<
    typeof import("../../../src/core/state/index.ts")
  >;
const distAssemblyState = () =>
  import(built + "assembly/state.js") as Promise<
    typeof import("../../../src/assembly/state.ts")
  >;
async function migrationSnapshot(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return JSON.stringify([
      owner?.namespaceRetirement(LEGACY_SHARING_NAMESPACE),
      owner?.list(SHARING_NAMESPACE),
    ]);
  });
}

test("migration_host_preserves_primary_result_and_read_purity", async () => {
  const outcomes: unknown[] = [];
  const { StateOwner } = await distStateOwner();
  for (const scenario of ["failure", "ordinary", "retired", "absent"]) {
    using f = reportFixture();
    writeMcpConfig(f, ["report.create"]);
    await withDeviceReportState(f.device, async (state) => {
      const owner = (await state.open(true))!;
      if (scenario !== "absent") seed(owner);
      if (scenario === "retired")
        expect(retireLegacySharing(owner).status).toBe("retired");
    });
    const retirement = spyOn(StateOwner.prototype, "retireNamespace");
    if (scenario === "failure")
      retirement.mockImplementationOnce(() => {
        throw new Error("migration helper failure");
      });
    try {
      await f.withAssembly(async ({ assembly, cli, options }) => {
        const mcp = createMcpHandlers(assembly.mcpCatalog, mcpConfig, options);
        const created = await cli(["report", "create", summary]);
        const createdMcp = await mcp.callTool("report_create", {
          message: summary,
        });
        outcomes.push({
          cli: [
            created.exitCode,
            ok(created.envelope),
            created.envelope.warnings,
          ],
          mcp: [ok(createdMcp!), createdMcp!.warnings],
        });
      });
    } finally {
      retirement.mockRestore();
    }
  }
  for (const outcome of outcomes) expect(outcome).toEqual(outcomes[3]);

  const asks: string[] = [];
  using shareFixture = reportFixture(undefined, {
    tty: () => ({ stdin: true, stderr: true }),
    confirm: () => Promise.resolve(false),
    code: (ask, code) => {
      asks.push(ask);
      return Promise.resolve(code);
    },
  });
  let stale: Awaited<ReturnType<typeof prepareReportSharing>> | undefined;
  let staleProof: ReturnType<typeof directApproval> | undefined;
  const shareState = LocalState.deviceRecords(shareFixture.device);
  try {
    const owner = (await shareState.open(true))!;
    seed(owner);
    seed(owner, SHARING_NAMESPACE);
    stale = await prepareReportSharing(
      shareState,
      shareFixture.device,
      "report.share",
      { mode: "on" },
      new AbortController().signal,
    );
    staleProof = directApproval({
      state: owner.client("~builtin/sharing-test-approval", actor),
      op: "report.share",
      input: stale.binding,
      deviceRoot: shareFixture.device,
      projectRoot: shareFixture.device,
      method: "attended-code",
      ask: stale.ask,
      relay: { harness: "fixture", id: "fixture", pid: 1 },
    });
    await shareFixture.withAssembly(async ({ call, cli }) => {
      expect(ok(await call("report.create", { message: summary })).count).toBe(
        1,
      );
      expect(ok(await call("report.sharing", {}))).toMatchObject({
        enabled: false,
        reason: "reconfirm",
        revision: 2,
      });
      await expect(stale!.apply(staleProof!)).rejects.toMatchObject({
        error: { code: "REVISION_CONFLICT" },
      });
      using _session = attendedSession();
      const enabled = await cli(["report", "share", "on"]);
      expect(ok(enabled.envelope)).toEqual({ enabled: true, revision: 3 });
      expect(asks[0]).toContain("at revision 2");
    });
  } finally {
    await shareState.close();
  }

  using readFixture = reportFixture();
  writeMcpConfig(readFixture, ["report.create", "report.sharing"]);
  const fetchProbe = spyOn(globalThis, "fetch").mockImplementation((() =>
    Promise.reject(new Error("network forbidden"))) as unknown as typeof fetch);
  const processPort = {
    capability: "forge.process/v1" as const,
    resolve: () => {
      throw new Error("process resolution forbidden");
    },
    run: () => Promise.reject(new Error("process forbidden")),
  };
  const spawnProbe = spyOn(processPort, "run");
  try {
    await readFixture.withAssembly(
      async ({ assembly, call, cli, options }) => {
        ok(await call("report.create", { message: summary }));
        await withDeviceReportState(readFixture.device, async (state) => {
          const owner = (await state.open(true))!;
          seed(owner);
          const holder = { actor, session: { id: "retire-test" } };
          const lease = owner.acquire(
            LEGACY_SHARING_NAMESPACE,
            "subject",
            holder,
            10000,
            "claim-1",
          );
          owner.release(LEGACY_SHARING_NAMESPACE, {
            subject: "subject",
            holder,
            generation: lease.generation,
          });
        });
        ok(await call("report.create", { message: summary }));
        const before = await migrationSnapshot(readFixture.device);
        expect(ok(await call("report.sharing", {}))).toMatchObject({
          enabled: false,
          reason: "migration-blocked",
        });
        for (const [op, input] of [
          ["report.preview", {}],
          ["report.show", { fingerprint }],
        ] as const)
          expect((await call(op, input)).ok).toBe(true);
        expect((await cli(["report", "sharing", "--help"])).exitCode).toBe(0);
        const readOnly = createMcpHandlers(
          assembly.mcpCatalog,
          { readOnly: true, expose: ["report.sharing"] },
          options,
        );
        expect((await readOnly.callTool("report_sharing", {}))?.ok).toBe(true);
        const dry = createMcpHandlers(assembly.mcpCatalog, mcpConfig, {
          ...options,
          dryRun: true,
        });
        expect(
          await dry.callTool("report_create", { message: summary }),
        ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
        expect(await migrationSnapshot(readFixture.device)).toBe(before);
        expect(fetchProbe).not.toHaveBeenCalled();
      },
      { processPort },
    );
  } finally {
    fetchProbe.mockRestore();
  }
  expect(spawnProbe).not.toHaveBeenCalled();
});

test("foreign_device_context_refuses_before_legacy_retirement", async () => {
  using f = reportFixture();
  await withDeviceReportState(f.device, async (state) => {
    seed((await state.open(true))!);
  });
  const before = await migrationSnapshot(f.device);
  await f.withAssembly(async ({ assembly, options }) => {
    const foreign = {
      ...options.context,
      device: { id: join(f.root, "other-device") },
    };
    const reply = await dispatch(
      assembly.catalog,
      "report.create",
      { message: summary },
      {
        ...options,
        context: foreign,
      },
    );
    expect(reply).toMatchObject({
      ok: false,
      error: { code: "INPUT_CONFLICT" },
    });
  });
  expect(await migrationSnapshot(f.device)).toBe(before);
});

test("reconfirm_only_when_legacy_was_enabled", async () => {
  using f = reportFixture();
  await withDeviceReportState(f.device, async (state) => {
    const owner = (await state.open(true))!;
    owner.put(LEGACY_SHARING_NAMESPACE, "policy", { enabled: false }, actor, {
      expectRevision: 0,
    });
    retireLegacySharing(owner);
    expect(await readSharing(owner, undefined, false)).toMatchObject({
      enabled: false,
      reason: "off",
    });
  });
});

function holdLock(path: string) {
  const db = new Database(path);
  try {
    db.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      db.exec("ROLLBACK");
    } finally {
      db.close();
    }
  };
}

async function createOnce(
  f: ReturnType<typeof reportFixture>,
  observeDuration?: (durationMs: number) => void,
) {
  let outcome: Record<string, unknown> | undefined;
  await f.withAssembly(async ({ cli }) => {
    const started = performance.now();
    const reply = await cli(["report", "create", summary]);
    observeDuration?.(performance.now() - started);
    outcome = {
      exit: reply.exitCode,
      ok: reply.envelope.ok,
      status: reply.envelope.status,
      result: reply.envelope.result ?? null,
      error: reply.envelope.ok ? null : reply.envelope.error,
      warnings: reply.envelope.warnings,
    };
  });
  return outcome;
}

async function lockedCreate(disableMigration: boolean, legacyPresent = true) {
  using f = reportFixture();
  await withDeviceReportState(f.device, async (state) => {
    const owner = (await state.open(true))!;
    if (legacyPresent) seed(owner);
  });
  const release = holdLock(join(f.device, "records.sqlite"));
  const { StateOwner } = await distStateOwner();
  const { LocalState: DistLocalState } = await distAssemblyState();
  const acquireProbe = spyOn(DistLocalState.prototype, "acquire");
  const retirementProbe = spyOn(StateOwner.prototype, "namespaceRetirement");
  const busyProbe = spyOn(StateOwner.prototype, "withoutBusyWait");
  const retireProbe = spyOn(StateOwner.prototype, "retireNamespace");
  const initializeProbe = spyOn(StateOwner.prototype, "initialize");
  if (disableMigration)
    busyProbe.mockImplementationOnce(() => undefined as never);
  let retireAttempts: number, healthyReads: number, initializeCalls: number;
  let locked: unknown;
  let lockedMs = 0;
  let reads: number;
  try {
    locked = await createOnce(f, (durationMs) => {
      lockedMs = durationMs;
    });
    reads = retirementProbe.mock.calls.filter(
      ([namespace]) => namespace === LEGACY_SHARING_NAMESPACE,
    ).length;
    initializeCalls = initializeProbe.mock.calls.length;
  } finally {
    release();
  }
  expect(lockedMs).toBeLessThan(LOCKED_CREATE_BUDGET_MS);
  const lockedTotal = retirementProbe.mock.calls.length;
  const unrelatedRelease = holdLock(join(f.root, "unrelated.sqlite"));
  let unrelated: unknown;
  try {
    unrelated = await createOnce(f);
    const writeBusyTimeouts = acquireProbe.mock.calls.flatMap(
      ([write, , , busyTimeoutMs]) => (write ? [busyTimeoutMs] : []),
    );
    expect(writeBusyTimeouts.length).toBeGreaterThan(0);
    for (const timeout of writeBusyTimeouts)
      expect(timeout).toBe(REPORT_WRITE_NO_WAIT_MS);
    retireAttempts = retireProbe.mock.calls.length;
    healthyReads = retirementProbe.mock.calls.length - lockedTotal;
  } finally {
    acquireProbe.mockRestore();
    retirementProbe.mockRestore();
    busyProbe.mockRestore();
    retireProbe.mockRestore();
    initializeProbe.mockRestore();
    unrelatedRelease();
  }
  return {
    locked,
    unrelated,
    reads,
    healthyReads,
    retireAttempts,
    initializeCalls,
  };
}

test("migration_contention_adds_no_busy_wait", async () => {
  const control = await lockedCreate(true);
  const migrated = await lockedCreate(false);
  const absent = await lockedCreate(false, false);
  expect(control.locked).toEqual(LOCKED_CREATE_OUTCOME);
  expect(migrated.locked).toEqual(control.locked);
  expect(absent.locked).toEqual(control.locked);
  expect(migrated.reads).toBe(1);
  expect(absent.reads).toBe(1);
  expect(absent.initializeCalls).toBeLessThan(migrated.initializeCalls);
  expect(migrated.healthyReads).toBe(3);
  expect(migrated.retireAttempts).toBe(1);
  expect(migrated.unrelated).toMatchObject({ exit: 0, ok: true, error: null });
  expect(migrated.unrelated).toEqual(control.unrelated);
});
