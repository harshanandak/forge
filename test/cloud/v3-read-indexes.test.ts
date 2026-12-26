import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writableStore } from "../../cloud/src/store.ts";
import {
  listV3Decisions,
  listV3Notes,
  searchV3Notes,
} from "../../cloud/src/v3-memory-reads.ts";
import {
  blockedV3Issues,
  listMcpV3Issues,
  listV3Issues,
  readyV3Issues,
  staleV3Issues,
} from "../../cloud/src/v3-reads.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import {
  provisionV3,
  recoverV3,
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
      dependsOn: open && i > 6 && i % 6 === 0 ? [`work-${i - 3}`] : [],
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
      head: new Map(),
      meta: new Map(),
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

function syntheticMemoryImage(noteCount: number, decisionCount: number) {
  const { db, close } = createTestSql(":memory:");
  const memory = new Map<string, Record<string, unknown>>();
  const values = new Map<string, { slot: unknown; value: unknown }>();
  const base = 1_800_000_000_000;
  for (let i = 1; i <= noteCount; i++) {
    const key = `note-${i}`;
    const ts = new Date(base - i * 1000).toISOString();
    const extra =
      i === 7
        ? " café 😀 ci"
        : i === 19
          ? " quantum_flux_capacitor"
          : i === 29
            ? " quantum_flux_capacitor sqlite"
            : "";
    const val = {
      id: key,
      kind: i % 5 === 0 ? "brainstorm" : "note",
      text: `Note ${i} about ${i % 2 === 0 ? "sqlite wal" : "cloud routing"}${extra}`,
      scope: i % 3 === 0 ? "forge" : "general",
      tags: i % 4 === 0 ? ["perf", "cloud"] : ["fact"],
      links: [],
      createdAt: ts,
      updatedAt: ts,
    };
    const slot = {
      revision: 1,
      updatedAt: ts,
      length: JSON.stringify(val).length,
    };
    memory.set(key, slot);
    values.set(`memory:${key}`, { slot, value: val });
  }
  for (let i = 1; i <= decisionCount; i++) {
    const key = `decision-${i}`;
    const ts = new Date(base - i * 1000).toISOString();
    const val = {
      id: `ADR-${String(i).padStart(3, "0")}`,
      number: i,
      revision: 1,
      title: `Decision ${i}`,
      text: `Architectural choice ${i}`,
      status: i % 2 === 0 ? "adopted" : "proposed",
      proposedAt: ts,
      updatedAt: ts,
    };
    const slot = {
      revision: 1,
      updatedAt: ts,
      length: JSON.stringify(val).length,
    };
    memory.set(key, slot);
    values.set(`memory:${key}`, { slot, value: val });
  }
  const image = {
    root: {
      bytes: {},
      coveredHead: noteCount + decisionCount,
      pages: [],
      incarnation: "inc-1",
      restoreEpoch: "ep-1",
    },
    entries: {
      record: new Map(),
      lease: new Map(),
      comment: new Map(),
      link: new Map(),
      outcome: new Map(),
      memory,
      control: new Map(),
      block: new Map(),
      head: new Map(),
      meta: new Map(),
    },
    values,
    usage: { total: 0 },
    bucketUsage: [],
    transcriptPages: 576,
    bucketFillBytes: 131_072,
    touchedBuckets: new Set(),
    recordFloor: 0,
    head: noteCount + decisionCount,
    eventWatermark: noteCount + decisionCount,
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

test("indexed memory search, note list, and decision list match uncached reads", () => {
  const fx = syntheticMemoryImage(60, 40);
  try {
    const uncached = cloneImage(fx.image);
    uncached.stale = true;
    const queries = [
      { query: "quantum_flux_capacitor", limit: 10 },
      { query: "quantum_flux_capacitor sqlite", limit: 10 },
      { query: "café", limit: 10 },
      { query: "ci", limit: 10 },
      { query: "sqlite wal", scope: "forge", tag: "perf", limit: 5 },
      { query: "a", limit: 10 },
      { query: "nonexistent_token_xyz", limit: 10 },
    ];
    for (const input of queries) {
      const first = searchV3Notes(fx.db, fx.image, input);
      const second = searchV3Notes(fx.db, fx.image, input);
      const baseline = searchV3Notes(fx.db, uncached, input);
      expect(first).toEqual(baseline);
      expect(second).toEqual(baseline);
    }
    const notes1 = listV3Notes(fx.db, fx.image, {
      limit: 8,
      scope: "forge",
    });
    expect(notes1).toEqual(
      listV3Notes(fx.db, uncached, { limit: 8, scope: "forge" }),
    );
    expect(
      listV3Notes(fx.db, fx.image, {
        limit: 8,
        scope: "forge",
        after: notes1.next,
      }),
    ).toEqual(
      listV3Notes(fx.db, uncached, {
        limit: 8,
        scope: "forge",
        after: notes1.next,
      }),
    );
    for (const order of ["oldest", "newest"] as const) {
      const d1 = listV3Decisions(fx.db, fx.image, {
        order,
        status: "adopted",
        limit: 5,
      });
      expect(d1).toEqual(
        listV3Decisions(fx.db, uncached, {
          order,
          status: "adopted",
          limit: 5,
        }),
      );
      expect(
        listV3Decisions(fx.db, fx.image, {
          order,
          status: "adopted",
          limit: 5,
          after: d1.next,
        }),
      ).toEqual(
        listV3Decisions(fx.db, uncached, {
          order,
          status: "adopted",
          limit: 5,
          after: d1.next,
        }),
      );
    }
  } finally {
    fx.close();
  }
}, 30_000);

test("read indexes invalidate on write, restore, stale image, and second-connection commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-v3-idx-inval-"));
  const dbPath = join(dir, "cloud.sqlite");
  const seal = sealOf({ V3_SEAL_KEY: newKey() }, "project-idx-test");
  const verify = {
    admit: () => {
      throw new Error("unexpected lease admission");
    },
    sealed: () => {},
  };
  const actor = { kind: "agent" as const, id: "tester" };
  const conn1 = createTestSql(dbPath);
  const conn2 = createTestSql(dbPath);
  try {
    const now = 1_800_000_000_000;
    provisionV3(conn1.db, seal, false, verify);
    const image1 = recovered(conn1.db, seal);
    expect(
      listV3Issues(
        conn1.db,
        image1,
        { order: "updated", limit: 10 },
        now,
        "work",
      ).items,
    ).toEqual([]);
    expect(
      searchV3Notes(conn1.db, image1, { query: "fresh_note", limit: 10 }).hits,
    ).toEqual([]);

    const ts1 = now;
    const hostAt = (time: number) => ({
      project: "a",
      device: "laptop",
      prefix: "work",
      principal: ["token", "token-id", "laptop"] as ["token", string, string],
      expiresAt: time + 3_600_000,
      now: time,
    });
    const send = (
      db: SqlDatabase,
      image: V3Image,
      op: string,
      requestId: string,
      input: unknown,
      time: number,
    ) => {
      const reply = commandV3(
        db,
        seal,
        image,
        JSON.stringify({ op, requestId, input, context: { actor } }),
        hostAt(time),
      );
      expect(reply.status).toBe(200);
    };

    send(conn1.db, image1, "issue.create", "req-1", { title: "First" }, ts1);
    send(
      conn1.db,
      image1,
      "memory.add",
      "req-2",
      { text: "Contains fresh_note alpha", tags: ["fact"] },
      ts1 + 10,
    );
    expect(
      listV3Issues(
        conn1.db,
        image1,
        { order: "updated", limit: 10 },
        ts1,
        "work",
      ).items.map((item) => item.id),
    ).toEqual(["work-1"]);
    expect(
      searchV3Notes(conn1.db, image1, {
        query: "fresh_note",
        limit: 10,
      }).hits.map((hit) => hit.id),
    ).toEqual(["note-1"]);

    const image2 = recoverV3(conn2.db, seal, verify);
    const ts2 = now + 1000;
    send(
      conn2.db,
      image2,
      "issue.create",
      "req-3",
      { title: "From second process" },
      ts2,
    );
    send(
      conn2.db,
      image2,
      "memory.add",
      "req-4",
      { text: "Contains fresh_note beta", tags: ["fact"] },
      ts2 + 10,
    );

    const reloaded = recoverV3(conn1.db, seal, verify);
    expect(
      listV3Issues(
        conn1.db,
        reloaded,
        { order: "updated", limit: 10 },
        now + 2000,
        "work",
      ).items.map((item) => item.id),
    ).toEqual(["work-2", "work-1"]);
    expect(
      searchV3Notes(conn1.db, reloaded, {
        query: "fresh_note",
        limit: 10,
      }).hits.map((hit) => hit.id),
    ).toEqual(["note-2", "note-1"]);

    const restored = cloneImage(image1);
    restored.entries.record.delete("r1");
    restored.values.delete("record:r1");
    restored.entries.memory.delete("note-1");
    restored.values.delete("memory:note-1");
    expect(
      listV3Issues(
        conn1.db,
        restored,
        { order: "updated", limit: 10 },
        now + 2000,
        "work",
      ).items,
    ).toEqual([]);
    expect(
      searchV3Notes(conn1.db, restored, { query: "fresh_note", limit: 10 })
        .hits,
    ).toEqual([]);
  } finally {
    conn1.close();
    conn2.close();
    rmSync(dir, { recursive: true, force: true });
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
