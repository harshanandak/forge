import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writableStore } from "../../cloud/src/store.ts";
import {
  blockedV3Issues,
  issueReadIndexCacheStats,
  listMcpV3Issues,
  listV3Issues,
  readyV3Issues,
  staleV3Issues,
} from "../../cloud/src/v3-reads.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import {
  provisionV3,
  recoverV3,
  releaseV3ImageMemory,
  type V3Image,
} from "../../cloud/src/v3-store.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import { newKey, recovered } from "./v3-project.fixture.ts";

function createTestSql(path: string): {
  db: SqlDatabase;
  close: () => void;
} {
  const raw = new Database(path);
  const { storage } = browserStorage(raw);
  const store = writableStore(storage);
  return {
    db: store,
    close: () => raw.close(),
  };
}

function cloneImage(image: V3Image): V3Image {
  const entries = Object.fromEntries(
    Object.entries(image.entries).map(([k, v]) => [k, new Map(v)]),
  ) as V3Image["entries"];
  const values = new Map(image.values);
  const copy: V3Image = {
    ...image,
    root: { ...image.root },
    entries,
    values,
    staged: [...image.staged],
    changed: new Set(image.changed),
    load: (collection, key) => values.get(`${collection}:${key}`)?.value,
  };
  return copy;
}

function syntheticIssueImage(count: number, now: number) {
  const { db, close } = createTestSql(":memory:");
  const record = new Map<string, Record<string, unknown>>();
  const lease = new Map<string, Record<string, unknown>>();
  const values = new Map<string, { slot: unknown; value: unknown }>();
  for (let i = 1; i <= count; i++) {
    const key = `r${i}`;
    const id = `work-${i}`;
    const open = i % 3 !== 0;
    const updatedAt = new Date(now - Math.floor(i / 2) * 1000).toISOString();
    const val: Record<string, unknown> = {
      id,
      title: `Task ${i}`,
      status: open ? "open" : "closed",
      kind: i % 4 === 0 ? "bug" : "task",
      ...(i > 5 && i % 7 === 0 ? { parent: "work-1" } : {}),
      labels: i % 5 === 0 ? ["area:cloud", "p1"] : ["area:core"],
      createdAt: updatedAt,
      dependsOn: open && i > 6 && i % 6 === 1 ? [`work-${i - 3}`] : [],
    };
    const slot = { revision: 1, updatedAt, length: JSON.stringify(val).length };
    record.set(key, slot);
    values.set(`record:${key}`, { slot, value: val });
    if (open && i % 8 === 0) {
      const lkey = `issue:${id}`;
      const lval = {
        subject: lkey,
        generation: 1,
        holder: {
          actor: { kind: "agent", id: "worker" },
          session: { id: "s1", device: "d1" },
        },
        expiresAt: new Date(
          i % 16 === 0 ? now + 60_000 : now - 60_000,
        ).toISOString(),
      };
      const lslot = {
        revision: 1,
        updatedAt,
        length: JSON.stringify(lval).length,
      };
      lease.set(lkey, lslot);
      values.set(`lease:${lkey}`, { slot: lslot, value: lval });
    }
  }
  const image = {
    root: {
      bytes: {},
      coveredHead: count,
      pages: [],
      incarnation: "inc-1",
      restoreEpoch: "ep-1",
    },
    entries: {
      record,
      lease,
      comment: new Map(),
      link: new Map(),
      outcome: new Map(),
      memory: new Map(),
      control: new Map(),
      block: new Map(),
      issuehead: new Map(),
      evidence: new Map(),
      witness: new Map(),
    },
    values,
    usage: { total: 0 },
    bucketUsage: [],
    transcriptPages: 576,
    bucketFillBytes: 131_072,
    touchedBuckets: new Set(),
    recordFloor: count,
    head: count,
    eventWatermark: count,
    tailBytes: 0,
    stale: false,
    staged: [],
    changed: new Set(),
    load: (collection: string, key: string) =>
      values.get(`${collection}:${key}`)?.value,
  } as unknown as V3Image;
  return { db, image, close };
}

test("indexed issue reads match uncached reads across orders, cursors, filters, and modes", () => {
  const now = 1_800_000_000_000;
  const fx = syntheticIssueImage(60, now);
  try {
    const uncached = cloneImage(fx.image);
    uncached.stale = true;
    const cases: readonly {
      name: string;
      run: (image: V3Image) => unknown;
    }[] = [
      {
        name: "default list",
        run: (img) => listV3Issues(fx.db, img, { limit: 12 }, now, "work"),
      },
      {
        name: "updated order",
        run: (img) =>
          listV3Issues(
            fx.db,
            img,
            { order: "updated", limit: 10 },
            now,
            "work",
          ),
      },
      {
        name: "id order with labels and parent",
        run: (img) =>
          listV3Issues(
            fx.db,
            img,
            { order: "id", parent: "work-1", limit: 10 },
            now,
            "work",
          ),
      },
      {
        name: "mcp list",
        run: (img) => listMcpV3Issues(fx.db, img, { limit: 15 }, now, "work"),
      },
      {
        name: "ready",
        run: (img) => readyV3Issues(fx.db, img, { limit: 15 }, now, "work"),
      },
      {
        name: "blocked",
        run: (img) => blockedV3Issues(fx.db, img, { limit: 15 }, now, "work"),
      },
      {
        name: "stale",
        run: (img) => staleV3Issues(fx.db, img, { limit: 15 }, now, "work"),
      },
    ];
    for (const entry of cases) {
      const first = entry.run(fx.image);
      const second = entry.run(fx.image);
      const baseline = entry.run(uncached);
      expect(first, entry.name).toEqual(baseline);
      expect(second, entry.name).toEqual(baseline);
    }
    expect(
      listV3Issues(
        fx.db,
        fx.image,
        { order: "updated", limit: 3 },
        now,
        "work",
      ).items.map((item) => item.id),
    ).toEqual(["work-1", "work-3", "work-2"]);
    const page1 = listV3Issues(
      fx.db,
      fx.image,
      { order: "updated", limit: 7 },
      now,
      "work",
    );
    expect(page1.next).toBeDefined();
    expect(
      listV3Issues(
        fx.db,
        fx.image,
        { order: "updated", limit: 7, after: page1.next },
        now,
        "work",
      ),
    ).toEqual(
      listV3Issues(
        fx.db,
        uncached,
        { order: "updated", limit: 7, after: page1.next },
        now,
        "work",
      ),
    );
    const idPage1 = listV3Issues(
      fx.db,
      fx.image,
      { order: "id", limit: 7 },
      now,
      "work",
    );
    expect(
      listV3Issues(
        fx.db,
        fx.image,
        { order: "id", limit: 7, after: idPage1.next },
        now,
        "work",
      ),
    ).toEqual(
      listV3Issues(
        fx.db,
        uncached,
        { order: "id", limit: 7, after: idPage1.next },
        now,
        "work",
      ),
    );
  } finally {
    fx.close();
  }
}, 30_000);
test("corrupt updatedAt on a filtered-out row does not change refusal parity", () => {
  const now = 1_800_000_000_000;
  const fx = syntheticIssueImage(10, now);
  try {
    const slot = fx.image.entries.record.get("r3") as unknown as {
      updatedAt: string;
    };
    slot.updatedAt = "not-a-timestamp";
    const uncached = cloneImage(fx.image);
    uncached.stale = true;
    expect(
      listV3Issues(
        fx.db,
        fx.image,
        { order: "updated", status: "open", limit: 10 },
        now,
        "work",
      ),
    ).toEqual(
      listV3Issues(
        fx.db,
        uncached,
        { order: "updated", status: "open", limit: 10 },
        now,
        "work",
      ),
    );
    expect(() =>
      listV3Issues(
        fx.db,
        fx.image,
        { order: "updated", status: "closed", limit: 10 },
        now,
        "work",
      ),
    ).toThrow();
  } finally {
    fx.close();
  }
}, 30_000);

test("rolled-back write, stale image, restore, and releaseV3ImageMemory never serve stale issue index entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-v3-idx-rollback-"));
  const dbPath = join(dir, "cloud.sqlite");
  const seal = sealOf({ V3_SEAL_KEY: newKey() }, "project-idx-rollback");
  const verify = {
    admit: () => {
      throw new Error("unexpected lease admission");
    },
    sealed: () => {},
  };
  const actor = { kind: "agent" as const, id: "tester" };
  const conn = createTestSql(dbPath);
  try {
    const now = 1_800_000_000_000;
    provisionV3(conn.db, seal, false, verify);
    const image = recovered(conn.db, seal);
    const hostAt = (time: number) => ({
      project: "a",
      device: "laptop",
      prefix: "work",
      principal: ["token", "token-id", "laptop"] as ["token", string, string],
      expiresAt: time + 3_600_000,
      now: time,
    });
    expect(
      commandV3(
        conn.db,
        seal,
        image,
        JSON.stringify({
          op: "issue.create",
          requestId: "rb-1",
          input: { title: "Committed issue" },
          context: { actor },
        }),
        hostAt(now),
      ).status,
    ).toBe(200);
    expect(
      listV3Issues(
        conn.db,
        image,
        { order: "updated", limit: 10 },
        now + 20,
        "work",
      ).items.map((item) => item.id),
    ).toEqual(["work-1"]);

    const failingDb: SqlDatabase = {
      ...conn.db,
      transaction: <T>(fn: () => T) =>
        conn.db.transaction(() => {
          return fn();
        }),
      run: (sql, params) => {
        if (sql.includes("cloud_v3_commits"))
          throw new Error("simulated commit rollback");
        return conn.db.run(sql, params);
      },
    };
    expect(() =>
      commandV3(
        failingDb,
        seal,
        image,
        JSON.stringify({
          op: "issue.create",
          requestId: "rb-3",
          input: { title: "Rolled back issue" },
          context: { actor },
        }),
        hostAt(now + 30),
      ),
    ).toThrow("simulated commit rollback");
    expect(image.stale).toBe(true);
    expect(
      listV3Issues(
        conn.db,
        image,
        { order: "updated", limit: 10 },
        now + 40,
        "work",
      ).items.map((item) => item.id),
    ).toEqual(["work-1"]);

    const afterRollback = recoverV3(conn.db, seal, verify);
    expect(
      listV3Issues(
        conn.db,
        afterRollback,
        { order: "updated", limit: 10 },
        now + 50,
        "work",
      ).items.map((item) => item.id),
    ).toEqual(["work-1"]);
    Object.assign(afterRollback, { root: { ...afterRollback.root } });
    expect(
      listV3Issues(conn.db, afterRollback, {}, now, "work").items,
    ).toHaveLength(1);
    releaseV3ImageMemory(afterRollback);
    expect(
      listV3Issues(
        conn.db,
        afterRollback,
        { order: "updated", limit: 10 },
        now + 60,
        "work",
      ).items,
    ).toEqual([]);
  } finally {
    conn.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("multi-project worker cache enforces the 8 MiB issue index budget, keeps one oversized index and preserves exact reads on eviction", () => {
  const now = 1_800_000_000_000;
  const issueProjects: ReturnType<typeof syntheticIssueImage>[] = [];
  try {
    for (let i = 0; i < 12; i++) {
      const fx = syntheticIssueImage(2000, now + i * 1000);
      issueProjects.push(fx);
      const res = listV3Issues(
        fx.db,
        fx.image,
        { order: "updated", limit: 5 },
        now + i * 1000,
        "work",
      );
      expect(res.items).toHaveLength(5);
    }
    const issueStats = issueReadIndexCacheStats();
    expect(issueStats.budgetBytes).toBe(8388608);
    expect(issueStats.bytes).toBeLessThanOrEqual(issueStats.budgetBytes);
    expect(issueStats.count).toBeLessThan(issueProjects.length);
    const large = syntheticIssueImage(20000, now);
    issueProjects.push(large);
    expect(
      listV3Issues(
        large.db,
        large.image,
        { order: "id", limit: 1 },
        now,
        "work",
      ).items[0]?.id,
    ).toBe("work-1");
    const oversized = issueReadIndexCacheStats();
    expect(oversized.count).toBe(1);
    expect(oversized.bytes).toBeGreaterThan(oversized.budgetBytes);
    const firstIssue = issueProjects[0]!;
    const uncachedIssue = cloneImage(firstIssue.image);
    uncachedIssue.stale = true;
    expect(
      listV3Issues(
        firstIssue.db,
        firstIssue.image,
        { order: "updated", limit: 10 },
        now,
        "work",
      ),
    ).toEqual(
      listV3Issues(
        firstIssue.db,
        uncachedIssue,
        { order: "updated", limit: 10 },
        now,
        "work",
      ),
    );
    const recovered = issueReadIndexCacheStats();
    expect(recovered.count).toBe(1);
    expect(recovered.bytes).toBeLessThanOrEqual(recovered.budgetBytes);
  } finally {
    for (const fx of issueProjects) fx.close();
  }
}, 60_000);

test("issue read index never caches leases and reflects lease expiry and acquisition immediately", () => {
  const now = 1800000000000;
  const fx = syntheticIssueImage(16, now);
  try {
    const ready = (at: number) =>
      readyV3Issues(fx.db, fx.image, { limit: 20 }, at, "work").items.map(
        (item) => item.id,
      );
    expect(ready(now)).not.toContain("work-16");
    expect(ready(now + 61000)).toContain("work-16");
    const key = "issue:work-16";
    const slot = fx.image.entries.lease.get(key)!;
    fx.image.entries.lease.delete(key);
    expect(ready(now)).toContain("work-16");
    fx.image.entries.lease.set(key, slot);
    expect(ready(now)).not.toContain("work-16");
  } finally {
    fx.close();
  }
}, 30000);
