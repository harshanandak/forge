import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import {
  memorySearchIndexCacheStats,
  searchV3Notes,
} from "../../cloud/src/v3-memory-reads.ts";
import {
  releaseV3ImageMemory,
  type V3Image,
} from "../../cloud/src/v3-store.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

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

function syntheticMemoryImage(noteCount: number) {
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
  const image = {
    root: {
      bytes: {},
      coveredHead: noteCount,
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
    recordFloor: 0,
    head: noteCount,
    eventWatermark: noteCount,
    tailBytes: 0,
    stale: false,
    staged: [],
    changed: new Set(),
    load: (collection: string, key: string) =>
      values.get(`${collection}:${key}`)?.value,
  } as unknown as V3Image;
  return { db, image, close };
}

test("indexed memory search matches uncached reads across multi-term, unicode, scope, tag, and tie-break queries", () => {
  const fx = syntheticMemoryImage(60);
  try {
    const uncached = cloneImage(fx.image);
    uncached.stale = true;
    expect(
      searchV3Notes(fx.db, fx.image, {
        query: "sqlite wal",
        limit: 3,
      }).hits.map((h) => h.id),
    ).toEqual(["note-60", "note-58", "note-56"]);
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
  } finally {
    fx.close();
  }
}, 30_000);

function replaceText(image: V3Image, i: number, text: string) {
  const entry = image.values.get("memory:note-" + i)!;
  entry.value = { ...(entry.value as object), text };
}
test("bigram false-positive candidates are rejected by exact substring verification", () => {
  const fx = syntheticMemoryImage(1);
  try {
    replaceText(fx.image, 1, "ab bc cd");
    expect(searchV3Notes(fx.db, fx.image, { query: "abcd" }).hits).toEqual([]);
  } finally {
    fx.close();
  }
}, 30000);
test("terms split at punctuation and field boundaries and discard single-letter tokens", () => {
  const fx = syntheticMemoryImage(1);
  try {
    replaceText(fx.image, 1, "a café");
    const hits = (query: string) =>
      searchV3Notes(fx.db, fx.image, { query }).hits;
    expect(hits("a ! x")).toEqual([]);
    expect(hits("cafégeneral")).toEqual([]);
    expect(hits("CAFÉ-general_fact a café")[0]?.score).toBe(3);
    expect(hits("café general fact")[0]?.score).toBe(3);
  } finally {
    fx.close();
  }
}, 30000);
test("memory search index invalidates on write, restore, stale image, staged write, and releaseV3ImageMemory", () => {
  const fx = syntheticMemoryImage(1);
  const { image, db } = fx;
  try {
    const count = (query: string) =>
      searchV3Notes(db, image, { query }).hits.length;
    expect(count("routing")).toBe(1);
    replaceText(image, 1, "written");
    image.head++;
    expect(count("written")).toBe(1);
    replaceText(image, 1, "restored");
    Object.assign(image, { root: { ...image.root } });
    expect(count("restored")).toBe(1);
    image.staged.push([2, "pending"]);
    replaceText(image, 1, "pending");
    expect(count("pending")).toBe(1);
    image.staged.pop();
    replaceText(image, 1, "restored");
    expect(count("restored")).toBe(1);
    image.stale = true;
    replaceText(image, 1, "stale");
    expect(count("stale")).toBe(1);
    replaceText(image, 1, "restored");
    image.stale = false;
    const before = memorySearchIndexCacheStats().count;
    releaseV3ImageMemory(image);
    expect(memorySearchIndexCacheStats().count).toBe(before - 1);
    expect(count("restored")).toBe(0);
  } finally {
    fx.close();
  }
}, 30000);
test("multi-project worker cache enforces the 8 MiB memory search budget and keeps one oversized project", () => {
  const memoryProjects: ReturnType<typeof syntheticMemoryImage>[] = [];
  try {
    for (let i = 0; i < 16; i++) {
      const fx = syntheticMemoryImage(2500);
      memoryProjects.push(fx);
      const res = searchV3Notes(fx.db, fx.image, {
        query: "quantum_flux_capacitor",
        limit: 5,
      });
      expect(res.hits).toHaveLength(2);
    }
    const memStats = memorySearchIndexCacheStats();
    expect(memStats.bytes).toBeLessThanOrEqual(memStats.budgetBytes);
    expect(memStats.count).toBeLessThan(memoryProjects.length);
    const firstMem = memoryProjects[0]!;
    const uncachedMem = cloneImage(firstMem.image);
    uncachedMem.stale = true;
    expect(
      searchV3Notes(firstMem.db, firstMem.image, {
        query: "quantum_flux_capacitor",
        limit: 5,
      }),
    ).toEqual(
      searchV3Notes(firstMem.db, uncachedMem, {
        query: "quantum_flux_capacitor",
        limit: 5,
      }),
    );

    expect(memStats.budgetBytes).toBe(8388608);
    const large = syntheticMemoryImage(120);
    memoryProjects.push(large);
    for (let i = 1; i <= 120; i++) {
      let text = "needle ";
      for (let j = 0; j < 900; j++)
        text += String.fromCharCode(0x4e00 + i, 0x5000 + j);
      replaceText(large.image, i, text);
    }
    expect(
      searchV3Notes(large.db, large.image, { query: "needle" }).hits,
    ).toHaveLength(10);
    const oversized = memorySearchIndexCacheStats();
    expect(oversized.count).toBe(1);
    expect(oversized.bytes).toBeGreaterThan(oversized.budgetBytes);
    searchV3Notes(firstMem.db, firstMem.image, { query: "needle" });
    const recovered = memorySearchIndexCacheStats();
    expect(recovered.count).toBe(1);
    expect(recovered.bytes).toBeLessThanOrEqual(recovered.budgetBytes);
  } finally {
    for (const fx of memoryProjects) fx.close();
  }
}, 60_000);

test("memory search still refuses past MAX_SCAN_ROWS and MAX_SHOW_RESPONSE_BYTES", () => {
  const rows = syntheticMemoryImage(10001),
    bytes = syntheticMemoryImage(50);
  try {
    for (let i = 1; i <= 50; i++)
      replaceText(bytes.image, i, "needle " + "界".repeat(7900));
    for (const fx of [rows, bytes]) {
      expect(() =>
        searchV3Notes(fx.db, fx.image, { query: "needle", limit: 50 }),
      ).toThrow("Memory search is over its read budget");
    }
  } finally {
    rows.close();
    bytes.close();
  }
}, 30000);

test("a corrupt filtered-out note refuses even an empty term set", () => {
  const fx = syntheticMemoryImage(2);
  try {
    replaceText(fx.image, 1, "");
    expect(() =>
      searchV3Notes(fx.db, fx.image, { query: "!", scope: "forge" }),
    ).toThrow();
  } finally {
    fx.close();
  }
}, 30000);
