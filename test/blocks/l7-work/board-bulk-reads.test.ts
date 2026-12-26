import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { createStateClient } from "../../../src/assembly/state-client.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import type { SqlDatabase, SqlValue } from "../../../src/ports/store.ts";

setDefaultTimeout(30_000);

type Handler = (call: {
  input: Record<string, unknown>;
  config?: unknown;
  services: unknown;
}) => unknown;

const namespace = "forge/work";
const actor = { kind: "agent" as const, id: "board-bulk-test" };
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
    transaction: <T>(fn: () => T) => raw.transaction(fn),
  };
}

async function seedStore() {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const queries: QueryLog[] = [];
  let now = Date.parse("2026-12-26T00:00:00.000Z");
  const owner = new StateOwner(wrapDb(opened.handle.value, queries), {
    now: () => now,
  });
  owner.initialize();
  const holder = {
    actor,
    session: { id: "s1", device: "test-device" },
  };
  const issueEntries = [];
  for (let i = 1; i <= 40; i++) {
    issueEntries.push({
      key: `issue:work-${i}`,
      expectRevision: 0,
      value: {
        id: `work-${i}`,
        title: `Issue ${i}`,
        kind: i <= 3 ? "epic" : "task",
        status: i > 35 ? "closed" : "open",
        labels: [],
        dependsOn: i > 5 && i <= 10 ? [`work-${i - 5}`] : [],
        ...(i > 3 && i <= 30 ? { parent: `work-${((i - 1) % 3) + 1}` } : {}),
        createdAt: new Date(now - (40 - i) * 1000).toISOString(),
      },
    });
  }
  owner.putMany(namespace, issueEntries, actor);
  for (let i = 1; i <= 25; i++) {
    now += 1000;
    owner.acquire(namespace, `issue:work-${i}`, holder, 60_000, `c-${i}`);
  }
  owner.putMany(
    namespace,
    [
      {
        key: "comment:work-2:1",
        expectRevision: 0,
        value: {
          id: "work-2",
          body: "first",
          checkpoint: {
            step: "pushed",
            branch: "b2",
            worktree: ".",
            pr: "https://github.com/harshanandak/forge/pull/2",
            next: "review",
          },
        },
      },
      {
        key: "comment:work-2:2",
        expectRevision: 0,
        value: { id: "work-2", body: "second" },
      },
      {
        key: "comment:work-2:10",
        expectRevision: 0,
        value: { id: "work-2", body: "tenth" },
      },
      {
        key: "link:work-3:1",
        expectRevision: 0,
        value: {
          id: "work-3",
          relation: "delivers",
          url: "https://github.com/harshanandak/forge/pull/3",
        },
      },
    ],
    actor,
  );
  const client = createStateClient({
    owner,
    namespace,
    context: {
      variant: "project",
      actor,
      project: { id: "proj", root: "proj" },
    },
    write: false,
    requestId: "r1",
  });
  const fixedNow = now + 5000;
  const fixedClient = { ...client, now: () => fixedNow };
  return {
    owner,
    queries,
    fixedClient,
    close: () => opened.handle.close(),
  };
}

test("issue.board uses bulk prefix and history queries and matches sequential fallback", async () => {
  const fx = await seedStore();
  try {
    fx.queries.length = 0;
    const bulk = operations["issue.board"]!({
      input: { limit: 100 },
      services: { state: fx.fixedClient, crypto: cryptoService },
    });
    const bulkQueries = fx.queries.length;
    expect(bulkQueries).toBeLessThanOrEqual(8);

    const sequentialClient = {
      ...fx.fixedClient,
      listPrefixes: undefined,
      latestNumbered: undefined,
      latestHistory: undefined,
    };
    fx.queries.length = 0;
    const sequential = operations["issue.board"]!({
      input: { limit: 100 },
      services: { state: sequentialClient, crypto: cryptoService },
    });
    expect(fx.queries.length).toBeGreaterThan(100);
    expect(bulk).toEqual(sequential);
  } finally {
    await fx.close();
  }
});

test("issue.tree uses one bulk lease query instead of per-node lease lookups", async () => {
  const fx = await seedStore();
  try {
    fx.queries.length = 0;
    const bulk = operations["issue.tree"]!({
      input: { limit: 100 },
      services: { state: fx.fixedClient, crypto: cryptoService },
    });
    const pointLeases = fx.queries.filter(
      (q) => q.sql.includes("state_leases") && q.sql.includes("subject=?"),
    );
    expect(pointLeases).toHaveLength(0);
    expect(
      fx.queries.filter((q) => q.sql.includes("state_leases")),
    ).toHaveLength(1);

    const sequentialClient = { ...fx.fixedClient, leases: undefined };
    const sequential = operations["issue.tree"]!({
      input: { limit: 100 },
      services: { state: sequentialClient, crypto: cryptoService },
    });
    expect(bulk).toEqual(sequential);
  } finally {
    await fx.close();
  }
});

test("issue.board stops building rows once the byte budget is exceeded", () => {
  const now = Date.parse("2026-12-26T00:00:00.000Z");
  const stamp = (offset = 0) => new Date(now + offset).toISOString();
  const holder = {
    actor,
    session: { id: "s1", device: "dev" },
  };
  const issues = Array.from({ length: 120 }, (_, i) => ({
    key: `issue:work-${i + 1}`,
    revision: 1,
    updatedAt: stamp(-i * 1000),
    value: {
      id: `work-${i + 1}`,
      title: "界".repeat(150),
      labels: [],
      status: "open",
      dependsOn: Array.from({ length: 25 }, (_, n) => `work-${121 + n}`),
    },
  }));
  const deps = Array.from({ length: 25 }, (_, n) => ({
    key: `issue:work-${121 + n}`,
    revision: 1,
    updatedAt: stamp(-1000000 - n),
    value: {
      id: `work-${121 + n}`,
      title: `Dep ${n}`,
      labels: [],
      status: "open",
      dependsOn: [],
    },
  }));
  const all = [...issues, ...deps];
  let commentLists = 0;
  let linkLists = 0;
  const state = {
    now: () => now,
    get: (k: string) => all.find((r) => r.key === k),
    put: () => {
      throw new Error("Board attempted a write");
    },
    putMany: () => {
      throw new Error("Board attempted a write");
    },
    list: (prefix: string) => {
      if (prefix.startsWith("comment:")) commentLists++;
      if (prefix.startsWith("link:")) linkLists++;
      return all.filter((r) => r.key.startsWith(prefix));
    },
    acquire: () => {
      throw new Error("Board attempted a write");
    },
    lease: (subject: string) => ({
      subject,
      generation: 1,
      holder,
      expiresAt: stamp(60_000),
    }),
    maxNumber: () => 0,
    history: () => [],
  };
  const page = operations["issue.board"]!({
    input: { limit: 120 },
    services: { state, crypto: cryptoService },
  }) as { items: unknown[]; truncated: boolean };
  expect(page.truncated).toBe(true);
  expect(page.items.length).toBeLessThan(120);
  expect(commentLists).toBe(page.items.length + 1);
  expect(linkLists).toBe(page.items.length + 1);
});

test("StateOwner.latestNumbered orders numerically and ignores non-canonical suffixes", async () => {
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    const owner = new StateOwner(opened.handle.value, { now: () => 10_000 });
    owner.initialize();
    owner.putMany(
      namespace,
      [
        { key: "comment:work-1:2", expectRevision: 0, value: { n: 2 } },
        { key: "comment:work-1:10", expectRevision: 0, value: { n: 10 } },
        { key: "comment:work-1:099", expectRevision: 0, value: { n: 99 } },
        { key: "comment:work-1:foo500", expectRevision: 0, value: { n: 500 } },
        { key: "comment:work-2:0", expectRevision: 0, value: { n: 0 } },
      ],
      actor,
    );
    const found = owner.latestNumbered(namespace, [
      "comment:work-1:",
      "comment:work-2:",
      "comment:work-3:",
    ]);
    expect(found.get("comment:work-1:")?.key).toBe("comment:work-1:10");
    expect(found.get("comment:work-2:")?.key).toBe("comment:work-2:0");
    expect(found.has("comment:work-3:")).toBe(false);
  } finally {
    await opened.handle.close();
  }
});
