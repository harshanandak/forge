import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { createStateClient } from "../../../src/assembly/state-client.ts";
import {
  advisoryLeaseReader,
  advisoryLeasesReader,
} from "../../../src/assembly/work-map-read.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import type { SqlDatabase, SqlValue } from "../../../src/ports/store.ts";

setDefaultTimeout(30_000);

type Handler = (call: {
  input: Record<string, unknown>;
  config?: unknown;
  services: unknown;
}) => unknown;

const namespace = "forge/work";
const actor = { kind: "agent" as const, id: "bulk-lease-test" };
const cryptoService = {
  sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
};
const globals = globalThis as Record<string, unknown>;
const hadFail = "fail" in globals;
const previousFail = globals.fail;
let operations: Record<string, Handler>;

beforeAll(() => {
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  operations = require(
    resolve(import.meta.dirname, "../../../src/blocks/work/entry.cts"),
  ) as typeof operations;
});

afterAll(() => {
  if (hadFail) globals.fail = previousFail;
  else delete globals.fail;
});

interface QueryLog {
  sql: string;
  params: readonly SqlValue[] | undefined;
}

function wrapDb(raw: SqlDatabase, queries: QueryLog[]): SqlDatabase {
  return {
    exec: (sql) => {
      queries.push({ sql, params: undefined });
      return raw.exec(sql);
    },
    run: (sql, params) => {
      queries.push({ sql, params });
      return raw.run(sql, params);
    },
    get: (sql, params) => {
      queries.push({ sql, params });
      return raw.get(sql, params);
    },
    all: (sql, params) => {
      queries.push({ sql, params });
      return raw.all(sql, params);
    },
    ...(raw.prepare
      ? {
          prepare: (sql: string, params?: readonly SqlValue[]) => {
            const stmt = raw.prepare!(sql, params);
            return {
              columnCount: stmt.columnCount,
              all: () => {
                queries.push({ sql, params });
                return stmt.all();
              },
              run: () => {
                queries.push({ sql, params });
                return stmt.run();
              },
            };
          },
        }
      : {}),
    transaction: <T>(fn: () => T) => raw.transaction(fn),
  };
}

const leaseQueriesOf = (queries: readonly QueryLog[]) =>
  queries.filter((q) => q.sql.includes("state_leases"));

const pointLeaseQueriesOf = (queries: readonly QueryLog[]) =>
  queries.filter(
    (q) => q.sql.includes("state_leases") && q.sql.includes("subject=?"),
  );

const holderFor = (sessionId: string) => ({
  actor,
  session: { id: sessionId, device: "test-device" },
});

interface SeedIssue {
  readonly id: string;
  readonly status?: "open" | "closed";
  readonly dependsOn?: readonly string[];
  readonly lease?:
    | {
        readonly session: string;
        readonly ttlMs: number;
        readonly release?: boolean;
      }
    | undefined;
}

async function createFixture(
  issues: readonly SeedIssue[],
  initialNow = 10_000,
) {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const queries: QueryLog[] = [];
  const db = wrapDb(opened.handle.value, queries);
  let clock = initialNow;
  const owner = new StateOwner(db, { now: () => clock });
  owner.initialize();
  const createdAt = new Date(initialNow - 5_000).toISOString();
  if (issues.length > 0) {
    owner.putMany(
      namespace,
      issues.map((item) => ({
        key: `issue:${item.id}`,
        expectRevision: 0,
        value: {
          id: item.id,
          prefix: "work",
          title: `Issue ${item.id}`,
          status: item.status ?? "open",
          labels: [],
          dependsOn: [...(item.dependsOn ?? [])],
          createdAt,
        },
      })),
      actor,
    );
  }
  for (const [index, item] of issues.entries()) {
    if (!item.lease) continue;
    const subject = `issue:${item.id}`;
    const holder = holderFor(item.lease.session);
    const savedClock = clock;
    if (item.lease.ttlMs <= 0) {
      clock = initialNow + item.lease.ttlMs - 1_000;
      owner.acquire(namespace, subject, holder, 1_000, `seed-${index}`);
      clock = savedClock;
    } else {
      const granted = owner.acquire(
        namespace,
        subject,
        holder,
        item.lease.ttlMs,
        `seed-${index}`,
      );
      if (item.lease.release) {
        owner.release(namespace, {
          subject,
          holder,
          generation: granted.generation,
        });
      }
    }
  }
  const makeState = (nowFn: () => number = () => clock) => {
    const base = createStateClient({
      owner,
      namespace,
      context: { variant: "project", actor, project: { id: "bulk-test" } },
      write: true,
      requestId: "bulk-test",
    });
    return { ...base, now: nowFn };
  };
  const makeSequentialState = (nowFn: () => number = () => clock) => {
    const base = makeState(nowFn);
    const copy: Record<string, unknown> = { ...base };
    delete copy.leases;
    return copy;
  };
  return {
    db: opened.handle.value,
    owner,
    queries,
    getNow: () => clock,
    setNow: (value: number) => {
      clock = value;
    },
    reset: () => {
      queries.length = 0;
    },
    makeState,
    makeSequentialState,
    call: (
      op: string,
      input: Record<string, unknown>,
      state: unknown = makeState(),
    ) => operations[op]!({ input, services: { state, crypto: cryptoService } }),
    close: () => opened.handle.close(),
  };
}

const mixedIssues: readonly SeedIssue[] = [
  { id: "work-1", lease: { session: "s1", ttlMs: 60_000 } },
  { id: "work-2", dependsOn: ["work-1"] },
  { id: "work-3", status: "closed", lease: { session: "s3", ttlMs: 60_000 } },
  { id: "work-4", lease: { session: "s4", ttlMs: -1 } },
  { id: "work-5", dependsOn: ["work-3"] },
  { id: "work-6", dependsOn: ["work-4"] },
  { id: "work-7", lease: { session: "s7", ttlMs: 60_000, release: true } },
  { id: "work-8" },
  { id: "work-9", dependsOn: ["work-99"] },
  { id: "work-10", lease: { session: "s10", ttlMs: 120_000 } },
  { id: "work-11", lease: { session: "s11", ttlMs: -500 } },
  { id: "work-12" },
];

test("issue.ready, list, blocked, stale, and multi-row board each run one bulk lease query", async () => {
  const f = await createFixture(mixedIssues);
  try {
    for (const [op, input] of [
      ["issue.ready", { limit: 20 }],
      ["issue.list", { limit: 20 }],
      ["issue.blocked", { limit: 20 }],
      ["issue.stale", { limit: 20 }],
      ["issue.board", { limit: 20 }],
    ] as const) {
      f.reset();
      f.call(op, { ...input });
      expect(leaseQueriesOf(f.queries).length, op).toBe(1);
      expect(pointLeaseQueriesOf(f.queries).length, op).toBe(0);
    }

    f.reset();
    f.call("issue.board", { id: "work-1" });
    expect(
      f.queries.filter(
        (q) => q.sql.includes("state_leases") && q.sql.includes("subject>="),
      ).length,
    ).toBe(0);
  } finally {
    await f.close();
  }
});

test("bulk lease reads match sequential lease reads across none, mixed, and many leases", async () => {
  const scenarios: readonly (readonly SeedIssue[])[] = [
    Array.from({ length: 10 }, (_, i) => ({ id: `work-${i + 1}` })),
    mixedIssues,
    Array.from({ length: 40 }, (_, i) => ({
      id: `work-${i + 1}`,
      dependsOn: i > 0 && i % 5 === 0 ? [`work-${i}`] : [],
      lease:
        i % 4 === 0
          ? { session: `live-${i}`, ttlMs: 60_000 }
          : i % 4 === 1
            ? { session: `stale-${i}`, ttlMs: -10 }
            : i % 4 === 2
              ? { session: `rel-${i}`, ttlMs: 60_000, release: true }
              : undefined,
    })),
  ];

  for (const scenario of scenarios) {
    const f = await createFixture(scenario);
    try {
      for (const [op, input] of [
        ["issue.ready", { limit: 50 }],
        ["issue.list", { limit: 50 }],
        ["issue.blocked", { limit: 50 }],
        ["issue.stale", { limit: 50 }],
        ["issue.board", { limit: 5 }],
      ] as const) {
        const bulk = f.call(op, { ...input }, f.makeState());
        const sequential = f.call(op, { ...input }, f.makeSequentialState());
        expect(bulk, op).toEqual(sequential);
      }
      const firstPage = f.call("issue.board", { limit: 3 }, f.makeState()) as {
        truncated: boolean;
        cursor?: string;
      };
      if (firstPage.truncated && firstPage.cursor) {
        expect(
          f.call(
            "issue.board",
            { limit: 3, cursor: firstPage.cursor },
            f.makeState(),
          ),
        ).toEqual(
          f.call(
            "issue.board",
            { limit: 3, cursor: firstPage.cursor },
            f.makeSequentialState(),
          ),
        );
      }
    } finally {
      await f.close();
    }
  }
});

test("bulk reads capture one fixed clock timestamp per operation", async () => {
  const f = await createFixture([
    { id: "work-1", lease: { session: "s1", ttlMs: 5 } },
    { id: "work-2", lease: { session: "s2", ttlMs: 5 } },
    { id: "work-3", lease: { session: "s3", ttlMs: 5 } },
  ]);
  try {
    let ticks = 0;
    const advancingNow = () => {
      ticks += 1;
      return f.getNow() + (ticks > 1 ? 100 : 0);
    };
    const ready = f.call(
      "issue.ready",
      { limit: 20 },
      f.makeState(advancingNow),
    ) as { items: { id: string }[] };
    expect(ready.items).toEqual([]);
    expect(ticks).toBe(1);

    ticks = 0;
    const board = f.call(
      "issue.board",
      { limit: 20 },
      f.makeState(advancingNow),
    ) as { items: { id: string; leaseState: string }[] };
    expect(board.items.map((r) => r.leaseState)).toEqual([
      "live",
      "live",
      "live",
    ]);
    expect(ticks).toBe(1);
  } finally {
    await f.close();
  }
});

test("writes keep transactional lease checks after concurrent lease changes", async () => {
  const f = await createFixture([
    { id: "work-1", lease: { session: "holder-a", ttlMs: 60_000 } },
    { id: "work-2" },
  ]);
  try {
    const before = f.call("issue.ready", { limit: 20 }) as {
      items: { id: string }[];
    };
    expect(before.items.map((i) => i.id)).toEqual(["work-2"]);

    const concurrent = f.owner.acquire(
      namespace,
      "issue:work-2",
      holderFor("holder-b"),
      60_000,
      "concurrent-b",
    );
    expect(concurrent.generation).toBe(1);

    const after = f.call("issue.ready", { limit: 20 }) as {
      items: { id: string }[];
    };
    expect(after.items).toEqual([]);

    const contender = createStateClient({
      owner: f.owner,
      namespace,
      context: {
        variant: "leased",
        leaseMode: "acquire",
        actor,
        session: { id: "holder-c", device: "test-device" },
        project: { id: "bulk-test" },
      },
      write: true,
      requestId: "claim-c",
    });
    expect(() =>
      operations["issue.claim"]!({
        input: { id: "work-2" },
        services: { state: contender, crypto: cryptoService },
      }),
    ).toThrow(/LEASE_HELD|held/i);
  } finally {
    await f.close();
  }
});

test("StateOwner.leases returns ordered, namespace-scoped, prefix-filtered leases", async () => {
  const f = await createFixture([
    { id: "work-2", lease: { session: "s2", ttlMs: 60_000 } },
    { id: "work-1", lease: { session: "s1", ttlMs: -5 } },
  ]);
  try {
    f.owner.acquire(
      namespace,
      "attempt:work-1:attempt-1",
      holderFor("att"),
      60_000,
      "seed-att",
    );
    f.owner.acquire(
      "other/ns",
      "issue:work-9",
      holderFor("other"),
      60_000,
      "seed-other",
    );
    expect(f.owner.leases(namespace, "issue:").map((l) => l.subject)).toEqual([
      "issue:work-1",
      "issue:work-2",
    ]);
    expect(f.owner.leases(namespace).map((l) => l.subject)).toEqual([
      "attempt:work-1:attempt-1",
      "issue:work-1",
      "issue:work-2",
    ]);
    expect(f.owner.leases("other/ns", "issue:").map((l) => l.subject)).toEqual([
      "issue:work-9",
    ]);
    expect(() => f.owner.leases("", "issue:")).toThrow();
  } finally {
    await f.close();
  }
});

test("advisoryLeasesReader flags malformed leases and falls back to per-subject validation on bulk read errors", async () => {
  const f = await createFixture([
    { id: "work-1", lease: { session: "s1", ttlMs: 60_000 } },
    { id: "work-2", lease: { session: "s2", ttlMs: 60_000 } },
  ]);
  try {
    const base = f.makeState();
    const badLease = {
      ...base.lease("issue:work-2")!,
      expiresAt: "not-a-timestamp",
    };
    let unavailableCalls = 0;
    const wrappedMalformed = {
      ...base,
      lease: advisoryLeaseReader(
        (subject) =>
          subject === "issue:work-2" ? badLease : base.lease(subject),
        () => {
          unavailableCalls += 1;
        },
      ),
      leases: advisoryLeasesReader(
        (prefix) =>
          (base.leases?.(prefix) ?? []).map((row) =>
            row.subject === "issue:work-2" ? badLease : row,
          ),
        () => {
          unavailableCalls += 1;
        },
      ),
    };
    const listedMalformed = f.call(
      "issue.list",
      { limit: 20 },
      wrappedMalformed,
    ) as { items: { id: string; lease?: unknown }[] };
    expect(unavailableCalls).toBe(1);
    expect(
      listedMalformed.items.find((i) => i.id === "work-1")?.lease,
    ).toBeDefined();
    expect(
      listedMalformed.items.find((i) => i.id === "work-2")?.lease,
    ).toBeUndefined();

    unavailableCalls = 0;
    const wrappedThrowing = {
      ...base,
      lease: advisoryLeaseReader(
        (subject) => {
          if (subject === "issue:work-2") throw new Error("corrupt json");
          return base.lease(subject);
        },
        () => {
          unavailableCalls += 1;
        },
      ),
      leases: advisoryLeasesReader(
        () => {
          throw new Error("corrupt json");
        },
        () => {
          unavailableCalls += 1;
        },
      ),
    };
    const listedFallback = f.call(
      "issue.list",
      { limit: 20 },
      wrappedThrowing,
    ) as { items: { id: string; lease?: unknown }[] };
    expect(unavailableCalls).toBeGreaterThanOrEqual(2);
    expect(
      listedFallback.items.find((i) => i.id === "work-1")?.lease,
    ).toBeDefined();
    expect(
      listedFallback.items.find((i) => i.id === "work-2")?.lease,
    ).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("StateOwner.leases rejects stored rows whose body subject disagrees with the row subject", async () => {
  for (const mismatchedSubject of ["other:work-9", "issue:work-2"]) {
    const f = await createFixture([
      { id: "work-1", lease: { session: "s1", ttlMs: 60_000 } },
      { id: "work-2", lease: { session: "s2", ttlMs: 60_000 } },
    ]);
    try {
      const original = f.owner.lease(namespace, "issue:work-1")!;
      f.db.run(
        "UPDATE state_leases SET body=? WHERE namespace=? AND subject=?",
        [
          JSON.stringify({ ...original, subject: mismatchedSubject }),
          namespace,
          "issue:work-1",
        ],
      );
      expect(() => f.owner.leases(namespace, "issue:")).toThrow(
        /subject mismatch/i,
      );

      let unavailableCalls = 0;
      const base = f.makeState();
      const wrapped = {
        ...base,
        lease: advisoryLeaseReader(
          (subject) => base.lease(subject),
          () => {
            unavailableCalls += 1;
          },
        ),
        leases: advisoryLeasesReader(
          (prefix) => base.leases?.(prefix) ?? [],
          () => {
            unavailableCalls += 1;
          },
        ),
      };
      const listed = f.call("issue.list", { limit: 20 }, wrapped) as {
        items: { id: string; lease?: unknown }[];
      };
      expect(unavailableCalls).toBeGreaterThanOrEqual(2);
      expect(
        listed.items.find((i) => i.id === "work-1")?.lease,
      ).toBeUndefined();
      expect(listed.items.find((i) => i.id === "work-2")?.lease).toBeDefined();
    } finally {
      await f.close();
    }
  }
});
