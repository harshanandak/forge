import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { createStateClient } from "../../src/assembly/state-client.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import type { SqlDatabase, SqlValue } from "../../src/ports/store.ts";

setDefaultTimeout(300_000);

type Handler = (call: {
  input: Record<string, unknown>;
  config?: unknown;
  services: unknown;
}) => unknown;

const namespace = "forge/work";
const actor = { kind: "agent" as const, id: "bench" };
const holder = {
  actor,
  session: { id: "bench-session", device: "bench-device" },
};
const at = "2026-12-01T00:00:00.000Z";
const cryptoService = {
  sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
};
const globals = globalThis as Record<string, unknown>;
const hadFail = "fail" in globals;
const previousFail = globals.fail;
let workOps: Record<string, Handler>;

beforeAll(() => {
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  workOps = require(
    resolve(import.meta.dirname, "../../src/blocks/work/entry.cts"),
  ) as Record<string, Handler>;
});

afterAll(() => {
  if (hadFail) globals.fail = previousFail;
  else delete globals.fail;
});

interface Counter {
  total: number;
  leases: number;
  reset(): void;
}

function createCounter(): Counter {
  const c: Counter = {
    total: 0,
    leases: 0,
    reset() {
      c.total = 0;
      c.leases = 0;
    },
  };
  return c;
}

function countSql(counter: Counter, sql: string) {
  counter.total += 1;
  if (sql.includes("state_leases")) counter.leases += 1;
}

function wrapDb(raw: SqlDatabase, counter: Counter): SqlDatabase {
  return {
    exec: (sql) => {
      countSql(counter, sql);
      return raw.exec(sql);
    },
    run: (sql, params) => {
      countSql(counter, sql);
      return raw.run(sql, params);
    },
    get: (sql, params) => {
      countSql(counter, sql);
      return raw.get(sql, params);
    },
    all: (sql, params) => {
      countSql(counter, sql);
      return raw.all(sql, params);
    },
    ...(raw.prepare
      ? {
          prepare: (sql: string, params?: readonly SqlValue[]) => {
            const stmt = raw.prepare!(sql, params);
            return {
              columnCount: stmt.columnCount,
              all: () => {
                countSql(counter, sql);
                return stmt.all();
              },
              run: () => {
                countSql(counter, sql);
                return stmt.run();
              },
            };
          },
        }
      : {}),
    transaction: <T>(fn: () => T) => raw.transaction(fn),
  };
}

function seedRecord(
  db: SqlDatabase,
  key: string,
  value: unknown,
  seq: number,
): number {
  const rec = {
    namespace,
    key,
    revision: 1,
    value,
    updatedAt: at,
    updatedBy: actor,
  };
  db.run(
    "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,1,?)",
    [namespace, key, JSON.stringify(rec)],
  );
  db.run(
    "INSERT INTO state_events(sequence,namespace,key,body) VALUES (?,?,?,?)",
    [
      seq,
      namespace,
      key,
      JSON.stringify({
        type: `${namespace}:record.updated@1`,
        namespace,
        key,
        revision: 1,
        at,
        actor,
        data: rec,
      }),
    ],
  );
  return seq + 1;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

async function makeFixture(
  count: number,
  heldCount: number,
  readOnly: boolean,
) {
  const dir = mkdtempSync(join(tmpdir(), "forge-b3134-"));
  const dbPath = join(dir, "state.sqlite");
  const opened = await createSqliteStore(dir).open({
    path: dbPath,
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const clock = { now: () => Date.parse(at) };
  const ownerInit = new StateOwner(opened.handle.value, clock);
  ownerInit.initialize();
  let seq = 1;
  opened.handle.value.transaction(() => {
    for (let i = 1; i <= count; i += 1) {
      const id = `work-${i}`;
      const deps = i > 3 && i % 4 === 0 ? [`work-${i - 1}`] : [];
      const isClosed = i % 5 === 0;
      seq = seedRecord(
        opened.handle.value,
        `issue:${id}`,
        {
          id,
          prefix: "work",
          title: `Benchmark issue ${i} covering local state and sqlite scaling`,
          body: `Detailed body for issue ${i} with acceptance criteria and notes.`,
          status: isClosed ? "closed" : "open",
          kind: i % 10 === 0 ? "bug" : "task",
          labels: i % 3 === 0 ? ["perf", "area:state"] : ["area:state"],
          dependsOn: deps,
          createdAt: at,
        },
        seq,
      );
      if (i <= 50) {
        for (let c = 1; c <= 2; c += 1) {
          seq = seedRecord(
            opened.handle.value,
            `comment:${id}:${c}`,
            { id, body: `Comment ${c} on ${id}.` },
            seq,
          );
        }
        seq = seedRecord(
          opened.handle.value,
          `allocation:comment:${id}:`,
          { prefix: `comment:${id}:`, number: 2 },
          seq,
        );
      }
      if (i <= heldCount && !isClosed) {
        const lease = {
          subject: `issue:${id}`,
          holder,
          generation: 1,
          expiresAt:
            i % 7 === 0
              ? "2026-11-30T23:00:00.000Z"
              : "2026-12-01T02:00:00.000Z",
        };
        opened.handle.value.run(
          "INSERT INTO state_leases(namespace,subject,generation,body) VALUES (?,?,?,?)",
          [namespace, `issue:${id}`, 1, JSON.stringify(lease)],
        );
        opened.handle.value.run(
          "INSERT INTO state_events(sequence,namespace,key,body) VALUES (?,?,?,?)",
          [
            seq++,
            namespace,
            `issue:${id}`,
            JSON.stringify({
              type: `${namespace}:lease.acquired@1`,
              namespace,
              key: `issue:${id}`,
              revision: 1,
              at,
              actor,
              requestId: `seed-lease-${i}`,
              data: { lease, previous: null },
            }),
          ],
        );
      }
    }
    seq = seedRecord(
      opened.handle.value,
      "allocation:issue:work-",
      { prefix: "issue:work-", number: count },
      seq,
    );
    opened.handle.value.run(
      "UPDATE state_retention SET sequence=? WHERE id=1",
      [seq - 1],
    );
  });
  await opened.handle.close();

  const reopen = await createSqliteStore(dir).open({ path: dbPath, readOnly });
  if (!reopen.ok) throw new Error(reopen.unavailable.reason);
  const counter = createCounter();
  const db = wrapDb(reopen.handle.value, counter);
  const owner = new StateOwner(db, clock);
  if (!readOnly) owner.initialize();
  const baseState = createStateClient({
    owner,
    namespace,
    context: { variant: "project", actor, project: { id: "bench" } },
    write: !readOnly,
    requestId: "bench-work",
  });
  const afterState = { ...baseState, now: clock.now };
  const beforeState: Record<string, unknown> = { ...afterState };
  delete beforeState.leases;
  return {
    counter,
    beforeServices: { state: beforeState, crypto: cryptoService },
    afterServices: { state: afterState, crypto: cryptoService },
    cleanup: async () => {
      await reopen.handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const WARMUPS = 3;
const SAMPLES = 17;

function measureCase(
  label: string,
  op: string,
  input: Record<string, unknown>,
  fx: Awaited<ReturnType<typeof makeFixture>>,
) {
  const runBefore = () =>
    workOps[op]!({ input: { ...input }, services: fx.beforeServices });
  const runAfter = () =>
    workOps[op]!({ input: { ...input }, services: fx.afterServices });

  for (let w = 0; w < WARMUPS; w += 1) {
    runBefore();
    runAfter();
  }

  const beforeMs: number[] = [];
  const afterMs: number[] = [];
  let beforeJson = "";
  let afterJson = "";
  let beforeSql = { total: 0, leases: 0 };
  let afterSql = { total: 0, leases: 0 };

  for (let i = 0; i < SAMPLES; i += 1) {
    const order =
      i % 2 === 0
        ? (["before", "after"] as const)
        : (["after", "before"] as const);
    for (const side of order) {
      fx.counter.reset();
      const t0 = performance.now();
      const result = side === "before" ? runBefore() : runAfter();
      const dt = performance.now() - t0;
      if (side === "before") {
        beforeMs.push(dt);
        beforeSql = { total: fx.counter.total, leases: fx.counter.leases };
        if (beforeJson === "") beforeJson = JSON.stringify(result);
      } else {
        afterMs.push(dt);
        afterSql = { total: fx.counter.total, leases: fx.counter.leases };
        if (afterJson === "") afterJson = JSON.stringify(result);
      }
    }
  }

  expect(afterJson, label).toBe(beforeJson);
  const bMed = median(beforeMs);
  const aMed = median(afterMs);
  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  const peakMb = Number((process.resourceUsage().maxRSS / 1024).toFixed(1));
  const row = {
    label,
    op,
    samples: SAMPLES,
    warmups: WARMUPS,
    sqlBefore: beforeSql.total,
    leaseSqlBefore: beforeSql.leases,
    sqlAfter: afterSql.total,
    leaseSqlAfter: afterSql.leases,
    medianBeforeMs: Number(bMed.toFixed(2)),
    medianAfterMs: Number(aMed.toFixed(2)),
    deltaPct: Number((((aMed - bMed) / bMed) * 100).toFixed(1)),
    rssMb,
    peakMb,
  };
  console.log(`BENCH_3134_JSON=${JSON.stringify(row)}`);
  return row;
}

test("bench: forge-3134 bulk lease reads at 20 and 5000 issues (ro and rw)", async () => {
  const configs = [
    { count: 20, held: 20, readOnly: true, tag: "20-ro" },
    { count: 20, held: 20, readOnly: false, tag: "20-rw" },
    { count: 5000, held: 20, readOnly: true, tag: "5000-h20-ro" },
    { count: 5000, held: 20, readOnly: false, tag: "5000-h20-rw" },
    { count: 5000, held: 500, readOnly: true, tag: "5000-h500-ro" },
    { count: 5000, held: 500, readOnly: false, tag: "5000-h500-rw" },
  ] as const;

  for (const cfg of configs) {
    const fx = await makeFixture(cfg.count, cfg.held, cfg.readOnly);
    try {
      const ready = measureCase(
        `ready-${cfg.tag}`,
        "issue.ready",
        { limit: 20 },
        fx,
      );
      const board = measureCase(
        `board-${cfg.tag}`,
        "issue.board",
        { limit: 20 },
        fx,
      );
      expect(ready.leaseSqlAfter).toBe(1);
      expect(board.leaseSqlAfter).toBe(1);
      if (cfg.count === 5000 && cfg.held === 20) {
        expect(ready.deltaPct).toBeLessThanOrEqual(-30);
        expect(board.deltaPct).toBeLessThanOrEqual(-30);
      }
    } finally {
      await fx.cleanup();
    }
  }
}, 300_000);
