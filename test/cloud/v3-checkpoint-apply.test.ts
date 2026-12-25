import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { issueDigest } from "../../src/blocks/work/v3-issue-digest.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
} from "../../src/core/config/pointer.ts";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  archivedCheck,
  checkpointV3,
  digestImageProjection,
  MAX_APPLY_TOUCHED_BUCKETS,
  touchedBucketCount,
} from "../../cloud/src/v3-checkpoint.ts";
import {
  append,
  bucketOf,
  type PortableBackingPages,
  portableRosterPins,
  publishPortableBacking,
  publishV3,
  recoverV3,
  unavailable,
} from "../../cloud/src/v3-store.ts";
import { fixture, probe } from "./v3-project.fixture.ts";

const timeout = 30_000;
const time = Date.parse("2026-12-25T00:00:00.000Z");
const BUCKETS = 32;
const ROW_WRITE_LIMIT = 70;
const STAGE_TABLES = ["cloud_v3_checkpoint", "cloud_v3_checkpoint_pages"];

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

const range = (first: number, count: number) =>
  Array.from({ length: count }, (_value, index) => first + index);

function recordKeys(
  ordinals: readonly number[],
  count = ordinals.length,
  after = 0,
) {
  const waiting = range(0, count).map(
    (index) => ordinals[index % ordinals.length]!,
  );
  const keys: string[] = [];
  for (let n = after + 1; waiting.length > 0; n++) {
    const at = waiting.indexOf(bucketOf("record", `r${n}`, BUCKETS));
    if (at === -1) continue;
    waiting.splice(at, 1);
    keys.push(`r${n}`);
  }
  return keys;
}

function outcomeInput(ordinal: number) {
  for (let nonce = 0; ; nonce++) {
    const input = digestValue({ nonce });
    if (bucketOf("outcome", `c2:${input.slice(7)}`, BUCKETS) === ordinal)
      return input;
  }
}

function applyCommit(keys: readonly string[], outcomeOrdinal: number) {
  const updatedAt = new Date(time).toISOString();
  const events = keys.map((key) => {
    const value = {
      prefix: "forge",
      id: `work-${key.slice(1)}`,
      title: `Issue ${key}`,
      status: "open",
      labels: [],
      dependsOn: [],
      createdAt: updatedAt,
    };
    const digest = issueDigest(value, "forge");
    return { op: "put", key, prefix: "forge", revision: 1, value, digest };
  });
  const input = outcomeInput(outcomeOrdinal);
  const scope = { version: 2, principal: digestValue("writer") };
  const items = events.map(({ key, revision, digest }) => ({
    key,
    revision,
    digest,
  }));
  return {
    operation: "issue.apply",
    time,
    events,
    changes: events.map(({ key, revision, value }) => ({
      key,
      value: { revision, value, updatedAt },
    })),
    outcome: {
      id: `c2:${input.slice(7)}`,
      scope: { ...scope, family: "command" },
      fingerprint: canonicalJson({ scope, input }),
      retryUntil: time + 86_400_000,
      status: "ok",
      result: { applied: events.length, items },
    },
  };
}

function ordinaryCommit(key: string) {
  const value = { note: key };
  return {
    operation: "fixture.put",
    time,
    events: [{ key, revision: 1, value }],
    changes: [{ key, value: { revision: 1, value } }],
  };
}

async function openProject() {
  const f = fixture();
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const seal = f.seal();
  let backing: PortableBackingPages | undefined;
  const read = () =>
    recoverV3(
      db,
      seal,
      archivedCheck(db, {
        admit: Project.admitLeaseRequest,
        failure: unavailable,
        backing,
      }),
    );
  const turn = (minimumBuckets?: number) =>
    checkpointV3(
      db,
      seal,
      f.storage,
      undefined,
      () => undefined,
      Project.admitLeaseRequest,
      undefined,
      undefined,
      backing,
      BUCKETS,
      minimumBuckets,
    );
  const write = (...frames: unknown[]) => {
    const image = read();
    append(db, seal, image, frames);
    publishV3(image);
  };
  const pageRows = () =>
    f.db
      .query<{ id: string; body: string }, []>(
        "SELECT id, body FROM cloud_v3_pages",
      )
      .all();
  const directories = () =>
    read().root.pages.filter(({ kind }) => kind === "directory").length;
  for (let grown = 0; grown < 8 && directories() < BUCKETS; grown++)
    await turn(BUCKETS);
  expect(directories()).toBe(BUCKETS);

  const schemaTables = () =>
    f.db
      .query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_schema")
      .get()!.n;
  const changes = () =>
    f.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
  let rowWrites = 0;
  let stopped = false;
  const execute = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    if (stopped) throw new Error("project stopped");
    const before = { changes: changes(), tables: schemaTables() };
    const cursor = execute(statement, ...bindings);
    rowWrites +=
      changes() - before.changes + Math.abs(schemaTables() - before.tables);
    return cursor;
  };
  const measuredTurn = async () => {
    rowWrites = 0;
    const result = await turn();
    return { ...result, rowWrites };
  };
  return {
    f,
    read,
    write,
    directories,
    measuredTurn,
    async drain() {
      const turns: Awaited<ReturnType<typeof measuredTurn>>[] = [];
      do turns.push(await measuredTurn());
      while (turns.at(-1)!.more && turns.length < 12);
      expect(turns.at(-1)!.more).toBe(false);
      expect(directories()).toBe(BUCKETS);
      return turns;
    },
    moveToR2() {
      const { root } = read();
      const body = canonicalJson(root);
      const pins = new Map(root.pages.map(({ id, hash }) => [id, hash]));
      const pages = new Map(pageRows().map((page) => [page.id, page.body]));
      const manifestHash = digestBytes("portable manifest");
      const r2Key = "portable/5/fixture";
      publishPortableBacking(
        db,
        body,
        r2Key,
        manifestHash,
        portableRosterPins(root),
      );
      f.db.run("DELETE FROM cloud_v3_pages");
      backing = { r2Key, manifestHash, pages, pins };
    },
    async crashAfterStaging() {
      const { sync } = f.storage;
      f.storage.sync = () => {
        stopped = true;
        return Promise.resolve();
      };
      await expect(turn()).rejects.toThrow("project stopped");
      stopped = false;
      if (sync === undefined) delete f.storage.sync;
      else f.storage.sync = sync;
      expect(
        f.db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'cloud_v3_checkpoint%' ORDER BY name",
          )
          .all()
          .map(({ name }) => name),
      ).toEqual(STAGE_TABLES);
    },
  };
}

const fullBatch = () => applyCommit(recordKeys(range(0, 12), 100), 12);
const ordinaryNeighbours = (batch: ReturnType<typeof fullBatch>) => {
  const last = Number(batch.events.at(-1)!.key.slice(1));
  return recordKeys(range(13, 11), 11, last).map((key) => ordinaryCommit(key));
};

test(
  "three waiting apply commits of eight buckets drain in three turns within the row write limit",
  async () => {
    const p = await openProject();
    using _db = p.f.db;
    const batches = [0, 8, 16].map((first) =>
      applyCommit(recordKeys(range(first, 7)), first + 7),
    );
    p.write(...batches);
    const turns = await p.drain();
    expect(
      turns.map(({ coveredHead, rowWrites }) => [coveredHead, rowWrites]),
    ).toEqual([
      [1, 41],
      [2, 41],
      [3, 41],
    ]);
  },
  timeout,
);

test(
  "an apply commit between ordinary commits gets its own turn and leaves the same state",
  async () => {
    const p = await openProject();
    using _db = p.f.db;
    p.write(
      ordinaryCommit("r1"),
      applyCommit(["r2", "r3"], 5),
      ordinaryCommit("r4"),
    );
    const folded = p.read();
    const expected = digestImageProjection(folded);
    const turns = await p.drain();
    expect(turns.map(({ coveredHead }) => coveredHead)).toEqual([1, 2, 3]);
    expect(turns.at(-1)!.projectionDigest).toBe(expected);
    const drained = p.read();
    expect(digestImageProjection(drained)).toBe(expected);
    for (const field of ["head", "eventWatermark", "recordFloor"] as const)
      expect(drained[field]).toBe(folded[field]);
  },
  timeout,
);

for (const [storage, rowWrites] of [
  ["SQL", 61],
  ["R2", 62],
] as const) {
  test(
    `a 100-issue batch at the bucket limit stays within the row write limit on ${storage}`,
    async () => {
      const p = await openProject();
      using _db = p.f.db;
      if (storage === "R2") p.moveToR2();
      const batch = fullBatch();
      expect(
        touchedBucketCount(
          batch.events.map(({ key }) => key),
          batch.outcome.id,
          BUCKETS,
        ),
      ).toBe(MAX_APPLY_TOUCHED_BUCKETS);
      p.write(batch, ...ordinaryNeighbours(batch));
      const turn = await p.measuredTurn();
      expect(turn).toMatchObject({ coveredHead: 1, more: true, rowWrites });
      expect(turn.rowWrites).toBeLessThanOrEqual(ROW_WRITE_LIMIT);
      expect(p.directories()).toBe(BUCKETS);
    },
    timeout,
  );

  test(
    `a crash after staging lets the same batch finish within the row write limit on ${storage}`,
    async () => {
      const p = await openProject();
      using _db = p.f.db;
      if (storage === "R2") p.moveToR2();
      const batch = fullBatch();
      p.write(batch, ...ordinaryNeighbours(batch));
      await p.crashAfterStaging();
      expect(p.read().root.coveredHead).toBe(0);
      const turn = await p.measuredTurn();
      expect(turn).toMatchObject({
        coveredHead: 1,
        rowWrites: rowWrites + STAGE_TABLES.length,
      });
      expect(turn.rowWrites).toBeLessThanOrEqual(ROW_WRITE_LIMIT);
      expect(p.read().root.coveredHead).toBe(1);
    },
    timeout,
  );
}

for (const [name, tamper] of [
  ["title", (body: string) => body.replaceAll("Issue r1", "Forged r1")],
  [
    "operation",
    (body: string) => body.replace('"issue.apply"', '"fixture.put"'),
  ],
  ["JSON", (body: string) => body.slice(1)],
] as const) {
  test(
    `an apply commit with a tampered ${name} fails verification`,
    async () => {
      const p = await openProject();
      using _db = p.f.db;
      p.write(applyCommit(["r1"], 5), ordinaryCommit("r2"));
      const { body } = p.f.db
        .query<{ body: string }, []>(
          "SELECT body FROM cloud_v3_commits WHERE sequence=1",
        )
        .get()!;
      const forged = tamper(body);
      expect(forged).not.toBe(body);
      p.f.db.run("UPDATE cloud_v3_commits SET body=? WHERE sequence=1", [
        forged,
      ]);
      await expect(p.measuredTurn()).rejects.toThrow(
        "Cloud v3 checkpoint cannot be verified within one turn",
      );
      expect(
        JSON.parse(
          p.f.db
            .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
            .get()!.body,
        ),
      ).toMatchObject({ coveredHead: 0 });
    },
    timeout,
  );
}

test(
  "the touched bucket count merges shared buckets at 32 and 512 buckets",
  () => {
    const keys = range(1, 4_000).map((n) => `r${n}`);
    const outcome = "c2:outcome";
    for (const buckets of [32, 512]) {
      const own = bucketOf("outcome", outcome, buckets);
      const at = (key: string) => bucketOf("record", key, buckets);
      const first = keys.find((key) => at(key) !== own)!;
      const twin = keys.find((key) => key !== first && at(key) === at(first))!;
      const apart = keys.find((key) => ![own, at(first)].includes(at(key)))!;
      const count = (...records: string[]) =>
        touchedBucketCount(records, outcome, buckets);
      expect(count()).toBe(1);
      expect(count(first)).toBe(2);
      expect(count(first, twin)).toBe(2);
      expect(count(first, twin, apart)).toBe(3);
    }
    const low = keys.find(
      (key) =>
        bucketOf("record", key, 32) === bucketOf("outcome", outcome, 32) &&
        bucketOf("record", key, 512) !== bucketOf("outcome", outcome, 512),
    )!;
    expect(touchedBucketCount([low], outcome, 32)).toBe(1);
    expect(touchedBucketCount([low], outcome, 512)).toBe(2);
  },
  timeout,
);

test(
  "twelve ordinary commits still go in one turn",
  async () => {
    const p = await openProject();
    using _db = p.f.db;
    p.write(...recordKeys(range(0, 12)).map((key) => ordinaryCommit(key)));
    const turns = await p.drain();
    expect(turns.map(({ coveredHead }) => coveredHead)).toEqual([12]);
    expect(turns[0]!.rowWrites).toBe(68);
  },
  timeout,
);
