import { afterAll, beforeAll, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSqliteStore } from "../../src/adapters/store-sqlite/index.ts";
import { createStateClient } from "../../src/assembly/state-client.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import {
  benchCrypto,
  createCounter,
  emitBench,
  measureAsync,
  seedRecord,
  wrapCountedDb,
} from "./helper.ts";

setDefaultTimeout(30_000);

type MemHandler = (call: {
  input: Record<string, unknown>;
  config?: unknown;
  services: unknown;
}) => Promise<unknown>;

const namespace = "forge/memory";
const actor = { kind: "agent" as const, id: "bench" };
const globals = globalThis as Record<string, unknown>;
const hadFail = "fail" in globals;
const previousFail = globals.fail;
let memOps: Record<string, MemHandler>;

beforeAll(() => {
  globals.fail = (code: string, message: string) => {
    throw new Error(`${code}: ${message}`);
  };
  memOps = require(
    resolve(import.meta.dirname, "../../src/blocks/memory/index.cts"),
  ) as Record<string, MemHandler>;
});

afterAll(() => {
  if (hadFail) globals.fail = previousFail;
  else delete globals.fail;
});

function noteKey(n: number): string {
  return `note/${String(n).padStart(9, "0")}`;
}

const TOPICS = [
  "sqlite durability fsync journal commit",
  "checkpoint replay hash digest verification",
  "memory search scoring bm25 tokens",
  "dependency graph cycle check revision",
  "board channel thread activity cursor",
  "secret redaction regex base64 encoding",
  "lease fence generation expiry renewal",
  "migration retention watermark usage trigger",
];

async function makeMemoryFixture(count: number, readOnly = false) {
  const dir = mkdtempSync(join(tmpdir(), "forge-bench-mem-"));
  const dbPath = join(dir, "state.sqlite");
  const counter = createCounter();
  const opened = await createSqliteStore(dir).open({
    path: dbPath,
    readOnly: false,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const clock = { now: () => Date.parse("2026-12-01T00:00:00.000Z") };
  const ownerInit = new StateOwner(opened.handle.value, clock);
  ownerInit.initialize();
  let seq = 1;
  const at = "2026-12-01T00:00:00.000Z";
  opened.handle.value.transaction(() => {
    for (let i = 1; i <= count; i++) {
      const topic = TOPICS[i % TOPICS.length]!;
      const value = {
        text: `Note ${i}: ${topic} context detail alpha-${i % 17} beta-${i % 31} unique-tok-${i} regarding project workflow behavior and operational invariant ${i}.`,
        createdAt: at,
        changedAt: at,
        textAt: at,
        scope: i % 5 === 0 ? "general" : "forge",
        tags: i % 10 === 0 ? ["fact", "perf"] : ["fact"],
        links: [],
        previous: [],
      };
      seq = seedRecord(opened.handle.value, namespace, noteKey(i), value, actor, at, seq);
    }
    seedRecord(
      opened.handle.value,
      namespace,
      "meta/note-counter",
      { last: count },
      actor,
      at,
      seq,
    );
  });
  await opened.handle.close();

  const reopen = await createSqliteStore(dir).open({
    path: dbPath,
    readOnly,
  });
  if (!reopen.ok) throw new Error(reopen.unavailable.reason);
  const db = wrapCountedDb(reopen.handle.value, counter);
  const owner = new StateOwner(db, clock);
  if (!readOnly) owner.initialize();
  const state = createStateClient({
    owner,
    namespace,
    context: { variant: "project", actor, project: { id: "bench" } },
    write: !readOnly,
    requestId: "bench-mem",
  });
  const levels = {
    inProject: false,
    caller: "agent" as const,
    defaultScope: "forge",
    project: async () => undefined,
    peer: async () => ({ status: "not_found" as const }),
  };
  return {
    dir,
    counter,
    owner,
    state,
    services: { state, levels, crypto: benchCrypto },
    cleanup: async () => {
      await reopen.handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const count of [20, 500, 5000]) {
  test(`memory scale ${count}`, async () => {
    const rw = await makeMemoryFixture(count, false);
    const ro = await makeMemoryFixture(count, true);
    try {
      await measureAsync(
        "memory.search.common",
        { area: "memory", count, mode: "rw" },
        rw.counter,
        () =>
          memOps["memory.search"]!({
            input: { query: "sqlite durability commit", level: "device", limit: 10 },
            services: rw.services,
          }),
        { warmup: 1, samples: 5 },
      );
      await measureAsync(
        "memory.search.common",
        { area: "memory", count, mode: "ro" },
        ro.counter,
        () =>
          memOps["memory.search"]!({
            input: { query: "sqlite durability commit", level: "device", limit: 10 },
            services: ro.services,
          }),
        { warmup: 1, samples: 5 },
      );
      await measureAsync(
        "memory.search.rare",
        { area: "memory", count, mode: "ro" },
        ro.counter,
        () =>
          memOps["memory.search"]!({
            input: { query: `unique-tok-${count}`, level: "device", limit: 10 },
            services: ro.services,
          }),
        { warmup: 1, samples: 5 },
      );
      await measureAsync(
        "memory.list",
        { area: "memory", count, mode: "ro" },
        ro.counter,
        () =>
          memOps["memory.list"]!({
            input: { level: "device", limit: 50 },
            services: ro.services,
          }),
        { warmup: 1, samples: 5 },
      );
      await measureAsync(
        "memory.show",
        { area: "memory", count, mode: "ro" },
        ro.counter,
        () =>
          memOps["memory.show"]!({
            input: { id: `device/note-${Math.max(1, Math.floor(count / 2))}` },
            services: ro.services,
          }),
        { warmup: 1, samples: 5 },
      );
      const UNIQUE_WORDS = [
        ["albatross", "brigantine", "cinnamon", "dandelion", "edelweiss", "flamenco", "gargoyle", "harpsichord"],
        ["icicle", "jackrabbit", "kaleidoscope", "labyrinth", "marmalade", "nightingale", "obsidian", "persimmon"],
        ["quicksilver", "rhododendron", "salamander", "tangerine", "umbrella", "verdigris", "wisteria", "xylophone"],
        ["yellowtail", "zeppelin", "armadillo", "buttercup", "chameleon", "dragonfly", "eucalyptus", "flamingo"],
        ["gladiolus", "hibiscus", "iguanodon", "juniper", "kingfisher", "lemongrass", "mandolin", "nautilus"],
      ];
      let added = 0;
      await measureAsync(
        "memory.add.new",
        { area: "memory", count, mode: "rw" },
        rw.counter,
        () => {
          const words = UNIQUE_WORDS[added % UNIQUE_WORDS.length]!;
          added += 1;
          return memOps["memory.add"]!({
            input: {
              level: "device",
              scope: "forge",
              text: `${words.join(" ")} ${added === 1 ? "first" : added === 2 ? "second" : added === 3 ? "third" : added === 4 ? "fourth" : added === 5 ? "fifth" : "sixth"}.`,
              tags: ["fact"],
            },
            services: rw.services,
          });
        },
        { warmup: 0, samples: count === 5000 ? 3 : 4 },
      );
    } finally {
      await rw.cleanup();
      await ro.cleanup();
    }
    emitBench({ name: "memory.done", count });
  });
}
