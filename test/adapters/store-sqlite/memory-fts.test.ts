import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { projectTemp } from "../../support/project-temp.ts";
import { dirname, join } from "node:path";
import { sanitizeFtsTerms } from "../../../src/adapters/store-sqlite/fts-query.ts";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import {
  createMemorySearchIndex,
  memoryFtsPath,
} from "../../../src/adapters/store-sqlite/memory-fts.ts";
import type { FtsIndexDoc } from "../../../src/ports/memory-search-index.ts";
import { loadEntry, memoryState } from "../../blocks/memory/lib.ts";
function searchStore(dbPath: string, query: string, filters: object = {}) {
  const db = new Database(dbPath, { readonly: true });
  const state = memoryState();
  try {
    for (const row of db
      .query(
        "SELECT key,body FROM state_records WHERE namespace='forge/memory'",
      )
      .all() as { key: string; body: string }[]) {
      state.put(row.key, (JSON.parse(row.body) as { value: unknown }).value, {
        expectRevision: 0,
      });
    }
  } finally {
    db.close();
  }
  const searchIndex = createMemorySearchIndex({
    deviceRoot: dirname(dbPath),
    storePaths: new Map([["device", dbPath]]),
  });
  return loadEntry("memory")["memory.search"]!({
    input: { level: "device", query, ...filters },
    config: {},
    services: { state, levels: state, searchIndex },
  });
}
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0).reverse())
    rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = "forge-fts-"): string {
  const dir = mkdtempSync(join(projectTemp(), prefix));
  temps.push(dir);
  return dir;
}

function seedStore(
  dir: string,
  opts: {
    readonly withGeneration?: boolean;
    readonly notes?: readonly {
      readonly number: number;
      readonly text: string;
      readonly tags?: readonly string[];
      readonly deleted?: boolean;
      readonly forgottenText?: string;
      readonly previousText?: string;
      readonly rejectedText?: string;
      readonly proposalText?: string;
      readonly proposalTags?: readonly string[];
    }[];
  } = {},
): string {
  const dbPath = join(dir, "records.sqlite");
  const db = new Database(dbPath);
  db.exec(
    "CREATE TABLE IF NOT EXISTS state_records (namespace TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0), body TEXT NOT NULL, PRIMARY KEY(namespace,key))",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS state_events (sequence INTEGER PRIMARY KEY, namespace TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL)",
  );
  db.exec(
    "CREATE TABLE state_namespace_watermarks(namespace TEXT PRIMARY KEY,sequence INTEGER); CREATE TRIGGER retention_event AFTER INSERT ON state_events BEGIN INSERT OR REPLACE INTO state_namespace_watermarks VALUES(NEW.namespace,NEW.sequence); END",
  );
  if (opts.withGeneration !== false) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS state_store_generation (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL, generation INTEGER NOT NULL)",
    );
    db.query(
      "INSERT INTO state_store_generation (id, identity, generation) VALUES (1, ?, 1)",
    ).run("0123456789abcdef0123456789abcdef");
  }
  const putRec = db.prepare(
    "INSERT INTO state_records (namespace, key, revision, body) VALUES ('forge/memory', ?, 1, ?)",
  );
  const putEvt = db.prepare(
    "INSERT INTO state_events (sequence, namespace, key, body) VALUES (?, 'forge/memory', ?, '{}')",
  );
  let seq = 0;
  for (const note of opts.notes ?? []) {
    seq += 1;
    const key = `note/${String(note.number).padStart(9, "0")}`;
    const value = {
      text: note.deleted ? "" : note.text,
      tags: note.tags ?? ["fact"],
      links: [],
      previous: note.previousText
        ? [{ revision: 1, text: note.previousText }]
        : [],
      ...(note.deleted
        ? {
            deleted: true,
            forgotten: {
              text: note.forgottenText ?? note.text,
              tags: [],
              links: [],
              previous: [],
            },
          }
        : {}),
      ...(note.rejectedText
        ? {
            rejectedProposals: [
              {
                text: note.rejectedText,
                tags: [],
                links: [],
                at: "2026-10-01T00:00:00Z",
              },
            ],
          }
        : {}),
      ...(note.proposalText
        ? {
            proposal: {
              text: note.proposalText,
              tags: note.proposalTags ?? [],
              links: [],
              at: "2026-10-01T00:00:00Z",
            },
          }
        : {}),
    };
    putRec.run(
      key,
      JSON.stringify({ value, updatedAt: "2026-10-01T00:00:00Z" }),
    );
    putEvt.run(seq, key);
  }
  putRec.finalize();
  putEvt.finalize();
  db.close();
  return dbPath;
}

function pageOf(docs: readonly FtsIndexDoc[]) {
  return (after: number, limit: number) => {
    const slice = docs.filter((d) => d.number > after).slice(0, limit);
    return Promise.resolve({
      docs: slice,
      lastNumber: slice.at(-1)?.number ?? after,
      done: slice.length < limit,
    });
  };
}

function sidecarBytes(path: string): Buffer {
  return Buffer.concat(
    ["", "-wal", "-shm", "-journal"]
      .map((s) => path + s)
      .filter((p) => existsSync(p))
      .map((p) => readFileSync(p)),
  );
}

test("sanitizeFtsTerms escapes C++, C#, quotes, unbalanced quotes, FTS operators, colons, NULs and enforces the 32-term cap", () => {
  expect(sanitizeFtsTerms(["c++"])).toBe('"c++"');
  expect(sanitizeFtsTerms(["c#"])).toBe('"c#"');
  expect(sanitizeFtsTerms(['"c++"'])).toBe('"""c++"""');
  expect(sanitizeFtsTerms(["unclosed"])).toBe('"unclosed"');
  expect(sanitizeFtsTerms(["not", "or", "and", "near"])).toBe(
    '"not" OR "or" OR "and" OR "near"',
  );
  expect(sanitizeFtsTerms(["foo:bar"])).toBe('"foo:bar"');
  expect(sanitizeFtsTerms(["a\0b"])).toBe('"ab"');
  expect(sanitizeFtsTerms(["", "   "])).toBeUndefined();
  expect(sanitizeFtsTerms(["æ°´"])).toBe('"æ°´"');
  expect(sanitizeFtsTerms(["dup", "dup"])).toBe('"dup"');
  const many = Array.from({ length: 33 }, (_, i) => `term${i}`);
  expect(sanitizeFtsTerms(many)).toBeUndefined();
}, 30_000);

test("fts5 sidecar finds C++, C#, quoted phrases, CJK single char, digits, hyphenated identifiers and stems", async () => {
  const dir = makeTempDir();
  const docs: FtsIndexDoc[] = [
    { number: 1, text: "Modern C++ compiler notes", tags: ["fact"] },
    { number: 2, text: "Dotnet C# runtime guide", tags: ["fact"] },
    { number: 3, text: "Exact quoted phrase match", tags: ["fact"] },
    { number: 4, text: "æ°´ is water in Japanese", tags: ["fact"] },
    { number: 5, text: "Level 7 cache tuning", tags: ["fact"] },
    { number: 6, text: "Adapter store-sqlite details", tags: ["fact"] },
    { number: 7, text: "Running unit tests quickly", tags: ["fact"] },
    { number: 8, text: "C programming reference", tags: ["fact"] },
  ];
  const dbPath = seedStore(dir, { notes: docs });
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", dbPath]]),
  });
  expect(await index.sync("device", pageOf(docs))).toBe(true);
  const find = async (terms: readonly string[]) => {
    const res = await index.query("device", { terms });
    expect(res.status).toBe("ok");
    return res.status === "ok" ? res.hits.map((h) => h.number) : [];
  };
  expect(await find(["c++"])).toEqual([1]);
  expect(await find(["c#"])).toEqual([2]);
  expect(await find(["quoted", "phrase"])).toEqual([3]);
  expect(await find(["æ°´"])).toEqual([4]);
  expect(await find(["7"])).toEqual([5]);
  expect(await find(["store", "sqlite"])).toEqual([6]);
  expect(await find(["test"])).toEqual([7]);
  expect(await find(["c"])).toEqual([8]);
  expect((await index.query("device", { terms: [] })).status).toBe(
    "unavailable",
  );
}, 30_000);

test("fts5 sidecar caps query hits with SQL limit and offset and reports hasMore", async () => {
  const dir = makeTempDir();
  const docs: FtsIndexDoc[] = Array.from({ length: 5 }, (_, i) => ({
    number: i + 1,
    text: `sharedterm note ${i + 1}`,
    tags: ["fact"],
  }));
  const dbPath = seedStore(dir, { notes: docs });
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", dbPath]]),
  });
  expect(await index.sync("device", pageOf(docs))).toBe(true);

  const p1 = await index.query("device", {
    terms: ["sharedterm"],
    limit: 2,
    offset: 0,
  });
  const p2 = await index.query("device", {
    terms: ["sharedterm"],
    limit: 2,
    offset: 2,
  });
  const p3 = await index.query("device", {
    terms: ["sharedterm"],
    limit: 2,
    offset: 4,
  });
  expect(p1.status === "ok" && [p1.hits.length, p1.hasMore]).toEqual([2, true]);
  expect(p2.status === "ok" && [p2.hits.length, p2.hasMore]).toEqual([2, true]);
  expect(p3.status === "ok" && [p3.hits.length, p3.hasMore]).toEqual([
    1,
    false,
  ]);
  const all = [
    ...(p1.status === "ok" ? p1.hits : []),
    ...(p2.status === "ok" ? p2.hits : []),
    ...(p3.status === "ok" ? p3.hits : []),
  ].map((h) => h.number);
  expect(new Set(all).size).toBe(5);
}, 30_000);

test("fts5 sidecar creates zero tables or migrations in state.sqlite and rebuilds cleanly after corruption or user_version bump", async () => {
  const dir = makeTempDir();
  const docs: FtsIndexDoc[] = [
    { number: 1, text: "alpha beacon", tags: ["fact"] },
  ];
  const dbPath = seedStore(dir, { notes: docs });
  const before = new Database(dbPath, { readonly: true });
  const tablesBefore = before
    .query(
      "SELECT name FROM sqlite_schema WHERE type IN ('table','view') ORDER BY name",
    )
    .all();
  before.close();

  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", dbPath]]),
  });
  expect(await index.sync("device", pageOf(docs))).toBe(true);

  const after = new Database(dbPath, { readonly: true });
  const tablesAfter = after
    .query(
      "SELECT name FROM sqlite_schema WHERE type IN ('table','view') ORDER BY name",
    )
    .all();
  after.close();
  expect(tablesAfter).toEqual(tablesBefore);

  const sidecar = memoryFtsPath(dir, "device");
  writeFileSync(sidecar, Buffer.from("not a sqlite database at all"));
  expect((await index.query("device", { terms: ["alpha"] })).status).toBe(
    "stale",
  );
  expect(await index.sync("device", pageOf(docs))).toBe(true);
  expect((await index.query("device", { terms: ["alpha"] })).status).toBe("ok");

  const bump = new Database(sidecar);
  bump.exec("PRAGMA user_version = 99");
  bump.close();
  expect((await index.query("device", { terms: ["alpha"] })).status).toBe(
    "stale",
  );
  expect(await index.sync("device", pageOf(docs))).toBe(true);
  expect((await index.query("device", { terms: ["alpha"] })).status).toBe("ok");
}, 30_000);

test("fts5 sidecar purge removes db, wal, shm, journal and rebuild files for that store key without touching other keys", async () => {
  const dir = makeTempDir();
  const secret = "forgottenplaintext9876";
  const docs: FtsIndexDoc[] = [
    { number: 1, text: `note with ${secret}`, tags: ["fact"] },
  ];
  const dbPath = seedStore(dir, { notes: docs });
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", dbPath]]),
  });
  expect(await index.sync("device", pageOf(docs))).toBe(true);
  const sidecar = memoryFtsPath(dir, "device");
  const otherRebuild = `${memoryFtsPath(dir, "project/0123456789abcdef")}.rebuild-999-keep`;
  const ownRebuild = `${sidecar}.rebuild-999-dead`;
  for (const suffix of ["-wal", "-shm", "-journal"])
    writeFileSync(sidecar + suffix, Buffer.from(`stale ${secret}`));
  writeFileSync(ownRebuild, Buffer.from(`rebuild ${secret}`));
  writeFileSync(otherRebuild, Buffer.from("keep other store"));
  expect(sidecarBytes(sidecar).toString("utf8")).toContain(secret);
  const purged = await index.purge("device");
  expect(purged.ok).toBe(true);
  for (const suffix of ["", "-wal", "-shm", "-journal"])
    expect(existsSync(sidecar + suffix)).toBe(false);
  expect(existsSync(ownRebuild)).toBe(false);
  expect(existsSync(otherRebuild)).toBe(true);
  expect(sidecarBytes(sidecar).length).toBe(0);
}, 30_000);

test("fts5 sidecar skips deleted, forgotten, previous and rejectedProposals fields during rebuild", async () => {
  const dir = makeTempDir();
  const dbPath = seedStore(dir, {
    notes: [
      {
        number: 1,
        text: "livecanary",
        previousText: "previoussecret",
        rejectedText: "rejectedsecret",
        proposalText: "proposaltextvisible",
        proposalTags: ["pendingtag"],
      },
      {
        number: 2,
        text: "deletedsecret",
        deleted: true,
        forgottenText: "forgottensecret",
      },
    ],
  });
  expect(await searchStore(dbPath, "livecanary")).toMatchObject({ matched: 1 });
  const raw = sidecarBytes(memoryFtsPath(dir, "device")).toString("utf8");
  expect(raw).toContain("livecanary");
  expect(raw).toContain("proposaltextvisible");
  for (const banned of [
    "previoussecret",
    "rejectedsecret",
    "deletedsecret",
    "forgottensecret",
  ])
    expect(raw).not.toContain(banned);
}, 30_000);

test("fts5 adapter degrades cleanly to unavailable when cache directory is unwritable without creating repo files", async () => {
  const dir = makeTempDir();
  const repoDir = makeTempDir("forge-fts-repo-");
  const dbPath = seedStore(repoDir, {
    notes: [{ number: 1, text: "unwritable cache test", tags: ["fact"] }],
  });
  writeFileSync(join(dir, "cache"), "blocker");
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", dbPath]]),
  });
  expect(
    await index.sync(
      "device",
      pageOf([{ number: 1, text: "unwritable cache test", tags: ["fact"] }]),
    ),
  ).toBe(false);
  expect(readdirSync(repoDir)).toEqual(["records.sqlite"]);
}, 30_000);

test("fts5 sidecar purge failure warns, serves no hits from the locked file and retries removal on next search", async () => {
  const dir = makeTempDir();
  const docs: FtsIndexDoc[] = [
    { number: 1, text: "lockedcanary", tags: ["fact"] },
  ];
  const dbPath = seedStore(dir, { notes: docs });
  let locked = true;
  const warnings: { code: string; message: string }[] = [];
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", dbPath]]),
    warn: (w) => warnings.push(w),
    removeFile: (path) => {
      if (locked) {
        const err = new Error("resource busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      rmSync(path, { force: true });
    },
  });
  expect(await index.sync("device", pageOf(docs))).toBe(true);
  const sidecar = memoryFtsPath(dir, "device");
  expect(existsSync(sidecar)).toBe(true);

  const purged = await index.purge("device");
  expect(purged.ok).toBe(false);
  expect(purged.warning?.code).toBe("MEMORY_INDEX_PURGE_FAILED");
  expect(warnings.some((w) => w.code === "MEMORY_INDEX_PURGE_FAILED")).toBe(
    true,
  );
  expect(existsSync(sidecar)).toBe(true);

  expect(
    (await index.query("device", { terms: ["lockedcanary"] })).status,
  ).toBe("unavailable");

  locked = false;
  expect(
    (await index.query("device", { terms: ["lockedcanary"] })).status,
  ).toBe("stale");
  expect(existsSync(sidecar)).toBe(false);
}, 30_000);

test("fts5 sidecar aborts rebuild when a forget commits during sync or removes its live rebuild file", async () => {
  const dir = makeTempDir();
  const docs: FtsIndexDoc[] = [
    { number: 1, text: "racecanary", tags: ["fact"] },
  ];
  const dbPath = seedStore(dir, { notes: docs });
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", dbPath]]),
  });
  const sidecar = memoryFtsPath(dir, "device");
  const raced = await index.sync("device", async (after, limit) => {
    const db = new Database(dbPath);
    db.query(
      "UPDATE state_records SET revision = 2, body = ? WHERE namespace='forge/memory' AND key='note/000000001'",
    ).run(
      JSON.stringify({
        value: { text: "", tags: [], links: [], previous: [], deleted: true },
        updatedAt: "2026-10-02T00:00:00Z",
      }),
    );
    db.query(
      "INSERT INTO state_events (sequence, namespace, key, body) VALUES (2, 'forge/memory', 'note/000000001', '{}')",
    ).run();
    db.close();
    await index.purge("device");
    return pageOf(docs)(after, limit);
  });
  expect(raced).toBe(false);
  expect(existsSync(sidecar)).toBe(false);
  expect(sidecarBytes(sidecar).toString("utf8")).not.toContain("racecanary");

  const dir2 = makeTempDir();
  const dbPath2 = seedStore(dir2, { notes: docs });
  const index2 = createMemorySearchIndex({
    deviceRoot: dir2,
    storePaths: new Map([["device", dbPath2]]),
  });
  const removedLive = await index2.sync("device", async (after, limit) => {
    await index2.purge("device");
    return pageOf(docs)(after, limit);
  });
  expect(removedLive).toBe(false);
  expect(existsSync(memoryFtsPath(dir2, "device"))).toBe(false);
}, 30_000);

test("fts5 sidecar ignores a stale index left behind after a crash between forget and removal", async () => {
  const dir = makeTempDir();
  const docs: FtsIndexDoc[] = [
    { number: 1, text: "crashcanary", tags: ["fact"] },
  ];
  const dbPath = seedStore(dir, { notes: docs });
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", dbPath]]),
  });
  expect(await index.sync("device", pageOf(docs))).toBe(true);
  const sidecar = memoryFtsPath(dir, "device");
  expect(sidecarBytes(sidecar).toString("utf8")).toContain("crashcanary");

  const db = new Database(dbPath);
  db.query(
    "UPDATE state_records SET revision = 2, body = ? WHERE namespace='forge/memory' AND key='note/000000001'",
  ).run(
    JSON.stringify({
      value: {
        text: "",
        tags: [],
        links: [],
        previous: [],
        deleted: true,
        forgotten: {
          text: "crashcanary",
          tags: ["fact"],
          links: [],
          previous: [],
        },
      },
      updatedAt: "2026-10-02T00:00:00Z",
    }),
  );
  db.query(
    "INSERT INTO state_events (sequence, namespace, key, body) VALUES (2, 'forge/memory', 'note/000000001', '{}')",
  ).run();
  db.close();

  expect((await index.query("device", { terms: ["crashcanary"] })).status).toBe(
    "stale",
  );
  expect(
    await index.sync("device", () => {
      throw new Error("reader stopped");
    }),
  ).toBe(false);
  expect(existsSync(sidecar)).toBe(false);
  expect(await index.sync("device", pageOf([]))).toBe(false);
  expect(existsSync(sidecar)).toBe(false);
}, 30_000);

test("fts5 sidecar creates no cache file for an empty or pre-013 store", async () => {
  const emptyDir = makeTempDir();
  const emptyDb = seedStore(emptyDir, { notes: [] });
  const emptyIndex = createMemorySearchIndex({
    deviceRoot: emptyDir,
    storePaths: new Map([["device", emptyDb]]),
  });
  const emptyRes = await emptyIndex.query("device", { terms: ["anything"] });
  expect(emptyRes).toEqual({
    status: "ok",
    hits: [],
    scanned: 0,
    maxNumber: 0,
    hasMore: false,
  });
  expect(existsSync(join(emptyDir, "cache"))).toBe(false);

  const oldDir = makeTempDir();
  const oldDb = seedStore(oldDir, {
    withGeneration: false,
    notes: [{ number: 1, text: "legacy note", tags: ["fact"] }],
  });
  const oldIndex = createMemorySearchIndex({
    deviceRoot: oldDir,
    storePaths: new Map([["device", oldDb]]),
  });
  const oldRes = await oldIndex.query("device", { terms: ["legacy"] });
  expect(oldRes.status).toBe("unavailable");
  expect(existsSync(join(oldDir, "cache"))).toBe(false);
}, 30_000);

test("a fresh reader sweeps abandoned builds before serving and refuses locked leftovers", async () => {
  const dir = makeTempDir();
  const docs = [{ number: 1, text: "marble", tags: ["fact"] }];
  const options = {
    deviceRoot: dir,
    storePaths: new Map([["device", seedStore(dir, { notes: docs })]]),
  };
  expect(
    await createMemorySearchIndex(options).sync("device", pageOf(docs)),
  ).toBe(true);
  const leftover = memoryFtsPath(dir, "device") + ".rebuild-999-leftover";
  writeFileSync(leftover, "obsolete");
  const locked = createMemorySearchIndex({
    ...options,
    removeFile() {
      throw new Error("locked");
    },
  });
  expect((await locked.query("device", { terms: ["marble"] })).status).toBe(
    "unavailable",
  );
  expect(
    (
      await createMemorySearchIndex(options).query("device", {
        terms: ["marble"],
      })
    ).status,
  ).toBe("ok");
  expect(existsSync(leftover)).toBe(false);
}, 30000);
test("index normalizes text and tags in both versions", async () => {
  const dir = makeTempDir();
  const docs = [
    {
      number: 1,
      text: "Ｆｏｒｇｅ",
      tags: ["ＭＡＲＢＬＥ"],
      proposalText: "ＺＩＲＣＯＮ",
      proposalTags: ["ＣＯＢＡＬＴ"],
    },
  ];
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", seedStore(dir, { notes: docs })]]),
  });
  expect(await index.sync("device", pageOf(docs))).toBe(true);
  for (const term of ["forge", "marble", "zircon", "cobalt"])
    expect(await index.query("device", { terms: [term] })).toMatchObject({
      hits: [{ number: 1 }],
    });
}, 30000);
test("porter and tag matches serve the matching version only within its scope and expiry", async () => {
  const dir = makeTempDir();
  const dbPath = seedStore(dir, {
    notes: [
      {
        number: 1,
        text: "running marathon",
        tags: ["granite"],
        proposalText: "pending zircon",
        proposalTags: ["cobalt"],
      },
    ],
  });
  const db = new Database(dbPath);
  db.exec(
    "UPDATE state_records SET body=json_set(body,'$.value.scope','alpha','$.value.proposal.scope','beta','$.value.versionApproval.by','owner','$.value.versionApproval.quote','approved','$.value.versionApproval.at','2026-01-01T00:00:00Z')",
  );
  db.close();
  for (const term of ["run", "granite"])
    expect(await searchStore(dbPath, term)).toMatchObject({
      hits: [{ snippet: { text: "running marathon" }, trust: "owner" }],
    });
  expect(await searchStore(dbPath, "zircon", { scope: "alpha" })).toMatchObject(
    { hits: [] },
  );
  expect(await searchStore(dbPath, "cobalt", { scope: "beta" })).toMatchObject({
    hits: [
      {
        snippet: { text: "pending zircon" },
        trust: "unreviewed",
        scope: "beta",
      },
    ],
  });
  const edit = new Database(dbPath);
  edit.exec(
    "UPDATE state_records SET body=json_set(body,'$.value.proposal.validTo','2000-01-01T00:00:00Z')",
  );
  edit.close();
  expect(await searchStore(dbPath, "zircon")).toMatchObject({ hits: [] });
}, 30000);
test("unrelated namespace events keep the index current", async () => {
  const dir = makeTempDir();
  const docs = [{ number: 1, text: "marble", tags: ["fact"] }];
  const path = seedStore(dir, { notes: docs });
  const index = createMemorySearchIndex({
    deviceRoot: dir,
    storePaths: new Map([["device", path]]),
  });
  expect(await index.sync("device", pageOf(docs))).toBe(true);
  const opened = await createSqliteStore(dir).open({ path, readOnly: false });
  if (!opened.ok) throw new Error("Store did not open");
  const db = opened.handle.value;
  db.transaction(() =>
    db.run("INSERT INTO state_events VALUES(2,'other','x','{}')", []),
  );
  expect(
    db.get("SELECT generation FROM state_store_generation WHERE id=1", []),
  ).toEqual({ generation: 2n });
  await opened.handle.close();
  expect((await index.query("device", { terms: ["marble"] })).status).toBe(
    "ok",
  );
}, 30000);

test("a second reader never sweeps an active rebuild", async () => {
  const dir = makeTempDir();
  const docs = [{ number: 1, text: "marble", tags: ["fact"] }];
  const options = {
    deviceRoot: dir,
    storePaths: new Map([["device", seedStore(dir, { notes: docs })]]),
  };
  const writer = createMemorySearchIndex(options);
  const reader = createMemorySearchIndex(options);
  let status: string | undefined;
  const synced = await writer.sync("device", async (after, limit) => {
    status = (await reader.query("device", { terms: ["marble"] })).status;
    return pageOf(docs)(after, limit);
  });
  expect(status).toBe("unavailable");
  expect(synced).toBe(true);
  expect(await reader.query("device", { terms: ["marble"] })).toMatchObject({
    hits: [{ number: 1 }],
  });
}, 30000);
test("hash prefixes split like query tokens and keep C# intact", async () => {
  const dir = makeTempDir();
  const path = seedStore(dir, {
    notes: [{ number: 1, text: "#marble C#", tags: ["#granite"] }],
  });
  for (const query of ["marble", "granite", "C#"])
    expect(await searchStore(path, query)).toMatchObject({ matched: 1 });
}, 30000);

test("first search commits the index schema and notes together", async () => {
  const path = seedStore(makeTempDir(), {
    notes: [{ number: 1, text: "wren" }],
  });
  const exec = spyOn(Database.prototype, "exec");
  try {
    expect(await searchStore(path, "wren")).toMatchObject({ matched: 1 });
    let transaction = false;
    let commits = 0;
    for (const [sql] of exec.mock.calls) {
      for (const statement of sql.split(";").map((part) => part.trim())) {
        if (statement === "BEGIN") transaction = true;
        if (statement.startsWith("CREATE ") && !transaction) commits++;
        if (statement === "COMMIT") {
          commits++;
          transaction = false;
        }
      }
    }
    expect(commits).toBe(1);
  } finally {
    exec.mockRestore();
  }
}, 30_000);
