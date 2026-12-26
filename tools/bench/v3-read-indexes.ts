import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { writableStore } from "../../cloud/src/store.ts";
import {
  listV3Decisions,
  listV3Notes,
  memorySearchIndexCacheStats,
  searchV3Notes,
} from "../../cloud/src/v3-memory-reads.ts";
import {
  blockedV3Issues,
  issueReadIndexCacheStats,
  listMcpV3Issues,
  listV3Issues,
  readyV3Issues,
  staleV3Issues,
} from "../../cloud/src/v3-reads.ts";
import type { V3Image } from "../../cloud/src/v3-store.ts";
import { browserStorage } from "../../test/cloud/browser-storage.fixture.ts";

function parseRuns(argv: readonly string[]): number {
  const index = argv.indexOf("--runs");
  if (index === -1) return 10;
  const parsed = Number(argv[index + 1]);
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new Error("--runs needs a positive integer");
  return parsed;
}

function makeDb() {
  const raw = new Database(":memory:");
  const { storage } = browserStorage(raw);
  return { db: writableStore(storage), close: () => raw.close() };
}

function sha(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 12);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function makeImage(
  entries: Record<string, Map<string, Record<string, unknown>>>,
  values: Map<string, { slot: unknown; value: unknown }>,
  head: number,
): V3Image {
  const empty = () => new Map<string, Record<string, unknown>>();
  return {
    root: {
      bytes: {},
      coveredHead: head,
      pages: [],
      incarnation: "inc-1",
      restoreEpoch: "ep-1",
    },
    entries: {
      record: empty(),
      lease: empty(),
      comment: empty(),
      link: empty(),
      outcome: empty(),
      memory: empty(),
      control: empty(),
      block: empty(),
      head: empty(),
      meta: empty(),
      ...entries,
    },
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

function makeIssueImage(count: number, now: number, descBytes: number) {
  const { db, close } = makeDb();
  const record = new Map<string, Record<string, unknown>>();
  const lease = new Map<string, Record<string, unknown>>();
  const values = new Map<string, { slot: unknown; value: unknown }>();
  const body = descBytes > 0 ? "x".repeat(descBytes) : undefined;
  for (let i = 1; i <= count; i++) {
    const key = `r${i}`;
    const id = `work-${i}`;
    const open = i % 3 !== 0;
    const updatedAt = new Date(now - Math.floor(i / 2) * 1000).toISOString();
    const val: Record<string, unknown> = {
      id,
      title: `Task ${i}`,
      ...(body === undefined ? {} : { body }),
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
  return { db, image: makeImage({ record, lease }, values, count), close };
}

function makeMemoryImage(
  noteCount: number,
  decisionCount: number,
  extraBytes: number,
) {
  const { db, close } = makeDb();
  const memory = new Map<string, Record<string, unknown>>();
  const values = new Map<string, { slot: unknown; value: unknown }>();
  const base = 1_800_000_000_000;
  const pad =
    extraBytes > 0
      ? ` ${"alpha beta gamma delta ".repeat(Math.ceil(extraBytes / 23)).slice(0, extraBytes)}`
      : "";
  for (let i = 1; i <= noteCount; i++) {
    const key = `note-${i}`;
    const ts = new Date(base - i * 1000).toISOString();
    const extra = i === 19 || i === 29 ? " quantum_flux_capacitor" : "";
    const val = {
      id: key,
      kind: i % 5 === 0 ? "brainstorm" : "note",
      text: `Note ${i} about ${i % 2 === 0 ? "sqlite wal" : "cloud routing"}${extra}${pad}`,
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
  return {
    db,
    image: makeImage({ memory }, values, noteCount + decisionCount),
    close,
  };
}

function benchPaired(
  label: string,
  uncached: () => unknown,
  cached: () => unknown,
  runs: number,
): void {
  const beforeHash = sha(uncached());
  const afterHash = sha(cached());
  if (beforeHash !== afterHash)
    throw new Error(
      `Parity mismatch on ${label}: ${beforeHash} vs ${afterHash}`,
    );
  const before: number[] = [];
  const after: number[] = [];
  for (let run = 0; run < runs; run++) {
    const t0 = performance.now();
    uncached();
    before.push(performance.now() - t0);
    const t1 = performance.now();
    cached();
    after.push(performance.now() - t1);
  }
  const mb = median(before);
  const ma = median(after);
  process.stdout.write(
    `${label.padEnd(32)} before=${mb.toFixed(3)}ms after=${ma.toFixed(3)}ms speedup=${(mb / ma).toFixed(1)}x sha=${beforeHash}\n`,
  );
}

const runs = parseRuns(process.argv.slice(2));
const now = 1_800_000_000_000;

for (const [count, descBytes] of [
  [5_000, 0],
  [15_000, 2048],
  [20_000, 0],
] as const) {
  const fx = makeIssueImage(count, now, descBytes);
  const uncached = { ...fx.image, stale: true } as unknown as V3Image;
  try {
    Bun.gc(true);
    const h0 = process.memoryUsage().heapUsed;
    listV3Issues(fx.db, fx.image, { order: "updated", limit: 50 }, now, "work");
    listV3Issues(fx.db, fx.image, { order: "id", limit: 50 }, now, "work");
    readyV3Issues(fx.db, fx.image, { limit: 50 }, now, "work");
    Bun.gc(true);
    const h1 = process.memoryUsage().heapUsed;
    const stats = issueReadIndexCacheStats();
    process.stdout.write(
      `\n=== Issues N=${count} desc=${descBytes}B runs=${runs} heapDelta=${((h1 - h0) / 1_048_576).toFixed(2)}MiB estCache=${(stats.bytes / 1_048_576).toFixed(2)}MiB count=${stats.count} ===\n`,
    );
    benchPaired(
      `listMcp(50) N=${count}`,
      () => listMcpV3Issues(fx.db, uncached, { limit: 50 }, now, "work"),
      () => listMcpV3Issues(fx.db, fx.image, { limit: 50 }, now, "work"),
      runs,
    );
    benchPaired(
      `list(updated,50) N=${count}`,
      () =>
        listV3Issues(
          fx.db,
          uncached,
          { order: "updated", limit: 50 },
          now,
          "work",
        ),
      () =>
        listV3Issues(
          fx.db,
          fx.image,
          { order: "updated", limit: 50 },
          now,
          "work",
        ),
      runs,
    );
    benchPaired(
      `list(id,50) N=${count}`,
      () =>
        listV3Issues(fx.db, uncached, { order: "id", limit: 50 }, now, "work"),
      () =>
        listV3Issues(fx.db, fx.image, { order: "id", limit: 50 }, now, "work"),
      runs,
    );
    benchPaired(
      `ready(50) N=${count}`,
      () => readyV3Issues(fx.db, uncached, { limit: 50 }, now, "work"),
      () => readyV3Issues(fx.db, fx.image, { limit: 50 }, now, "work"),
      runs,
    );
    benchPaired(
      `blocked(50) N=${count}`,
      () => blockedV3Issues(fx.db, uncached, { limit: 50 }, now, "work"),
      () => blockedV3Issues(fx.db, fx.image, { limit: 50 }, now, "work"),
      runs,
    );
    benchPaired(
      `stale(50) N=${count}`,
      () => staleV3Issues(fx.db, uncached, { limit: 50 }, now, "work"),
      () => staleV3Issues(fx.db, fx.image, { limit: 50 }, now, "work"),
      runs,
    );
  } finally {
    fx.close();
  }
}

for (const [notes, extraBytes] of [
  [5_000, 0],
  [10_000, 2048],
] as const) {
  const fx = makeMemoryImage(notes, 2000, extraBytes);
  const uncached = { ...fx.image, stale: true } as unknown as V3Image;
  try {
    Bun.gc(true);
    const h0 = process.memoryUsage().heapUsed;
    searchV3Notes(fx.db, fx.image, {
      query: "quantum_flux_capacitor",
      limit: 10,
    });
    listV3Notes(fx.db, fx.image, { limit: 50 });
    listV3Decisions(fx.db, fx.image, { order: "newest", limit: 50 });
    Bun.gc(true);
    const h1 = process.memoryUsage().heapUsed;
    const stats = memorySearchIndexCacheStats();
    process.stdout.write(
      `\n=== Memory Notes=${notes} extra=${extraBytes}B runs=${runs} heapDelta=${((h1 - h0) / 1_048_576).toFixed(2)}MiB estCache=${(stats.bytes / 1_048_576).toFixed(2)}MiB count=${stats.count} ===\n`,
    );
    benchPaired(
      `search(rare) N=${notes}`,
      () =>
        searchV3Notes(fx.db, uncached, {
          query: "quantum_flux_capacitor",
          limit: 10,
        }),
      () =>
        searchV3Notes(fx.db, fx.image, {
          query: "quantum_flux_capacitor",
          limit: 10,
        }),
      runs,
    );
    benchPaired(
      `search(common) N=${notes}`,
      () =>
        searchV3Notes(fx.db, uncached, {
          query: "sqlite wal",
          scope: "forge",
          limit: 10,
        }),
      () =>
        searchV3Notes(fx.db, fx.image, {
          query: "sqlite wal",
          scope: "forge",
          limit: 10,
        }),
      runs,
    );
    benchPaired(
      `listNotes(50) N=${notes}`,
      () => listV3Notes(fx.db, uncached, { limit: 50 }),
      () => listV3Notes(fx.db, fx.image, { limit: 50 }),
      runs,
    );
    benchPaired(
      `listDecisions(50) N=${notes}`,
      () => listV3Decisions(fx.db, uncached, { order: "newest", limit: 50 }),
      () => listV3Decisions(fx.db, fx.image, { order: "newest", limit: 50 }),
      runs,
    );
  } finally {
    fx.close();
  }
}
