import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writableStore } from "../../cloud/src/store.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import {
  listV3Decisions,
  listV3Notes,
} from "../../cloud/src/v3-memory-reads.ts";
import {
  canUseReadCache,
  createBoundedImageCache,
  dropV3ReadCaches,
  readStampOf,
  sameReadStamp,
} from "../../cloud/src/v3-read-cache.ts";
import { commentsV3, linksV3 } from "../../cloud/src/v3-reads.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import {
  provisionV3,
  recoverV3,
  releaseV3ImageMemory,
  type V3Image,
} from "../../cloud/src/v3-store.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import { newKey, recovered } from "./v3-project.fixture.ts";

function createTestSql(path: string): {
  db: SqlDatabase;
  close: () => void;
} {
  const raw = new Database(path);
  const { storage } = browserStorage(raw);
  return {
    db: writableStore(storage),
    close: () => raw.close(),
  };
}

function cloneImage(image: V3Image): V3Image {
  const entries = Object.fromEntries(
    Object.entries(image.entries).map(([k, v]) => [k, new Map(v)]),
  ) as V3Image["entries"];
  const values = new Map(image.values);
  return {
    ...image,
    root: { ...image.root },
    entries,
    values,
    staged: [...image.staged],
    changed: new Set(image.changed),
    load: (collection, key) => values.get(`${collection}:${key}`)?.value,
  };
}

function baseImage(
  overrides: Partial<V3Image["entries"]>,
  values: Map<string, { slot: unknown; value: unknown }>,
  head: number,
): V3Image {
  const entries = {
    record: new Map(),
    lease: new Map(),
    comment: new Map(),
    link: new Map(),
    outcome: new Map(),
    memory: new Map(),
    control: new Map(),
    block: new Map(),
    issuehead: new Map(),
    witness: new Map(),
    ...overrides,
  } as V3Image["entries"];
  return {
    root: {
      bytes: {},
      coveredHead: head,
      pages: [],
      incarnation: "inc-1",
      restoreEpoch: "ep-1",
    },
    entries,
    values,
    usage: { total: 0 },
    bucketUsage: [],
    transcriptPages: 576,
    bucketFillBytes: 131_072,
    touchedBuckets: new Set(),
    recordFloor: head,
    head,
    eventWatermark: head,
    tailBytes: 0,
    stale: false,
    staged: [],
    changed: new Set(),
    load: (collection: string, key: string) =>
      values.get(`${collection}:${key}`)?.value,
  } as unknown as V3Image;
}

function syntheticMemoryImage(
  noteCount: number,
  decisionCount: number,
  padding = "",
) {
  const { db, close } = createTestSql(":memory:");
  const memory = new Map<string, Record<string, unknown>>();
  const values = new Map<string, { slot: unknown; value: unknown }>();
  const base = 1_800_000_000_000;
  for (let i = 1; i <= noteCount; i++) {
    const key = `note-${i}`;
    const ts = new Date(base - i * 1000).toISOString();
    const val = {
      id: key,
      kind: i % 5 === 0 ? "brainstorm" : "note",
      text: `Note ${i} about ${i % 2 === 0 ? "sqlite wal" : "cloud routing"}${padding}`,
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
      text: `Architectural choice ${i}${padding}`,
      premises: [],
      assumptions: [],
      evidence: [],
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
  const image = baseImage(
    { memory: memory as V3Image["entries"]["memory"] },
    values,
    noteCount + decisionCount,
  );
  return { db, image, close };
}

function syntheticSlotImage(now: number) {
  const { db, close } = createTestSql(":memory:");
  const record = new Map<string, Record<string, unknown>>();
  const comment = new Map<string, Record<string, unknown>>();
  const link = new Map<string, Record<string, unknown>>();
  const values = new Map<string, { slot: unknown; value: unknown }>();
  const ts = new Date(now).toISOString();
  const issueVal = {
    id: "work-1",
    title: "Issue 1",
    status: "open",
    labels: [],
    createdAt: ts,
    dependsOn: [],
  };
  const issueSlot = {
    revision: 1,
    updatedAt: ts,
    length: JSON.stringify(issueVal).length,
  };
  record.set("r1", issueSlot);
  record.set("r2", issueSlot);
  values.set("record:r2", {
    slot: issueSlot,
    value: { ...issueVal, id: "work-2" },
  });
  values.set("record:r1", { slot: issueSlot, value: issueVal });
  for (let i = 1; i <= 3; i++) {
    const ckey = `c1.${i}`;
    const cval = {
      id: "work-1",
      body: `Body ${i}`,
      updatedBy: { kind: "agent", id: "tester" },
      updatedAt: ts,
    };
    const cslot = {
      revision: 1,
      updatedAt: ts,
      length: JSON.stringify(cval).length,
    };
    comment.set(ckey, cslot);
    values.set(`comment:${ckey}`, { slot: cslot, value: cval });
    const lkey = `l1.${i}`;
    const lval = {
      id: "work-1",
      relation: "related",
      url: `https://example.com/${i}`,
      updatedBy: { kind: "agent", id: "tester" },
      updatedAt: ts,
    };
    const lslot = {
      revision: 1,
      updatedAt: ts,
      length: JSON.stringify(lval).length,
    };
    link.set(lkey, lslot);
    values.set(`link:${lkey}`, { slot: lslot, value: lval });
  }
  const image = baseImage(
    {
      record: record as V3Image["entries"]["record"],
      comment: comment as V3Image["entries"]["comment"],
      link: link as V3Image["entries"]["link"],
    },
    values,
    7,
  );
  return { db, image, close };
}

test("createBoundedImageCache enforces isolate-wide byte budget via LRU eviction and retains the newest oversized entry", () => {
  const cache = createBoundedImageCache<string>(100);
  const a = baseImage({}, new Map(), 1);
  const b = baseImage({}, new Map(), 2);
  const c = baseImage({}, new Map(), 3);
  const big = baseImage({}, new Map(), 4);

  cache.set(a, "a", 40);
  cache.set(b, "b", 40);
  expect(cache.bytes()).toBe(80);
  expect(cache.count()).toBe(2);

  expect(cache.get(a)).toBe("a");
  cache.set(c, "c", 40);
  expect(cache.get(b)).toBeUndefined();
  expect(cache.get(a)).toBe("a");
  expect(cache.get(c)).toBe("c");
  expect(cache.bytes()).toBe(80);

  cache.set(big, "big", 101);
  expect(cache.get(big)).toBe("big");
  expect(cache.count()).toBe(1);
  expect(cache.bytes()).toBe(101);
  cache.set(c, "c", 40);
  expect(cache.get(big)).toBeUndefined();
  cache.set(a, "invalid", Infinity);
  expect(cache.get(a)).toBeUndefined();
  cache.set(c, "c-neg", -1);
  expect(cache.get(c)).toBeUndefined();
  expect(cache.bytes()).toBe(0);
  expect(cache.count()).toBe(0);

  const probe = createBoundedImageCache<string>(100, true);
  probe.set(a, "held", 25);
  expect(probe.count()).toBe(1);
  dropV3ReadCaches(a);
  expect(probe.get(a)).toBeUndefined();
  expect(probe.bytes()).toBe(0);
  expect(probe.count()).toBe(0);
}, 30_000);

test("canUseReadCache refuses stale images and images with staged uncommitted writes", () => {
  const image = baseImage({}, new Map(), 1);
  expect(canUseReadCache(image)).toBe(true);

  image.stale = true;
  expect(canUseReadCache(image)).toBe(false);

  image.stale = false;
  (image.staged as [number, string][]).push([2, "{}"]);
  expect(canUseReadCache(image)).toBe(false);

  image.staged.length = 0;
  expect(canUseReadCache(image)).toBe(true);

  const stamp = readStampOf(image, ["comment", "link", "memory"]);
  expect(sameReadStamp(stamp, image, ["comment", "link", "memory"])).toBe(true);

  const nextRoot = { ...image.root };
  expect(
    sameReadStamp(stamp, { ...image, root: nextRoot }, [
      "comment",
      "link",
      "memory",
    ]),
  ).toBe(false);
  expect(
    sameReadStamp(
      stamp,
      { ...image, eventWatermark: image.eventWatermark + 1 },
      ["comment", "link", "memory"],
    ),
  ).toBe(false);
  expect(
    sameReadStamp(stamp, { ...image, tailBytes: image.tailBytes + 1 }, [
      "comment",
      "link",
      "memory",
    ]),
  ).toBe(false);
}, 30_000);

test("comment and link slot indexes invalidate on root change, write, and stale or staged images", () => {
  const now = 1_800_000_000_000;
  const fx = syntheticSlotImage(now);
  try {
    const ts = new Date(now).toISOString();
    expect(
      commentsV3(fx.db, fx.image, { id: "work-1" }, now, "work").records.map(
        (r) => r.key,
      ),
    ).toEqual(["comment:work-1:1", "comment:work-1:2", "comment:work-1:3"]);
    expect(
      linksV3(fx.db, fx.image, { id: "work-1" }, now, "work").records.map(
        (r) => r.key,
      ),
    ).toEqual(["link:work-1:1", "link:work-1:2", "link:work-1:3"]);

    const swapped = cloneImage(fx.image);
    const c4 = {
      id: "work-1",
      body: "Body 4",
      updatedBy: { kind: "agent", id: "tester" },
      updatedAt: ts,
    };
    swapped.entries.comment.delete("c1.3");
    swapped.entries.comment.set("c1.4", {
      revision: 1,
      updatedAt: ts,
      value: c4,
    });
    swapped.values.set("comment:c1.4", {
      slot: { revision: 1, updatedAt: ts, value: c4 },
      value: c4,
    });
    const l4 = {
      id: "work-1",
      relation: "related",
      url: "https://example.com/4",
      updatedBy: { kind: "agent", id: "tester" },
      updatedAt: ts,
    };
    swapped.entries.link.delete("l1.3");
    swapped.entries.link.set("l1.4", { revision: 1, updatedAt: ts, value: l4 });
    swapped.values.set("link:l1.4", {
      slot: { revision: 1, updatedAt: ts, value: l4 },
      value: l4,
    });
    expect(
      commentsV3(fx.db, swapped, { id: "work-1" }, now, "work").records.map(
        (r) => r.key,
      ),
    ).toEqual(["comment:work-1:1", "comment:work-1:2", "comment:work-1:4"]);
    expect(
      linksV3(fx.db, swapped, { id: "work-1" }, now, "work").records.map(
        (r) => r.key,
      ),
    ).toEqual(["link:work-1:1", "link:work-1:2", "link:work-1:4"]);

    swapped.entries.comment.delete("c1.4");
    swapped.entries.comment.set("c1.5", {
      revision: 1,
      updatedAt: ts,
      value: c4,
    });
    swapped.values.set("comment:c1.5", {
      slot: { revision: 1, updatedAt: ts, value: c4 },
      value: c4,
    });
    (swapped as { root: V3Image["root"] }).root = { ...swapped.root };
    expect(
      commentsV3(fx.db, swapped, { id: "work-1" }, now, "work").records.map(
        (r) => r.key,
      ),
    ).toEqual(["comment:work-1:1", "comment:work-1:2", "comment:work-1:5"]);

    const stale = cloneImage(fx.image);
    stale.stale = true;
    expect(
      commentsV3(fx.db, stale, { id: "work-1" }, now, "work").records.map(
        (r) => r.key,
      ),
    ).toEqual(["comment:work-1:1", "comment:work-1:2", "comment:work-1:3"]);
    stale.entries.comment.delete("c1.1");
    expect(
      commentsV3(fx.db, stale, { id: "work-1" }, now, "work").records.map(
        (r) => r.key,
      ),
    ).toEqual(["comment:work-1:2", "comment:work-1:3"]);

    const staged = cloneImage(fx.image);
    (staged.staged as [number, string][]).push([8, "{}"]);
    staged.entries.link.delete("l1.1");
    expect(
      linksV3(fx.db, staged, { id: "work-1" }, now, "work").records.map(
        (r) => r.key,
      ),
    ).toEqual(["link:work-1:2", "link:work-1:3"]);

    fx.image.entries.comment.set("c1.0", {
      revision: 1,
      updatedAt: ts,
      value: {},
    });
    fx.image.entries.link.set("l1.0", {
      revision: 1,
      updatedAt: ts,
      value: {},
    });
    expect(() =>
      commentsV3(fx.db, fx.image, { id: "work-1" }, now, "work"),
    ).toThrow();
    expect(() =>
      linksV3(fx.db, fx.image, { id: "work-1" }, now, "work"),
    ).toThrow();

    const dir = mkdtempSync(join(tmpdir(), "forge-v3-slot-cache-"));
    const conn = createTestSql(join(dir, "cloud.sqlite"));
    const seal = sealOf({ V3_SEAL_KEY: newKey() }, "project-slot-cache");
    const verify = {
      admit: () => {
        throw new Error("unexpected lease admission");
      },
      sealed: () => {},
    };
    const actor = { kind: "agent" as const, id: "tester" };
    const hostAt = (time: number) => ({
      project: "a",
      device: "laptop",
      prefix: "work",
      principal: ["token", "token-id", "laptop"] as ["token", string, string],
      expiresAt: time + 3_600_000,
      now: time,
    });
    try {
      provisionV3(conn.db, seal, false, verify);
      const live = recovered(conn.db, seal);
      expect(
        commandV3(
          conn.db,
          seal,
          live,
          JSON.stringify({
            op: "issue.create",
            requestId: "slot-1",
            input: { title: "Slot target" },
            context: { actor },
          }),
          hostAt(now),
        ).status,
      ).toBe(200);
      expect(
        commandV3(
          conn.db,
          seal,
          live,
          JSON.stringify({
            op: "issue.comment",
            requestId: "slot-2",
            input: { id: "work-1", body: "First comment" },
            context: { actor },
          }),
          hostAt(now + 10),
        ).status,
      ).toBe(200);
      expect(
        commentsV3(conn.db, live, { id: "work-1" }, now + 20, "work").records,
      ).toHaveLength(1);
      expect(
        commandV3(
          conn.db,
          seal,
          live,
          JSON.stringify({
            op: "issue.comment",
            requestId: "slot-3",
            input: { id: "work-1", body: "Second comment" },
            context: { actor },
          }),
          hostAt(now + 30),
        ).status,
      ).toBe(200);
      expect(
        commentsV3(conn.db, live, { id: "work-1" }, now + 40, "work").records,
      ).toHaveLength(2);
    } finally {
      conn.close();
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    fx.close();
  }
}, 30_000);

test("indexed note list and decision list match uncached reads across cursors, order, filters, and budget truncation", () => {
  const fx = syntheticMemoryImage(60, 40);
  const large = syntheticMemoryImage(160, 160, "x".repeat(7500));
  try {
    const uncached = cloneImage(fx.image);
    uncached.stale = true;

    const noteInputs = [
      { limit: 8 },
      { limit: 8, scope: "forge" },
      { limit: 8, kind: "brainstorm" },
      { limit: 8, tag: "perf" },
      { limit: 8, scope: "forge", tag: "cloud", kind: "note" },
    ];
    for (const input of noteInputs) {
      const first = listV3Notes(fx.db, fx.image, input);
      const second = listV3Notes(fx.db, fx.image, input);
      const baseline = listV3Notes(fx.db, uncached, input);
      expect(first).toEqual(baseline);
      expect(second).toEqual(baseline);
      if (first.next !== undefined) {
        const nextInput = { ...input, after: first.next };
        expect(listV3Notes(fx.db, fx.image, nextInput)).toEqual(
          listV3Notes(fx.db, uncached, nextInput),
        );
      }
    }

    for (const order of ["oldest", "newest"] as const) {
      for (const status of [undefined, "proposed", "adopted"] as const) {
        const input =
          status === undefined
            ? { order, limit: 5 }
            : { order, status, limit: 5 };
        const first = listV3Decisions(fx.db, fx.image, input);
        const second = listV3Decisions(fx.db, fx.image, input);
        const baseline = listV3Decisions(fx.db, uncached, input);
        expect(first).toEqual(baseline);
        expect(second).toEqual(baseline);
        if (first.next !== undefined) {
          const nextInput = { ...input, after: first.next };
          expect(listV3Decisions(fx.db, fx.image, nextInput)).toEqual(
            listV3Decisions(fx.db, uncached, nextInput),
          );
        }
      }
    }

    const uncachedLarge = cloneImage(large.image);
    uncachedLarge.stale = true;
    const largeNotes = listV3Notes(large.db, large.image, { limit: 160 });
    expect(largeNotes.truncated).toBe(true);
    expect(largeNotes).toEqual(
      listV3Notes(large.db, uncachedLarge, { limit: 160 }),
    );
    const largeDecisions = listV3Decisions(large.db, large.image, {
      order: "newest",
      limit: 160,
    });
    expect(largeDecisions.truncated).toBe(true);
    expect(largeDecisions).toEqual(
      listV3Decisions(large.db, uncachedLarge, { order: "newest", limit: 160 }),
    );

    const badNote = cloneImage(fx.image);
    badNote.entries.memory.set("note-bad", {
      revision: 1,
      updatedAt: new Date(1_800_000_000_000).toISOString(),
      value: {},
    });
    const badNoteUncached = cloneImage(badNote);
    badNoteUncached.stale = true;
    expect(() =>
      listV3Notes(fx.db, badNote, { after: "n:2", limit: 1 }),
    ).toThrow("Cloud v3 root is unavailable");
    expect(() =>
      listV3Notes(fx.db, badNoteUncached, { after: "n:2", limit: 1 }),
    ).toThrow("Cloud v3 root is unavailable");

    const badDecision = cloneImage(fx.image);
    badDecision.entries.memory.set("decision-01", {
      revision: 1,
      updatedAt: new Date(1_800_000_000_000).toISOString(),
      value: {},
    });
    const badDecisionUncached = cloneImage(badDecision);
    badDecisionUncached.stale = true;
    expect(() =>
      listV3Decisions(fx.db, badDecision, { after: 39, limit: 1 }),
    ).toThrow("Cloud v3 root is unavailable");
    expect(() =>
      listV3Decisions(fx.db, badDecisionUncached, { after: 39, limit: 1 }),
    ).toThrow("Cloud v3 root is unavailable");
  } finally {
    fx.close();
    large.close();
  }
}, 30_000);

test("memory key indexes invalidate on write, restore, stale image, releaseV3ImageMemory, and second-connection commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-v3-key-idx-inval-"));
  const dbPath = join(dir, "cloud.sqlite");
  const seal = sealOf({ V3_SEAL_KEY: newKey() }, "project-key-idx-test");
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

    expect(listV3Notes(conn1.db, image1, { limit: 10 }).notes).toEqual([]);
    expect(listV3Decisions(conn1.db, image1, { limit: 10 }).decisions).toEqual(
      [],
    );

    send(
      conn1.db,
      image1,
      "memory.add",
      "k-1",
      { text: "Alpha note", tags: ["fact"] },
      now,
    );
    send(
      conn1.db,
      image1,
      "decision.propose",
      "k-2",
      { title: "Decision one", text: "Body one" },
      now + 10,
    );
    expect(
      listV3Notes(conn1.db, image1, { limit: 10 }).notes.map((n) => n.id),
    ).toEqual(["note-1"]);
    expect(
      listV3Decisions(conn1.db, image1, { limit: 10 }).decisions.map(
        (d) => d.id,
      ),
    ).toEqual(["ADR-001"]);

    const failingDb: SqlDatabase = {
      ...conn1.db,
      transaction: <T>(fn: () => T) => conn1.db.transaction(() => fn()),
      run: (sql, params) => {
        if (sql.includes("cloud_v3_commits"))
          throw new Error("simulated commit rollback");
        return conn1.db.run(sql, params);
      },
    };
    expect(() =>
      commandV3(
        failingDb,
        seal,
        image1,
        JSON.stringify({
          op: "memory.add",
          requestId: "k-fail",
          input: { text: "Should rollback", tags: ["fact"] },
          context: { actor },
        }),
        hostAt(now + 30),
      ),
    ).toThrow("simulated commit rollback");
    expect(image1.stale).toBe(true);
    expect(
      listV3Notes(conn1.db, image1, { limit: 10 }).notes.map((n) => n.id),
    ).toEqual(["note-1"]);

    const image2 = recoverV3(conn2.db, seal, verify);
    send(
      conn2.db,
      image2,
      "memory.add",
      "k-3",
      { text: "Beta note", tags: ["fact"] },
      now + 20,
    );
    const reloaded = recoverV3(conn1.db, seal, verify);
    expect(
      listV3Notes(conn1.db, reloaded, { limit: 10 }).notes.map((n) => n.id),
    ).toEqual(["note-2", "note-1"]);

    const restored = cloneImage(image1);
    restored.entries.memory.delete("note-1");
    restored.values.delete("memory:note-1");
    expect(listV3Notes(conn1.db, restored, { limit: 10 }).notes).toEqual([]);

    const savedEntries = new Map(reloaded.entries.memory);
    const savedValues = new Map(reloaded.values);
    const note1 = {
      value: reloaded.load("memory", "note-1"),
      slot: savedEntries.get("note-1")!,
    };
    releaseV3ImageMemory(reloaded);
    for (const [key, slot] of savedEntries)
      reloaded.entries.memory.set(key, slot);
    for (const [key, entry] of savedValues) reloaded.values.set(key, entry);
    if (note1 !== undefined) {
      const note99 = {
        ...(note1.value as Record<string, unknown>),
        id: "note-99",
      };
      reloaded.entries.memory.delete("note-1");
      reloaded.values.delete("memory:note-1");
      reloaded.entries.memory.set("note-99", { ...note1.slot, value: note99 });
      reloaded.values.set("memory:note-99", {
        slot: { ...note1.slot, value: note99 },
        value: note99,
      });
    }
    expect(
      listV3Notes(conn1.db, reloaded, { limit: 10 }).notes.map((n) => n.id),
    ).toEqual(["note-99", "note-2"]);
    releaseV3ImageMemory(reloaded);
    expect(listV3Notes(conn1.db, reloaded, { limit: 10 }).notes).toEqual([]);
  } finally {
    conn1.close();
    conn2.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("different issues share an oversized comment index until another image evicts it", () => {
  const now = 1_800_000_000_000;
  const first = syntheticSlotImage(now);
  const second = syntheticSlotImage(now);
  try {
    const { image, db } = first;
    const slot = image.entries.comment.get("c1.1");
    if (!slot) throw new Error("missing comment");
    image.entries.comment.set(`c${"9".repeat(530000)}.1`, slot);
    const scans = spyOn(image.entries.comment, "keys");
    commentsV3(db, image, { id: "work-1" }, now, "work");
    commentsV3(db, image, { id: "work-2" }, now, "work");
    expect(scans).toHaveBeenCalledTimes(1);
    commentsV3(second.db, second.image, { id: "work-1" }, now, "work");
    commentsV3(db, image, { id: "work-1" }, now, "work");
    expect(scans).toHaveBeenCalledTimes(2);
  } finally {
    first.close();
    second.close();
  }
}, 30_000);
