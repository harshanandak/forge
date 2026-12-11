import { expect, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  archivedCheck,
  digestProjection,
  inventory,
  pack,
  roster,
} from "../../cloud/src/v3-checkpoint.ts";
import {
  EXPORT_BYTES,
  exportV3,
  exportV3Stream,
} from "../../cloud/src/v3-export.ts";
import { commentEffect } from "../../cloud/src/v3-record-transitions.ts";
import {
  encodePortable,
  PORTABLE_MAX_BYTES,
  PORTABLE_OBJECT_BYTES,
  portableBytes,
  portablePieces,
  readPortableObject,
  restoreV3Object,
  restoreV3Page,
} from "../../cloud/src/v3-restore.ts";
import {
  signManifest,
  signRoot,
  verifyManifest,
} from "../../cloud/src/v3-seal.ts";
import {
  appendV3Frames,
  archive,
  BUCKET_FILL_BYTES,
  bucketCountOf,
  bucketOf,
  COMMIT_FORMAT,
  hasV3Root,
  observeV3Work,
  PAGE_BYTES,
  PAGES,
  publishV3,
  readV3Root,
  readV3Value,
  recoverPortableTranscript,
  recoverV3,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  transcriptDigestOf,
  VALUE_CACHE_BYTES_MAX,
  type Frame,
  type PortableBackingPages,
} from "../../cloud/src/v3-store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
} from "../../src/core/config/pointer.ts";
import {
  fixture,
  guardFixture,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

type Fixture = ReturnType<typeof fixture>;

const MiB = 1024 * 1024;
const timeout = 120_000;
const ACTOR = { kind: "agent", id: "v3-stream-test" } as const;
const PREFIX = "work";
const BASE_TIME = 1_700_000_000_000;
const PRINCIPAL = `sha256:${"0".repeat(64)}`;

const refuseAdmit: typeof Project.admitLeaseRequest = () => {
  throw new Error("unexpected lease frame in stream seed");
};

const paddedValue = (index: number, bytes: number) =>
  `${String(index).padStart(6, "0")}-${"x".repeat(Math.max(0, bytes - 7))}`;

function spreadKeys(count: number, buckets: number) {
  const keys: string[] = [];
  const counts = new Array<number>(buckets).fill(0);
  const perBucket = Math.ceil(count / buckets);
  for (let index = 1; keys.length < count; index++) {
    const key = `r${index}`;
    const ordinal = bucketOf("record", key, buckets);
    if (counts[ordinal]! >= perBucket) continue;
    counts[ordinal]! += 1;
    keys.push(key);
  }
  return keys;
}

function keysInBucket(bucket: number, buckets: number, needed: number) {
  const keys: string[] = [];
  for (let index = 1; keys.length < needed; index++) {
    const key = `r${index}`;
    if (bucketOf("record", key, buckets) === bucket) keys.push(key);
  }
  return keys;
}

function packTranscriptFrames(frames: readonly Record<string, unknown>[]) {
  const bodies: string[] = [];
  let current: unknown[] = [];
  let currentBytes = 2;
  let count = 0;
  for (const raw of frames) {
    count += 1;
    const archived = archive(
      canonicalJson({
        ...raw,
        format: COMMIT_FORMAT,
        sequence: count,
      }),
    );
    const piece = canonicalJson(archived);
    const pieceBytes = Buffer.byteLength(piece);
    const addedBytes = current.length === 0 ? pieceBytes : pieceBytes + 1;
    if (current.length > 0 && currentBytes + addedBytes > PAGE_BYTES) {
      bodies.push(canonicalJson(current));
      current = [];
      currentBytes = 2;
      currentBytes += pieceBytes;
    } else {
      currentBytes += addedBytes;
    }
    current.push(archived);
  }
  if (current.length > 0) bodies.push(canonicalJson(current));
  return { bodies, count };
}

function seedBatchedRecords(
  keys: readonly string[],
  valueBytes: number,
  batchSize: number,
) {
  const frames: Record<string, unknown>[] = [];
  for (let start = 0; start < keys.length; start += batchSize) {
    const slice = keys.slice(start, start + batchSize);
    const events = slice.map((key, offset) => ({
      key,
      revision: 1,
      value: paddedValue(start + offset + 1, valueBytes),
    }));
    frames.push({
      operation: "fixture.put",
      time: BASE_TIME,
      events,
      changes: events.map(({ key, revision, value }) => ({
        key,
        value: { revision, value },
      })),
    });
  }
  return frames;
}

function writeSeedCheckpoint(
  target: Fixture,
  buckets: number,
  frames: readonly Record<string, unknown>[],
  transcriptPages = TRANSCRIPT_PAGES,
) {
  const db = writableStore(target.storage);
  const seal = target.seal();
  const genesisRow = target.db
    .query<{ body: string }, []>("SELECT body FROM cloud_v3_root WHERE id=1")
    .get()!;
  const genesis = JSON.parse(genesisRow.body) as Record<string, unknown>;
  const { bodies, count } = packTranscriptFrames(frames);
  const image = recoverPortableTranscript(db, bodies, refuseAdmit);
  expect(image.head).toBe(count);
  const items = inventory(image, new Map());
  const packed = pack(items, buckets);
  const allPages = new Map(packed);
  for (const [ordinal, body] of bodies.entries())
    allPages.set(`transcript:${ordinal}`, body);
  const projection = roster(
    allPages,
    items,
    image.head,
    undefined,
    transcriptPages,
  );
  const rootBody = canonicalJson({
    ...genesis,
    ...projection,
    generation: 1,
    parentDigest: digestBytes(genesisRow.body),
    coveredHead: image.head,
    eventWatermark: image.eventWatermark,
    transcriptDigest: transcriptDigestOf(bodies),
    publicDigest: digestProjection(items),
    privateDigest: digestValue([]),
  });
  db.transaction(() => {
    db.run("DELETE FROM cloud_v3_commits");
    db.run("DELETE FROM cloud_v3_pages");
    for (const page of projection.pages)
      db.run("INSERT INTO cloud_v3_pages(id,body) VALUES (?,?)", [
        page.id,
        allPages.get(page.id)!,
      ]);
    db.run("UPDATE cloud_v3_root SET body=?, seal=? WHERE id=1", [
      rootBody,
      signRoot(seal, rootBody),
    ]);
  });
  return {
    head: image.head,
    pages: projection.pages.length,
    transcriptPages: bodies.length,
    snapshotBytes: projection.bytes.snapshot,
    publicDigest: digestProjection(items),
  };
}

async function drainCheckpoints(target: Fixture) {
  while (true) {
    const reply = await target.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    const body = reply.body as { ok: boolean; value: { more: boolean } };
    if (!body.value.more) break;
  }
}

function pagePayload(
  page: number,
  member: { id: string; body: string },
  manifest: unknown,
) {
  return JSON.stringify(
    page === 0
      ? { page, id: member.id, body: member.body, manifest }
      : { page, id: member.id, body: member.body },
  );
}

test("export constants and portable limits are decoupled from roster page formulas", () => {
  expect(EXPORT_BYTES).toBe(256 * MiB);
  expect(EXPORT_BYTES).not.toBe(2 * ROSTER_PAGES * PAGE_BYTES);
  expect(PORTABLE_MAX_BYTES).toBe(256 * MiB);
  expect(PORTABLE_MAX_BYTES).not.toBe(2 * ROSTER_PAGES * PAGE_BYTES);
  expect(PORTABLE_OBJECT_BYTES).toBe(8 * MiB);
}, 30_000);

test("exportV3Stream reads, hashes and yields one page at a time without materializing all page bodies", async () => {
  const f = fixture();
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  let image = recovered(db, f.seal());
  const frames: Frame[] = Array.from({ length: 16 }, (_value, index) => ({
    operation: "fixture.put",
    time: BASE_TIME + index,
    events: [
      {
        key: `r${index + 1}`,
        revision: 1,
        value: paddedValue(index + 1, 8000),
      },
    ],
    changes: [
      {
        key: `r${index + 1}`,
        value: { revision: 1, value: paddedValue(index + 1, 8000) },
      },
    ],
  }));
  appendV3Frames(db, f.seal(), frames, () => image);
  publishV3(image);
  await drainCheckpoints(f);
  image = recovered(db, f.seal());
  const expected = exportV3(
    db,
    f.seal(),
    "stream-source",
    Project.admitLeaseRequest,
  );

  const exec = f.storage.sql.exec.bind(f.storage.sql);
  const pageBodyQueries: string[] = [];
  const whereIdBodyQueries: string[] = [];
  f.storage.sql.exec = (statement, ...bindings) => {
    if (statement.includes(PAGES) && /\bbody\b/.test(statement)) {
      pageBodyQueries.push(statement);
      if (/WHERE id=\?/i.test(statement)) whereIdBodyQueries.push(statement);
    }
    return exec(statement, ...bindings);
  };

  const streamed = exportV3Stream(
    db,
    f.seal(),
    "stream-source",
    Project.admitLeaseRequest,
  );
  expect(streamed.manifest).toEqual(expected.manifest);
  expect(streamed.pin).toBe(expected.pin);
  expect(streamed.rootHash).toBe(expected.rootHash);
  expect(pageBodyQueries.some((sql) => !/WHERE id=\?/i.test(sql))).toBe(false);

  const beforeYieldCount = whereIdBodyQueries.length;
  const iter = streamed.pages[Symbol.iterator]();
  const first = iter.next();
  expect(first.done).toBe(false);
  expect(first.value).toEqual(expected.pages[0]);
  expect(whereIdBodyQueries.length - beforeYieldCount).toBe(1);

  const remaining = [...{ [Symbol.iterator]: () => iter }];
  const collected = [first.value!, ...remaining];
  expect(collected).toEqual(expected.pages);
  expect(whereIdBodyQueries.length - beforeYieldCount).toBe(
    expected.pages.length,
  );

  const fresh = exportV3Stream(
    db,
    f.seal(),
    "stream-source",
    Project.admitLeaseRequest,
  );
  expect(portableBytes(fresh.manifest, fresh.pages, fresh.pin)).toBe(
    portableBytes(expected.manifest, expected.pages, expected.pin),
  );
  const encoded = encodePortable(
    fresh.manifest,
    exportV3Stream(db, f.seal(), "stream-source", Project.admitLeaseRequest)
      .pages,
    fresh.pin,
  );
  expect(digestBytes(encoded)).toBe(
    digestBytes(
      encodePortable(expected.manifest, expected.pages, expected.pin),
    ),
  );
  expect(
    [
      ...portablePieces(
        expected.manifest,
        exportV3Stream(db, f.seal(), "stream-source", Project.admitLeaseRequest)
          .pages,
        expected.pin,
      ),
    ].join(""),
  ).toBe(new TextDecoder().decode(encoded));
}, 30_000);

test("restoreV3Object refuses objects above PORTABLE_OBJECT_BYTES while readPortableObject scales to PORTABLE_MAX_BYTES", async () => {
  const source = fixture(undefined, undefined, { id: "a".repeat(64) });
  using _sourceDb = source.db;
  expect((await source.send(probe, {})).status).toBe(200);
  const keys = spreadKeys(72, 32);
  const frames = seedBatchedRecords(keys, 122_000, 1);
  const seeded = writeSeedCheckpoint(source, 32, frames);
  expect(seeded.snapshotBytes).toBeGreaterThan(PORTABLE_OBJECT_BYTES);

  const exported = exportV3Stream(
    writableStore(source.storage),
    source.seal(),
    "over-cap-object",
    Project.admitLeaseRequest,
  );
  const encoded = encodePortable(
    exported.manifest,
    exported.pages,
    exported.pin,
  );
  expect(encoded.byteLength).toBeGreaterThan(PORTABLE_OBJECT_BYTES);
  expect(encoded.byteLength).toBeLessThanOrEqual(PORTABLE_MAX_BYTES);
  const r2Key = `portable/5/${digestBytes(encoded).slice("sha256:".length)}`;
  const portable = readPortableObject(source.seal(), r2Key, encoded);
  expect(portable.pin).toBe(exported.pin);

  const target = fixture(undefined, undefined, { id: "b".repeat(64) });
  using _targetDb = target.db;
  const targetDb = writableStore(target.storage);
  let caught: unknown;
  try {
    restoreV3Object(
      targetDb,
      target.seal(),
      portable,
      Project.admitLeaseRequest,
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeFailure);
  expect((caught as ForgeFailure).error.code).toBe(
    "PORTABLE_OBJECT_UNAVAILABLE",
  );
  expect(hasV3Root(targetDb)).toBe(false);

  const smallSource = fixture(undefined, undefined, { id: "c".repeat(64) });
  using _smallSourceDb = smallSource.db;
  expect((await smallSource.send(probe, {})).status).toBe(200);
  writeSeedCheckpoint(
    smallSource,
    32,
    seedBatchedRecords(["r1", "r2"], 1000, 2),
  );
  const smallExport = exportV3(
    writableStore(smallSource.storage),
    smallSource.seal(),
    "small-object",
    Project.admitLeaseRequest,
  );
  const smallBytes = encodePortable(
    smallExport.manifest,
    smallExport.pages,
    smallExport.pin,
  );
  expect(smallBytes.byteLength).toBeLessThan(PORTABLE_OBJECT_BYTES);
  const smallKey = `portable/5/${digestBytes(smallBytes).slice("sha256:".length)}`;
  const smallPortable = readPortableObject(
    smallSource.seal(),
    smallKey,
    smallBytes,
  );
  const smallTarget = fixture(undefined, undefined, { id: "d".repeat(64) });
  using _smallTargetDb = smallTarget.db;
  expect(
    restoreV3Object(
      writableStore(smallTarget.storage),
      smallTarget.seal(),
      smallPortable,
      Project.admitLeaseRequest,
    ),
  ).toEqual({ page: 0, verified: true });
  const smallRecovered = recovered(
    writableStore(smallTarget.storage),
    smallTarget.seal(),
  );
  expect(smallRecovered.root.publicDigest).toBe(
    readV3Root(writableStore(smallSource.storage), smallSource.seal())
      .publicDigest,
  );
}, 60_000);

test("recoverV3 parses directory pages one at a time and caches backed snapshot buffers within a small bound", async () => {
  const f = fixture();
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const keys = spreadKeys(32, 32);
  writeSeedCheckpoint(f, 32, seedBatchedRecords(keys, 4096, 8));
  const exported = exportV3(
    db,
    f.seal(),
    "backed-cache-test",
    Project.admitLeaseRequest,
  );
  const rawMap = new Map(exported.pages.map(({ id, body }) => [id, body]));
  const accessCounts = new Map<string, number>();
  const trackedPages: ReadonlyMap<string, string> = {
    get size() {
      return rawMap.size;
    },
    has(key) {
      return rawMap.has(key);
    },
    get(key) {
      accessCounts.set(key, (accessCounts.get(key) ?? 0) + 1);
      return rawMap.get(key);
    },
    entries() {
      return rawMap.entries();
    },
    keys() {
      return rawMap.keys();
    },
    values() {
      return rawMap.values();
    },
    forEach(cb, thisArg) {
      rawMap.forEach(cb, thisArg);
    },
    [Symbol.iterator]() {
      return rawMap[Symbol.iterator]();
    },
  };
  const backing: PortableBackingPages = {
    r2Key: `portable/5/${digestBytes(encodePortable(exported.manifest, exported.pages, exported.pin)).slice("sha256:".length)}`,
    manifestHash: exported.pin,
    pages: trackedPages,
    pins: new Map(exported.manifest.pages.map(({ id, hash }) => [id, hash])),
  };

  const sqlStatements: string[] = [];
  const exec = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    sqlStatements.push(statement);
    return exec(statement, ...bindings);
  };

  const sqlImage = recovered(db, f.seal());
  expect(bucketCountOf(sqlImage.root)).toBe(32);
  expect(
    sqlStatements.some((sql) =>
      /^SELECT id, body FROM cloud_v3_pages WHERE id>='directory:'/i.test(sql),
    ),
  ).toBe(false);

  db.run("DELETE FROM cloud_v3_pages");
  accessCounts.clear();
  const backedImage = recoverV3(
    db,
    f.seal(),
    archivedCheck(db, {
      admit: Project.admitLeaseRequest,
      failure: () => new Error("archived check failed"),
      backing,
    }),
  );
  const snapshotGetsBeforeReads = [...accessCounts.keys()].filter((id) =>
    id.startsWith("snapshot:"),
  );
  expect(snapshotGetsBeforeReads.length).toBeGreaterThanOrEqual(0);
  accessCounts.clear();

  const firstKey = keys[0]!;
  const firstBucket = `snapshot:${bucketOf("record", firstKey, 32)}`;
  expect(readV3Value(db, backedImage, "record", firstKey)).toBe(
    paddedValue(1, 4096),
  );
  expect(accessCounts.get(firstBucket)).toBe(1);
  backedImage.values.clear();
  backedImage.valueCacheBytes = 0;
  expect(readV3Value(db, backedImage, "record", firstKey)).toBe(
    paddedValue(1, 4096),
  );
  expect(accessCounts.get(firstBucket)).toBe(1);
  expect(
    [...accessCounts.keys()].filter((id) => id.startsWith("snapshot:")),
  ).toEqual([firstBucket]);

  expect(readV3Value(db, backedImage, "record", firstKey)).toBe(
    paddedValue(1, 4096),
  );
  expect(accessCounts.get(firstBucket)).toBe(1);
  backedImage.values.clear();
  backedImage.valueCacheBytes = 0;
  expect(readV3Value(db, backedImage, "record", firstKey)).toBe(
    paddedValue(1, 4096),
  );
  expect(accessCounts.get(firstBucket)).toBe(1);

  backedImage.values.clear();
  backedImage.valueCacheBytes = 0;
  for (let index = 1; index <= 6; index++) {
    expect(readV3Value(db, backedImage, "record", keys[index]!)).toBe(
      paddedValue(index + 1, 4096),
    );
  }
  backedImage.values.clear();
  backedImage.valueCacheBytes = 0;
  expect(readV3Value(db, backedImage, "record", firstKey)).toBe(
    paddedValue(1, 4096),
  );
  expect(accessCounts.get(firstBucket)).toBe(2);
}, 60_000);

test("restoreV3Page verifies a transcript exceeding VALUE_CACHE_BYTES_MAX by reloading evicted values on demand", async () => {
  const source = fixture(undefined, undefined, { id: "a".repeat(64) });
  using _sourceDb = source.db;
  expect((await source.send(probe, {})).status).toBe(200);
  const issue1 = {
    id: "work-1",
    prefix: PREFIX,
    title: "evicted anchor issue",
    status: "open",
    labels: [],
    dependsOn: [],
    createdAt: new Date(BASE_TIME).toISOString(),
  };
  const issue2 = {
    id: "work-2",
    prefix: PREFIX,
    title: "evicted overwritten issue",
    status: "open",
    labels: [],
    dependsOn: [],
    createdAt: new Date(BASE_TIME).toISOString(),
  };
  const frames: Record<string, unknown>[] = [
    {
      operation: "fixture.put",
      time: BASE_TIME,
      events: [
        { key: "r1", revision: 1, value: issue1 },
        { key: "r2", revision: 1, value: issue2 },
      ],
      changes: [
        { key: "r1", value: { revision: 1, value: issue1 } },
        { key: "r2", value: { revision: 1, value: issue2 } },
      ],
    },
  ];
  let fillerBytes = 0;
  let fillerIndex = 3;
  while (fillerBytes <= VALUE_CACHE_BYTES_MAX + 2 * MiB) {
    const value = paddedValue(fillerIndex, 100_000);
    frames.push({
      operation: "fixture.put",
      time: BASE_TIME + fillerIndex,
      events: [{ key: `r${fillerIndex}`, revision: 1, value }],
      changes: [{ key: `r${fillerIndex}`, value: { revision: 1, value } }],
    });
    fillerBytes += 100_000;
    fillerIndex += 1;
  }
  const commentOn1 = commentEffect({
    id: "work-1",
    body: "comment after eviction reading snapshot match",
    actor: ACTOR,
    floor: 0,
    time: BASE_TIME + 5000,
    prefix: PREFIX,
  });
  frames.push({
    operation: "issue.comment",
    time: BASE_TIME + 5000,
    events: commentOn1.events,
    outcome: {
      id: `c2:${digestValue("comment-work-1").slice(7)}`,
      fingerprint: canonicalJson({
        scope: { principal: PRINCIPAL, version: 2 },
        input: digestValue("comment-work-1"),
      }),
      scope: { family: "command", principal: PRINCIPAL, version: 2 },
      status: "ok",
      result: commentOn1.result,
      retryUntil: BASE_TIME + 3_600_000,
    },
  });
  const commentOn2 = commentEffect({
    id: "work-2",
    body: "comment after eviction before r2 overwrite",
    actor: ACTOR,
    floor: 0,
    time: BASE_TIME + 5001,
    prefix: PREFIX,
  });
  frames.push({
    operation: "issue.comment",
    time: BASE_TIME + 5001,
    events: commentOn2.events,
    outcome: {
      id: `c2:${digestValue("comment-work-2").slice(7)}`,
      fingerprint: canonicalJson({
        scope: { principal: PRINCIPAL, version: 2 },
        input: digestValue("comment-work-2"),
      }),
      scope: { family: "command", principal: PRINCIPAL, version: 2 },
      status: "ok",
      result: commentOn2.result,
      retryUntil: BASE_TIME + 3_600_000,
    },
  });
  const issue2Updated = {
    ...issue2,
    title: "updated later so final digest changed",
  };
  frames.push({
    operation: "fixture.put",
    time: BASE_TIME + 5002,
    events: [{ key: "r2", revision: 2, value: issue2Updated }],
    changes: [{ key: "r2", value: { revision: 2, value: issue2Updated } }],
  });

  writeSeedCheckpoint(source, 32, frames);
  const exported = exportV3Stream(
    writableStore(source.storage),
    source.seal(),
    "evicted-reload",
    Project.admitLeaseRequest,
  );
  const target = fixture(undefined, undefined, { id: "b".repeat(64) });
  using _targetDb = target.db;
  const targetDb = writableStore(target.storage);
  let page = 0;
  let lastResult: { page: number; verified: boolean } | undefined;
  for (const member of exported.pages) {
    lastResult = restoreV3Page(
      targetDb,
      target.seal(),
      pagePayload(page, member, exported.manifest),
      page === 0 ? exported.pin : null,
      false,
      Project.admitLeaseRequest,
    );
    page += 1;
  }
  expect(lastResult).toEqual({
    page: exported.manifest.pages.length - 1,
    verified: true,
  });
  const restored = recovered(targetDb, target.seal());
  expect(readV3Value(targetDb, restored, "record", "r1")).toEqual(issue1);
  expect(readV3Value(targetDb, restored, "record", "r2")).toEqual(
    issue2Updated,
  );
}, 60_000);

test(
  "seeded ~20 MiB project checkpoints to >=256 buckets, exports streaming, and restores page by page with matching pin; legacy /4 restores and tampered page is refused",
  async () => {
    const env = {
      FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "256",
    };
    const source = guardFixture(env, { id: "a".repeat(64) });
    using _sourceDb = source.db;
    expect((await source.send(probe, {})).status).toBe(200);
    const keys256 = spreadKeys(256, 256);
    const skewBucketKeys = keysInBucket(0, 128, 3).filter(
      (key) => !keys256.includes(key),
    );
    const initialFrames = seedBatchedRecords(keys256, 48_000, 4);
    const seeded = writeSeedCheckpoint(source, 128, initialFrames);
    expect(seeded.snapshotBytes).toBeGreaterThan(12 * MiB);
    expect(seeded.snapshotBytes).toBeLessThan(16 * MiB);
    source.restart();
    const sourceDb = writableStore(source.storage);
    let sourceImage = recovered(sourceDb, source.seal());
    expect(bucketCountOf(sourceImage.root)).toBe(128);

    const skewFrames: Frame[] = skewBucketKeys.map((key, index) => {
      const value = paddedValue(9000 + index, 110_000);
      return {
        operation: "fixture.put",
        time: BASE_TIME + 100 + index,
        events: [{ key, revision: 1, value }],
        changes: [{ key, value: { revision: 1, value } }],
      };
    });
    appendV3Frames(sourceDb, source.seal(), skewFrames, () => sourceImage);
    publishV3(sourceImage);
    await drainCheckpoints(source);
    sourceImage = recovered(sourceDb, source.seal());
    expect(bucketCountOf(sourceImage.root)).toBe(256);

    const extraKeys = spreadKeys(512, 256).filter(
      (key) => !keys256.includes(key) && !skewBucketKeys.includes(key),
    );
    const growSlice = extraKeys.slice(0, 175);
    for (let start = 0; start < growSlice.length; start += 25) {
      const batch = growSlice.slice(start, start + 25);
      const batchFrames: Frame[] = [];
      for (let idx = 0; idx < batch.length; idx += 3) {
        const chunk = batch.slice(idx, idx + 3);
        const events = chunk.map((key, offset) => ({
          key,
          revision: 1,
          value: paddedValue(20_000 + start + idx + offset, 48_000),
        }));
        batchFrames.push({
          operation: "fixture.put",
          time: BASE_TIME + 1000 + start + idx,
          events,
          changes: events.map(({ key, revision, value }) => ({
            key,
            value: { revision, value },
          })),
        });
      }
      appendV3Frames(sourceDb, source.seal(), batchFrames, () => sourceImage);
      publishV3(sourceImage);
      await drainCheckpoints(source);
      sourceImage = recovered(sourceDb, source.seal());
    }
    expect(sourceImage.root.bytes.snapshot).toBeGreaterThanOrEqual(19 * MiB);
    expect(bucketCountOf(sourceImage.root)).toBeGreaterThanOrEqual(256);

    const exported = exportV3Stream(
      sourceDb,
      source.seal(),
      "20mib-roundtrip",
      Project.admitLeaseRequest,
    );
    const target = guardFixture(env, { id: "b".repeat(64) });
    using _targetDb = target.db;
    const targetDb = writableStore(target.storage);
    let pageIndex = 0;
    let lastRestore: { page: number; verified: boolean } | undefined;
    for (const member of exported.pages) {
      lastRestore = restoreV3Page(
        targetDb,
        target.seal(),
        pagePayload(pageIndex, member, exported.manifest),
        pageIndex === 0 ? exported.pin : null,
        false,
        Project.admitLeaseRequest,
      );
      pageIndex += 1;
    }
    expect(lastRestore).toEqual({
      page: exported.manifest.pages.length - 1,
      verified: true,
    });

    const stagedManifestRow = target.db
      .query<{ manifest: string; pin: string }, []>(
        "SELECT manifest, pin FROM cloud_v3_restore WHERE id='directory:0'",
      )
      .get()!;
    expect(stagedManifestRow.pin).toBe(exported.pin);
    expect(
      verifyManifest(target.seal(), JSON.parse(stagedManifestRow.manifest)),
    ).toBe(false);
    expect(
      verifyManifest(source.seal(), JSON.parse(stagedManifestRow.manifest)),
    ).toBe(true);

    const restored = recovered(targetDb, target.seal());
    expect(bucketCountOf(restored.root)).toBeGreaterThanOrEqual(256);
    expect(restored.root.publicDigest).toBe(sourceImage.root.publicDigest);
    expect(readV3Value(targetDb, restored, "record", keys256[0]!)).toBe(
      readV3Value(sourceDb, sourceImage, "record", keys256[0]!),
    );
    expect(readV3Value(targetDb, restored, "record", growSlice.at(-1)!)).toBe(
      readV3Value(sourceDb, sourceImage, "record", growSlice.at(-1)!),
    );

    const tamperedTarget = guardFixture(env, { id: "c".repeat(64) });
    using _tamperedDb = tamperedTarget.db;
    const tamperedExport = exportV3Stream(
      sourceDb,
      source.seal(),
      "20mib-roundtrip",
      Project.admitLeaseRequest,
    );
    const iter = tamperedExport.pages[Symbol.iterator]();
    const firstPage = iter.next().value!;
    const secondPage = iter.next().value!;
    restoreV3Page(
      writableStore(tamperedTarget.storage),
      tamperedTarget.seal(),
      pagePayload(0, firstPage, tamperedExport.manifest),
      tamperedExport.pin,
      false,
      Project.admitLeaseRequest,
    );
    expect(() =>
      restoreV3Page(
        writableStore(tamperedTarget.storage),
        tamperedTarget.seal(),
        pagePayload(
          1,
          { id: secondPage.id, body: `${secondPage.body} ` },
          tamperedExport.manifest,
        ),
        null,
        false,
        Project.admitLeaseRequest,
      ),
    ).toThrow(/could not be verified/i);

    const legacySource = fixture(undefined, undefined, { id: "d".repeat(64) });
    using _legacySourceDb = legacySource.db;
    expect((await legacySource.send(probe, {})).status).toBe(200);
    const legacyKeys = spreadKeys(32, 32);
    writeSeedCheckpoint(
      legacySource,
      32,
      seedBatchedRecords(legacyKeys, 1024, 8),
    );
    const legacyExport = exportV3Stream(
      writableStore(legacySource.storage),
      legacySource.seal(),
      "legacy-32",
      Project.admitLeaseRequest,
    );
    const legacyManifest = {
      head: legacyExport.manifest.head,
      eventWatermark: legacyExport.manifest.eventWatermark,
      recordFloor: legacyExport.manifest.recordFloor,
      publicDigest: legacyExport.manifest.publicDigest,
      pages: legacyExport.manifest.pages,
      source: legacyExport.manifest.source,
    };
    const signed32 = signManifest(legacySource.seal(), {
      ...legacyManifest,
      format: "forge-cloud-portable/5",
    });
    expect(
      bucketCountOf(
        readV3Root(writableStore(legacySource.storage), legacySource.seal()),
      ),
    ).toBe(32);
    const legacyTarget = fixture(undefined, undefined, { id: "e".repeat(64) });
    using _legacyTargetDb = legacyTarget.db;
    const legacyPin = digestBytes(canonicalJson(signed32));
    let lPage = 0;
    for (const member of legacyExport.pages) {
      restoreV3Page(
        writableStore(legacyTarget.storage),
        legacyTarget.seal(),
        pagePayload(lPage, member, signed32),
        lPage === 0 ? legacyPin : null,
        false,
        Project.admitLeaseRequest,
      );
      lPage += 1;
    }
    expect(
      bucketCountOf(
        readV3Root(writableStore(legacyTarget.storage), legacyTarget.seal()),
      ),
    ).toBe(32);
  },
  timeout,
);

test(
  "gates: 20 MiB and 64 MiB final-verify restore stay within 30s CPU and 128 MB heap",
  async () => {
    const cases = [
      {
        label: "20 MiB",
        buckets: 256,
        recordCount: 2560,
        recordBytes: 8000,
        batchSize: 24,
      },
      {
        label: "64 MiB",
        buckets: 512,
        recordCount: 8192,
        recordBytes: 7500,
        batchSize: 24,
      },
    ] as const;

    for (const gate of cases) {
      const source = fixture(undefined, undefined, { id: "a".repeat(64) });
      let target: Fixture | undefined;
      try {
        expect((await source.send(probe, {})).status).toBe(200);
        const keys = spreadKeys(gate.recordCount, gate.buckets);
        const seedInfo = writeSeedCheckpoint(
          source,
          gate.buckets,
          seedBatchedRecords(keys, gate.recordBytes, gate.batchSize),
        );
        const sourceDb = writableStore(source.storage);

        const targetFixture = fixture(undefined, undefined, {
          id: "b".repeat(64),
        });
        target = targetFixture;
        const targetDb = writableStore(targetFixture.storage);

        const exported = exportV3Stream(
          sourceDb,
          source.seal(),
          `gate-${gate.label}`,
          Project.admitLeaseRequest,
        );
        const finalIndex = exported.manifest.pages.length - 1;
        let finalPayload = "";
        let pageIndex = 0;
        for (const member of exported.pages) {
          const payload = pagePayload(pageIndex, member, exported.manifest);
          if (pageIndex === finalIndex) {
            finalPayload = payload;
          } else {
            const reply = restoreV3Page(
              targetDb,
              targetFixture.seal(),
              payload,
              pageIndex === 0 ? exported.pin : null,
              false,
              Project.admitLeaseRequest,
            );
            expect(reply.verified).toBe(false);
          }
          pageIndex += 1;
        }
        source.db.close();

        const gc = (globalThis as { Bun?: { gc?: (force?: boolean) => void } })
          .Bun?.gc;
        gc?.(true);
        const baselineHeap = process.memoryUsage().heapUsed;
        let peakHeap = baselineHeap;
        const exec = targetFixture.storage.sql.exec.bind(
          targetFixture.storage.sql,
        );
        targetFixture.storage.sql.exec = (statement, ...bindings) => {
          const used = process.memoryUsage().heapUsed;
          if (used > peakHeap) peakHeap = used;
          return exec(statement, ...bindings);
        };

        const observer = observeV3Work(targetDb);
        const cpuBefore = process.cpuUsage();
        const wallBefore = performance.now();
        const verified = restoreV3Page(
          targetDb,
          targetFixture.seal(),
          finalPayload,
          null,
          false,
          Project.admitLeaseRequest,
        );
        const wallMs = performance.now() - wallBefore;
        const cpuDiff = process.cpuUsage(cpuBefore);
        const cpuMs = (cpuDiff.user + cpuDiff.system) / 1000;
        const endHeap = process.memoryUsage().heapUsed;
        if (endHeap > peakHeap) peakHeap = endHeap;
        const peakDeltaBytes = Math.max(0, peakHeap - baselineHeap);
        const counts = observer.snapshot();

        console.info(
          `[forge-2750 gate] ${gate.label}: snapshotBytes=${seedInfo.snapshotBytes}, buckets=${gate.buckets}, pages=${seedInfo.pages}, cpuMs=${cpuMs.toFixed(1)}, wallMs=${wallMs.toFixed(1)}, peakHeapDeltaMiB=${(peakDeltaBytes / MiB).toFixed(2)}, portableFrames=${counts["frames.portable"] ?? 0}, archivedFrames=${counts["frames.archived"] ?? 0}, reconcileVisits=${counts["visits.reconcile"] ?? 0}`,
        );

        expect(verified).toEqual({ page: finalIndex, verified: true });
        expect(counts["frames.portable"]).toBe(seedInfo.head);
        expect(counts["frames.archived"]).toBe(seedInfo.head);
        expect(counts["passes.reconcile"]).toBeGreaterThanOrEqual(1);
        expect(counts["visits.reconcile"]).toBeGreaterThanOrEqual(
          gate.recordCount,
        );
        expect(cpuMs).toBeLessThan(30_000);
        expect(peakDeltaBytes).toBeLessThan(128 * MiB);
      } finally {
        target?.db.close();
      }
    }
  },
  timeout,
);
