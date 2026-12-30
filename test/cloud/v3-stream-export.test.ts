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
import { EXPORT_BYTES, exportV3Stream } from "../../cloud/src/v3-export.ts";
import { exportV3 } from "./v3-export-helper.ts";
import { commentEffect } from "../../cloud/src/v3-record-transitions.ts";
import {
  encodePortable,
  PORTABLE_MAX_BYTES,
  portableBytes,
  portablePieces,
  readPortableObject,
  restoreV3Object,
  restoreV3Page,
  type PortablePage,
} from "../../cloud/src/v3-restore.ts";
import {
  signManifest,
  signRoot,
  verifyManifest,
  type Manifest,
} from "../../cloud/src/v3-seal.ts";
import {
  append,
  appendV3Frames,
  archive,
  BUCKET_FILL_BYTES,
  bucketCountOf,
  bucketOf,
  COLLECTIONS,
  COMMIT_FORMAT,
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
  type V3Image,
} from "../../cloud/src/v3-store.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import {
  fixture,
  guardFixture,
  newKey,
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

function spreadKeys(count: number, buckets: number, startIndex = 1) {
  const keys: string[] = [];
  const counts = new Array<number>(buckets).fill(0);
  const perBucket = Math.ceil(count / buckets);
  for (let index = startIndex; keys.length < count; index++) {
    const key = `r${index}`;
    const ordinal = bucketOf("record", key, buckets);
    if (counts[ordinal]! >= perBucket) continue;
    counts[ordinal]! += 1;
    keys.push(key);
  }
  return keys;
}

function keysInBucket(
  bucket: number,
  buckets: number,
  needed: number,
  startIndex = 1,
) {
  const keys: string[] = [];
  for (let index = startIndex; keys.length < needed; index++) {
    const key = `r${index}`;
    if (bucketOf("record", key, buckets) === bucket) keys.push(key);
  }
  return keys;
}

const maxRecordNumber = (keys: readonly string[]) =>
  Math.max(...keys.map((key) => Number(key.slice(1))));

function packTranscriptFrames(frames: readonly object[]) {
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
  const buildEvents = (slice: readonly string[], start: number) =>
    slice.map((key, offset) => ({
      key,
      revision: 1,
      value: paddedValue(start + offset + 1, valueBytes),
    }));
  const frameBytes = (
    events: readonly { key: string; revision: number; value: string }[],
  ) =>
    Buffer.byteLength(
      canonicalJson({
        format: COMMIT_FORMAT,
        sequence: 0,
        operation: "fixture.put",
        time: BASE_TIME,
        events,
        changes: events.map(({ key, revision, value }) => ({
          key,
          value: { revision, value },
        })),
      }),
    );
  const frames: Record<string, unknown>[] = [];
  let start = 0;
  while (start < keys.length) {
    let end = Math.min(start + batchSize, keys.length);
    while (
      end > start + 1 &&
      frameBytes(buildEvents(keys.slice(start, end), start)) > PAGE_BYTES - 1024
    )
      end -= 1;
    const events = buildEvents(keys.slice(start, end), start);
    if (frameBytes(events) > PAGE_BYTES - 1024)
      throw new Error("seed value exceeds the page frame budget");
    frames.push({
      operation: "fixture.put",
      time: BASE_TIME,
      events,
      changes: events.map(({ key, revision, value }) => ({
        key,
        value: { revision, value },
      })),
    });
    start = end;
  }
  return frames;
}

function spreadCommentedIssues(
  count: number,
  buckets: number,
  startNumber = 1,
) {
  const perBucket = Math.ceil(count / buckets);
  const bucketCounts = new Array<number>(buckets).fill(0);
  const chosen: number[] = [];
  for (let number = startNumber; chosen.length < count; number++) {
    const ordinal = bucketOf("comment", `c${number}.1`, buckets);
    if (bucketCounts[ordinal]! >= perBucket) continue;
    bucketCounts[ordinal]! += 1;
    chosen.push(number);
  }
  return chosen;
}

function issueFrames(numbers: readonly number[], batchSize: number): Frame[] {
  const frames: Frame[] = [];
  const createdAt = new Date(BASE_TIME).toISOString();
  for (let start = 0; start < numbers.length; start += batchSize) {
    const events = numbers.slice(start, start + batchSize).map((number) => ({
      key: `r${number}`,
      revision: 1,
      value: {
        id: `work-${number}`,
        prefix: PREFIX,
        title: `seed ${number}`,
        status: "open",
        labels: [],
        dependsOn: [],
        createdAt,
      },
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

function commentFrame(number: number, body: string, time: number): Frame {
  const effect = commentEffect({
    id: `work-${number}`,
    body,
    actor: ACTOR,
    floor: 0,
    time,
    prefix: PREFIX,
  });
  const input = digestValue(`gate-comment-${number}`);
  return {
    operation: "issue.comment",
    time,
    events: effect.events,
    outcome: {
      id: `c2:${input.slice(7)}`,
      fingerprint: canonicalJson({
        scope: { principal: PRINCIPAL, version: 2 },
        input,
      }),
      scope: { family: "command", principal: PRINCIPAL, version: 2 },
      status: "ok",
      result: effect.result,
      retryUntil: BASE_TIME + 3_600_000,
    },
  };
}

function cacheValuesInTranscriptOrder(image: V3Image) {
  image.valueCacheMaxBytes = Infinity;
  const stored = COLLECTIONS.flatMap((collection) =>
    [...image.entries[collection]].flatMap(([key, slot]) =>
      "sequence" in slot && slot.sequence !== undefined
        ? [{ collection, key, sequence: slot.sequence }]
        : [],
    ),
  ).sort((a, b) => a.sequence - b.sequence);
  for (const { collection, key } of stored) image.load(collection, key);
}

function writeSeedCheckpoint(
  target: Fixture,
  buckets: number,
  frames: readonly object[],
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
  cacheValuesInTranscriptOrder(image);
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

const isManifest = (value: unknown): value is Manifest =>
  isObject(value) &&
  typeof value.format === "string" &&
  typeof value.head === "number" &&
  typeof value.eventWatermark === "number" &&
  typeof value.recordFloor === "number" &&
  typeof value.publicDigest === "string" &&
  Array.isArray(value.pages) &&
  value.pages.every(
    (member) =>
      isObject(member) &&
      typeof member.id === "string" &&
      typeof member.bytes === "number" &&
      typeof member.hash === "string",
  ) &&
  typeof value.source === "string" &&
  typeof value.mac === "string";

const parseManifest = (text: string): Manifest => {
  const value: unknown = JSON.parse(text);
  if (!isManifest(value)) throw new Error("staged manifest is malformed");
  return value;
};

const isPortablePage = (value: unknown): value is PortablePage =>
  isObject(value) &&
  typeof value.id === "string" &&
  typeof value.body === "string";

const nextPortablePage = (iterator: Iterator<PortablePage>): PortablePage => {
  const result = iterator.next();
  if (result.done) throw new Error("portable page stream ended early");
  const value: unknown = result.value;
  if (!isPortablePage(value)) throw new Error("portable page is malformed");
  return value;
};

test("export constants and portable limits are decoupled from roster page formulas", () => {
  expect(EXPORT_BYTES).toBe(256 * MiB);
  expect(EXPORT_BYTES).not.toBe(2 * ROSTER_PAGES * PAGE_BYTES);
  expect(PORTABLE_MAX_BYTES).toBe(256 * MiB);
  expect(PORTABLE_MAX_BYTES).not.toBe(2 * ROSTER_PAGES * PAGE_BYTES);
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

  const runSql = f.storage.sql.exec.bind(f.storage.sql);
  const pageBodyQueries: string[] = [];
  const whereIdBodyQueries: string[] = [];
  f.storage.sql.exec = (statement, ...bindings) => {
    if (
      statement.includes(PAGES) &&
      !/AS bytes/i.test(statement) &&
      /\bbody\b/.test(statement)
    ) {
      pageBodyQueries.push(statement);
      if (/WHERE id=\?/i.test(statement)) whereIdBodyQueries.push(statement);
    }
    return runSql(statement, ...bindings);
  };

  const preExportBodyReads = whereIdBodyQueries.length;
  const streamed = exportV3Stream(
    db,
    f.seal(),
    "stream-source",
    Project.admitLeaseRequest,
  );
  const setupBodyReads = whereIdBodyQueries.length - preExportBodyReads;
  expect(setupBodyReads).toBeGreaterThan(0);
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

  const retainedCheck = exportV3Stream(
    db,
    f.seal(),
    "stream-source",
    Project.admitLeaseRequest,
  );
  const lastPage = expected.pages.at(-1)!;
  const storedBody = db.get(`SELECT body FROM ${PAGES} WHERE id=?`, [
    lastPage.id,
  ])! as { body: string };
  db.run(`UPDATE ${PAGES} SET body=? WHERE id=?`, [
    `${storedBody.body.startsWith("0") ? "1" : "0"}${storedBody.body.slice(1)}`,
    lastPage.id,
  ]);
  expect(() => [...retainedCheck.pages]).toThrow(/unavailable/i);
}, 30_000);

test("restoreV3Object activates objects above 8 MiB while readPortableObject scales to PORTABLE_MAX_BYTES", async () => {
  const sharedKey = newKey();
  const source = fixture(undefined, undefined, {
    key: sharedKey,
    id: "a".repeat(64),
  });
  using _sourceDb = source.db;
  expect((await source.send(probe, {})).status).toBe(200);
  const keys = spreadKeys(128, 64);
  const frames = seedBatchedRecords(keys, 70_000, 1);
  const seeded = writeSeedCheckpoint(source, 128, frames);
  expect(seeded.snapshotBytes).toBeGreaterThan(8 * MiB);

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
  expect(encoded.byteLength).toBeGreaterThan(8 * MiB);
  expect(encoded.byteLength).toBeLessThanOrEqual(PORTABLE_MAX_BYTES);
  const r2Key = `portable/5/${digestBytes(encoded).slice("sha256:".length)}`;
  const portable = readPortableObject(source.seal(), r2Key, encoded);
  expect(portable.pin).toBe(exported.pin);

  const target = fixture(undefined, undefined, {
    key: sharedKey,
    id: "b".repeat(64),
  });
  using _targetDb = target.db;
  const targetDb = writableStore(target.storage);
  expect(
    restoreV3Object(
      targetDb,
      target.seal(),
      portable,
      Project.admitLeaseRequest,
    ),
  ).toEqual({ page: 0, verified: true });
  expect(readV3Root(targetDb, target.seal()).publicDigest).toBe(
    readV3Root(writableStore(source.storage), source.seal()).publicDigest,
  );

  const smallSource = fixture(undefined, undefined, {
    key: sharedKey,
    id: "c".repeat(64),
  });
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
  expect(smallBytes.byteLength).toBeLessThan(8 * MiB);
  const smallKey = `portable/5/${digestBytes(smallBytes).slice("sha256:".length)}`;
  const smallPortable = readPortableObject(
    smallSource.seal(),
    smallKey,
    smallBytes,
  );
  const smallTarget = fixture(undefined, undefined, {
    key: sharedKey,
    id: "d".repeat(64),
  });
  using _smallTargetDb = smallTarget.db;
  expect(
    restoreV3Object(
      writableStore(smallTarget.storage),
      smallTarget.seal(),
      smallPortable,
      Project.admitLeaseRequest,
    ),
  ).toEqual({ page: 0, verified: true });
  const smallDb = writableStore(smallTarget.storage);
  expect(readV3Root(smallDb, smallTarget.seal()).publicDigest).toBe(
    readV3Root(writableStore(smallSource.storage), smallSource.seal())
      .publicDigest,
  );
  const smallRecovered = recoverV3(
    smallDb,
    smallTarget.seal(),
    archivedCheck(smallDb, {
      admit: Project.admitLeaseRequest,
      failure: () => new Error("archived check failed"),
      backing: smallPortable,
    }),
  );
  expect(smallRecovered.root.publicDigest).toBe(
    readV3Root(writableStore(smallSource.storage), smallSource.seal())
      .publicDigest,
  );

  expect(
    readPortableObject(
      smallSource.seal(),
      smallKey,
      smallBytes,
      smallBytes.byteLength,
    ).pin,
  ).toBe(smallPortable.pin);
  expect(() =>
    readPortableObject(
      smallSource.seal(),
      smallKey,
      smallBytes,
      smallBytes.byteLength - 1,
    ),
  ).toThrow();
  const aboveReaderCap = new Uint8Array(PORTABLE_MAX_BYTES + 1);
  const aboveKey = `portable/5/${digestBytes(aboveReaderCap).slice("sha256:".length)}`;
  expect(() =>
    readPortableObject(smallSource.seal(), aboveKey, aboveReaderCap),
  ).toThrow();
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
  const runSql = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    sqlStatements.push(statement);
    return runSql(statement, ...bindings);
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
  expect(snapshotGetsBeforeReads.length).toBe(32);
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
  const sharedKey = newKey();
  const source = fixture(undefined, undefined, {
    key: sharedKey,
    id: "a".repeat(64),
  });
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
  const fillerKeys = spreadKeys(256, 128, 3);
  let fillerBytes = 0;
  let fillerIndex = 0;
  while (
    fillerBytes <= VALUE_CACHE_BYTES_MAX + 2 * MiB &&
    fillerIndex < fillerKeys.length
  ) {
    const value = paddedValue(fillerIndex + 3, 55_000);
    const key = fillerKeys[fillerIndex]!;
    frames.push({
      operation: "fixture.put",
      time: BASE_TIME + fillerIndex + 3,
      events: [{ key, revision: 1, value }],
      changes: [{ key, value: { revision: 1, value } }],
    });
    fillerBytes += 55_000;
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

  writeSeedCheckpoint(source, 128, frames);
  const exported = exportV3Stream(
    writableStore(source.storage),
    source.seal(),
    "evicted-reload",
    Project.admitLeaseRequest,
  );
  const target = fixture(undefined, undefined, {
    key: sharedKey,
    id: "b".repeat(64),
  });
  using _targetDb = target.db;
  const targetDb = writableStore(target.storage);
  const reloadObserver = observeV3Work(targetDb);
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
  const reloadCounts = reloadObserver.snapshot();
  expect(lastResult).toEqual({
    page: exported.manifest.pages.length - 1,
    verified: true,
  });
  expect(reloadCounts["reads.buffer.record"] ?? 0).toBeGreaterThanOrEqual(2);
  expect(reloadCounts["reads.memory.record"] ?? 0).toBe(0);
  expect(reloadCounts["reads.portable.buffer"] ?? 0).toBeGreaterThanOrEqual(1);
  expect(reloadCounts["reads.archived.buffer"] ?? 0).toBeGreaterThanOrEqual(1);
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
    const sharedKey = newKey();
    const source = guardFixture(env, { key: sharedKey, id: "a".repeat(64) });
    using _sourceDb = source.db;
    expect((await source.send(probe, {})).status).toBe(200);
    const keys256 = spreadKeys(256, 256);
    const skewBucketKeys = keysInBucket(
      0,
      256,
      1,
      maxRecordNumber(keys256) + 1,
    );
    const initialFrames = seedBatchedRecords(keys256, 64_000, 2);
    const seeded = writeSeedCheckpoint(source, 128, initialFrames);
    expect(seeded.snapshotBytes).toBeGreaterThan(14 * MiB);
    expect(seeded.snapshotBytes).toBeLessThan(16 * MiB);
    source.restart();
    const sourceDb = writableStore(source.storage);
    let sourceImage = recovered(sourceDb, source.seal());
    expect(bucketCountOf(sourceImage.root)).toBe(128);

    const skewFrames: Frame[] = skewBucketKeys.map((key, index) => {
      const value = paddedValue(9000 + index, 20_000);
      return {
        operation: "fixture.put",
        time: BASE_TIME + 100 + index,
        events: [{ key, revision: 1, value }],
        changes: [{ key, value: { revision: 1, value } }],
      };
    });
    const commentedIssues = spreadCommentedIssues(
      48,
      256,
      maxRecordNumber(skewBucketKeys) + 1,
    );
    appendV3Frames(
      sourceDb,
      source.seal(),
      [...skewFrames, ...issueFrames(commentedIssues, 48)],
      () => sourceImage,
    );
    publishV3(sourceImage);
    await drainCheckpoints(source);
    sourceImage = recovered(sourceDb, source.seal());
    expect(bucketCountOf(sourceImage.root)).toBe(256);

    const growSlice = spreadKeys(8, 256, Math.max(...commentedIssues) + 1);
    const growFrames = commentedIssues.map((number, index) =>
      commentFrame(
        number,
        paddedValue(index + 1, 63_800),
        BASE_TIME + 1000 + index,
      ),
    );
    const growBatches = [
      growFrames.slice(0, 16),
      growFrames.slice(16, 32),
      growFrames.slice(32),
      seedBatchedRecords(growSlice, 64_000, 2).map((frame, index) => ({
        ...frame,
        time: BASE_TIME + 2000 + index,
      })) as Frame[],
    ];
    for (const batch of growBatches) {
      append(sourceDb, source.seal(), sourceImage, batch);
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
    const target = guardFixture(env, { key: sharedKey, id: "b".repeat(64) });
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
      verifyManifest(target.seal(), parseManifest(stagedManifestRow.manifest)),
    ).toBe(true);
    expect(
      verifyManifest(source.seal(), parseManifest(stagedManifestRow.manifest)),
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
    const lastComment = `c${commentedIssues.at(-1)!}.1`;
    expect(readV3Value(targetDb, restored, "comment", lastComment)).toEqual(
      readV3Value(sourceDb, sourceImage, "comment", lastComment),
    );

    const tamperedTarget = guardFixture(env, {
      key: sharedKey,
      id: "c".repeat(64),
    });
    using _tamperedDb = tamperedTarget.db;
    const iter = exported.pages[Symbol.iterator]();
    const firstPage = nextPortablePage(iter);
    const secondPage = nextPortablePage(iter);
    restoreV3Page(
      writableStore(tamperedTarget.storage),
      tamperedTarget.seal(),
      pagePayload(0, firstPage, exported.manifest),
      exported.pin,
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
          exported.manifest,
        ),
        null,
        false,
        Project.admitLeaseRequest,
      ),
    ).toThrow(/could not be verified/i);

    const legacy4Source = fixture(undefined, undefined, {
      key: sharedKey,
      id: "d".repeat(64),
    });
    using _legacy4SourceDb = legacy4Source.db;
    expect((await legacy4Source.send(probe, {})).status).toBe(200);
    writeSeedCheckpoint(
      legacy4Source,
      1,
      seedBatchedRecords(spreadKeys(2, 1), 512, 2),
    );
    const legacy4Db = writableStore(legacy4Source.storage);
    const legacy4Image = recovered(legacy4Db, legacy4Source.seal());
    const members4 = legacy4Image.root.pages.map(({ id, bytes, hash }) => ({
      id,
      bytes,
      hash,
    }));
    expect(members4.map(({ id }) => id).join()).toBe(
      "directory:0,snapshot:0,transcript:0",
    );
    const legacy4Bodies = new Map(
      members4.map(({ id, bytes, hash }) => {
        const row = legacy4Source.db
          .query<{ body: string }, [string]>(
            "SELECT body FROM cloud_v3_pages WHERE id=?",
          )
          .get(id);
        expect(typeof row?.body).toBe("string");
        const body = row!.body;
        expect(Buffer.byteLength(body)).toBe(bytes);
        expect(digestBytes(body)).toBe(hash);
        return [id, body] as const;
      }),
    );
    const signed4 = signManifest(legacy4Source.seal(), {
      head: legacy4Image.head,
      eventWatermark: legacy4Image.eventWatermark,
      recordFloor: legacy4Image.recordFloor,
      publicDigest:
        typeof legacy4Image.root.publicDigest === "string"
          ? legacy4Image.root.publicDigest
          : "",
      pages: members4,
      source: "legacy-4",
      format: "forge-cloud-portable/4",
    });
    expect(signed4.pages).toHaveLength(3);
    const legacy4Target = fixture(undefined, undefined, {
      key: sharedKey,
      id: "e".repeat(64),
    });
    using _legacy4TargetDb = legacy4Target.db;
    const legacy4Pin = digestBytes(canonicalJson(signed4));
    let p4 = 0;
    for (const { id } of members4) {
      const member = { id, body: legacy4Bodies.get(id)! };
      const reply = restoreV3Page(
        writableStore(legacy4Target.storage),
        legacy4Target.seal(),
        pagePayload(p4, member, signed4),
        p4 === 0 ? legacy4Pin : null,
        false,
        Project.admitLeaseRequest,
      );
      if (p4 < members4.length - 1) expect(reply.verified).toBe(false);
      p4 += 1;
    }
    expect(
      readV3Root(writableStore(legacy4Target.storage), legacy4Target.seal())
        .publicDigest,
    ).toBe(signed4.publicDigest);

    const legacySource = fixture(undefined, undefined, {
      key: sharedKey,
      id: "f".repeat(64),
    });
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
    const legacyTarget = fixture(undefined, undefined, {
      key: sharedKey,
      id: "0".repeat(64),
    });
    using _legacyTargetDb = legacyTarget.db;
    let lPage = 0;
    for (const member of legacyExport.pages) {
      restoreV3Page(
        writableStore(legacyTarget.storage),
        legacyTarget.seal(),
        pagePayload(lPage, member, legacyExport.manifest),
        lPage === 0 ? legacyExport.pin : null,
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
  "gates: 20 MiB and 64 MiB final-verify restore stay within 30s CPU and 128 MB of sampled heap growth",
  async () => {
    const build64MiBFrames = (
      buckets: number,
      perBucket: number,
      commentBytes: number,
    ) => {
      const chosen = spreadCommentedIssues(buckets * perBucket, buckets);
      return [
        ...issueFrames(chosen, 300),
        ...chosen.map((number, index) =>
          commentFrame(
            number,
            paddedValue(index + 1, commentBytes),
            BASE_TIME + index + 1,
          ),
        ),
      ];
    };

    const cases = [
      {
        label: "20 MiB",
        buckets: 256,
        expectedItems: 2560,
        minSnapshotBytes: 20 * MiB,
        transcriptPages: TRANSCRIPT_PAGES,
        bucketFillBytes: BUCKET_FILL_BYTES,
        buildFrames: () => seedBatchedRecords(spreadKeys(2560, 256), 8200, 12),
      },
      {
        label: "64 MiB",
        buckets: 512,
        expectedItems: 7680,
        minSnapshotBytes: 64 * MiB,
        transcriptPages: TRANSCRIPT_PAGES * 2,
        bucketFillBytes: BUCKET_FILL_BYTES * 2,
        buildFrames: () => build64MiBFrames(512, 15, 8300),
      },
    ] as const;

    for (const gate of cases) {
      const sharedKey = newKey();
      let target: Fixture | undefined;
      try {
        const targetFixture = fixture(undefined, undefined, {
          key: sharedKey,
          id: "b".repeat(64),
        });
        target = targetFixture;
        const targetDb = writableStore(targetFixture.storage);
        let seedInfo!: ReturnType<typeof writeSeedCheckpoint>;
        let finalIndex = 0;
        let finalPayload = "";
        const source = fixture(undefined, undefined, {
          key: sharedKey,
          id: "a".repeat(64),
        });
        try {
          expect((await source.send(probe, {})).status).toBe(200);
          seedInfo = writeSeedCheckpoint(
            source,
            gate.buckets,
            gate.buildFrames(),
          );
          expect(seedInfo.snapshotBytes).toBeGreaterThanOrEqual(
            gate.minSnapshotBytes,
          );
          const sourceDb = writableStore(source.storage);
          const exported = exportV3Stream(
            sourceDb,
            source.seal(),
            `gate-${gate.label}`,
            Project.admitLeaseRequest,
          );
          finalIndex = exported.manifest.pages.length - 1;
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
                gate.transcriptPages,
                gate.bucketFillBytes,
              );
              expect(reply.verified).toBe(false);
            }
            pageIndex += 1;
          }
        } finally {
          source.db.close();
        }

        const gc = (globalThis as { Bun?: { gc?: (force?: boolean) => void } })
          .Bun?.gc;
        gc?.(true);
        const baselineHeap = process.memoryUsage().heapUsed;
        let peakHeap = baselineHeap;
        const runSql = targetFixture.storage.sql.exec.bind(
          targetFixture.storage.sql,
        );
        targetFixture.storage.sql.exec = (statement, ...bindings) => {
          const used = process.memoryUsage().heapUsed;
          if (used > peakHeap) peakHeap = used;
          return runSql(statement, ...bindings);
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
          gate.transcriptPages,
          gate.bucketFillBytes,
        );
        const wallMs = performance.now() - wallBefore;
        const cpuDiff = process.cpuUsage(cpuBefore);
        const cpuMs = (cpuDiff.user + cpuDiff.system) / 1000;
        const endHeap = process.memoryUsage().heapUsed;
        if (endHeap > peakHeap) peakHeap = endHeap;
        const peakDeltaBytes = Math.max(0, peakHeap - baselineHeap);
        const counts = observer.snapshot();

        console.info(
          `[forge-2750 gate] ${gate.label}: snapshotBytes=${seedInfo.snapshotBytes}, buckets=${gate.buckets}, pages=${seedInfo.pages}, cpuMs=${cpuMs.toFixed(1)}, wallMs=${wallMs.toFixed(1)}, peakHeapDeltaMiB=${(peakDeltaBytes / MiB).toFixed(2)}, portableFrames=${counts["frames.portable.1"] ?? 0}, archivedFrames=${counts["frames.archived.1"] ?? 0}, reconcileVisits=${counts["visits.reconcile"] ?? 0}`,
        );

        expect(verified).toEqual({ page: finalIndex, verified: true });
        expect(counts["frames.portable.1"]).toBe(seedInfo.head);
        expect(counts["frames.archived.1"]).toBe(seedInfo.head);
        expect(counts["passes.reconcile"]).toBeGreaterThanOrEqual(1);
        expect(counts["visits.reconcile"]).toBeGreaterThanOrEqual(
          gate.expectedItems,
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
