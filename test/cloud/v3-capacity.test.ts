import { expect, setDefaultTimeout, test } from "bun:test";
import { storageLimitReporter } from "../../cloud/src/v3-maintenance.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  BUCKET_FILL_BYTES,
  DIRECTORY_BYTES,
  DIRECTORY_PAGES,
  MINIMUM_SNAPSHOT_BUCKETS,
  PAGE_BYTES,
  RELEASE_BUCKET_HEADROOM,
  ROSTER_PAGES,
  SNAPSHOT_BUCKETS,
  TRANSCRIPT_PAGES,
  VALUE_CACHE_BYTES_MAX,
  admissionRefusal,
  admissionReserve,
  admits,
  appendV3Frames,
  bucketAdmissionBytes,
  bucketCountOf,
  bucketOf,
  checkpointBucketsMaxFrom,
  directoryAdmissionBytes,
  publishV3,
  readV3Value,
  type Frame,
} from "../../cloud/src/v3-store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { storageRefusal } from "../../src/adapters/http/storage-refusal.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import {
  guardFixture,
  probe,
  recovered,
  trustedManifest,
} from "./v3-project.fixture.ts";

setDefaultTimeout(30_000);

const MiB = 1024 * 1024;
const zero = {
  transcript: 0,
  snapshot: 0,
  directory: 0,
  rows: 0,
  raw: 0,
  leases: 0,
};

test("bucket admission scales with the bucket count at the configured fill", () => {
  expect(BUCKET_FILL_BYTES).toBe(128 * 1024);
  expect(bucketAdmissionBytes(BUCKET_FILL_BYTES, 32)).toBe(4 * MiB);
  expect(bucketAdmissionBytes(BUCKET_FILL_BYTES, 256)).toBe(32 * MiB);
  expect(bucketAdmissionBytes(BUCKET_FILL_BYTES, 512)).toBe(64 * MiB);
  expect(bucketAdmissionBytes()).toBe(64 * MiB);
  expect(SNAPSHOT_BUCKETS).toBe(512);
  expect(DIRECTORY_PAGES).toBe(512);
  expect(ROSTER_PAGES).toBe(1600);
  expect(TRANSCRIPT_PAGES).toBe(576);
  expect(DIRECTORY_BYTES).toBe(32 * MiB);
});

test("a 32-bucket image admits exactly its four mebibytes and refuses one byte more", () => {
  const atLimit = { ...zero, snapshot: 4 * MiB };
  const overLimit = { ...zero, snapshot: 4 * MiB + 1 };
  expect(
    admits(zero, atLimit, zero, zero, TRANSCRIPT_PAGES, BUCKET_FILL_BYTES, 32),
  ).toBe(true);
  expect(
    admits(
      zero,
      overLimit,
      zero,
      zero,
      TRANSCRIPT_PAGES,
      BUCKET_FILL_BYTES,
      32,
    ),
  ).toBe(false);
  const refusal = admissionRefusal(
    zero,
    overLimit,
    zero,
    zero,
    TRANSCRIPT_PAGES,
    BUCKET_FILL_BYTES,
    32,
  );
  expect(refusal).toEqual({
    message:
      "This project's history is full: snapshot 4,194,305 of 4,194,304 bytes (32 buckets x 131,072 bytes). Ordinary writes are refused to keep room to release leases, stop lanes and restore. Ask the person running the server to check the storage limit.",
    observed: {
      dimension: "snapshot",
      usedBytes: 4 * MiB + 1,
      limitBytes: 4 * MiB,
      buckets: 32,
      fillBytes: BUCKET_FILL_BYTES,
    },
  });
});

test("the widest roster does not widen a smaller image admission", () => {
  const over = { ...zero, snapshot: 4 * MiB + 1 };
  expect(SNAPSHOT_BUCKETS).toBe(512);
  expect(
    admits(zero, over, zero, zero, TRANSCRIPT_PAGES, BUCKET_FILL_BYTES, 32),
  ).toBe(false);
  expect(admits(zero, { ...zero, snapshot: 64 * MiB }, zero, zero)).toBe(true);
  expect(admits(zero, { ...zero, snapshot: 64 * MiB + 1 }, zero, zero)).toBe(
    false,
  );
});

test("a directory over the old four mebibytes is admitted under the widened bound", () => {
  expect(directoryAdmissionBytes(32)).toBe(4 * MiB);
  expect(directoryAdmissionBytes(512)).toBe(32 * MiB);
  expect(admits(zero, { ...zero, directory: 5 * MiB }, zero, zero)).toBe(true);
  expect(admits(zero, { ...zero, directory: 32 * MiB }, zero, zero)).toBe(true);
  expect(admits(zero, { ...zero, directory: 32 * MiB + 1 }, zero, zero)).toBe(
    false,
  );
  expect(
    admits(
      zero,
      { ...zero, directory: 4 * MiB },
      zero,
      zero,
      TRANSCRIPT_PAGES,
      BUCKET_FILL_BYTES,
      32,
    ),
  ).toBe(true);
  expect(
    admits(
      zero,
      { ...zero, directory: 5 * MiB },
      zero,
      zero,
      TRANSCRIPT_PAGES,
      BUCKET_FILL_BYTES,
      32,
    ),
  ).toBe(false);
});

test("the client renders validated storage details and falls back to the canned text", () => {
  const details = {
    dimension: "snapshot",
    usedBytes: 4_194_305,
    limitBytes: 4_194_304,
    buckets: 32,
    fillBytes: 131_072,
  };
  expect(storageRefusal("STORAGE_LIMIT_EXCEEDED", details)).toEqual({
    code: "STORAGE_LIMIT_EXCEEDED",
    message:
      "Project storage limit exceeded: snapshot 4,194,305 of 4,194,304 bytes (32 buckets x 131,072 bytes)",
    retry: "never",
  });
  expect(storageRefusal("STORAGE_LIMIT_EXCEEDED")).toEqual({
    code: "STORAGE_LIMIT_EXCEEDED",
    message: "Project storage limit exceeded",
    retry: "never",
  });
  expect(
    storageRefusal("STORAGE_LIMIT_EXCEEDED", {
      dimension: "bucket",
      usedBytes: 248_620,
      limitBytes: 245_760,
      buckets: 32,
      fillBytes: 8192,
    }),
  ).toEqual({
    code: "STORAGE_LIMIT_EXCEEDED",
    message: "Project storage limit exceeded: bucket 248,620 of 245,760 bytes",
    retry: "never",
  });
  const invalid = [
    { ...details, dimension: "free text" },
    { ...details, usedBytes: -1 },
    { ...details, limitBytes: 1.5 },
    { ...details, buckets: 0 },
    {
      dimension: "bucket",
      usedBytes: 248_620,
      limitBytes: 245_760,
      buckets: 0,
      fillBytes: 8192,
    },
    { ...details, fillBytes: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const bad of invalid)
    expect(storageRefusal("STORAGE_LIMIT_EXCEEDED", bad)?.message).toBe(
      "Project storage limit exceeded",
    );
});

test("the legacy single-bucket portable four fixture still restores", async () => {
  const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
  const source = guardFixture(env);
  const target = guardFixture(env);
  using _source = source.db;
  using _target = target.db;
  expect((await source.send(probe, {})).status).toBe(200);
  expect(
    (
      await source.send(`${probe}/commits`, {
        frames: [{ operation: "fixture.note", time: 1, events: [] }],
      })
    ).status,
  ).toBe(200);
  expect((await source.send(`${probe}/checkpoint`, {})).status).toBe(200);
  const pages = source.db
    .query<{ id: string; body: string }, []>(
      "SELECT id, body FROM cloud_v3_pages ORDER BY id",
    )
    .all()
    .map((page) =>
      page.id === "transcript:0"
        ? { ...page, body: canonicalJson([{ sequence: 1 }]) }
        : page,
    );
  const root = JSON.parse(
    source.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root")
      .get()!.body,
  ) as Record<string, unknown>;
  const manifest = trustedManifest(target.seal(), {
    format: "forge-cloud-portable/4",
    head: 1,
    eventWatermark: root.eventWatermark as number,
    recordFloor: 0,
    publicDigest: root.publicDigest as string,
    pages: pages.map(({ id, body }) => ({
      id,
      bytes: Buffer.byteLength(body),
      hash: digestBytes(body),
    })),
    source: String(source.context.id),
  });
  const pin = digestBytes(canonicalJson(manifest));
  for (const [page, member] of pages.entries())
    expect(
      await target.send(
        "restore",
        { page, ...member, ...(page === 0 && { manifest }) },
        page === 0 ? { "X-Forge-Manifest-Digest": pin } : {},
      ),
    ).toMatchObject({
      status: 200,
      body: { ok: true, value: { page, verified: page === pages.length - 1 } },
    });
  expect(await target.send("status")).toMatchObject({
    status: 200,
    body: { ok: true, value: { initialized: true, stopped: true } },
  });
});

test("a filled image does not grow past the minimum bucket count at checkpoint", async () => {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: "8192",
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const put = (key: string, value: string): Frame => ({
    operation: "fixture.put",
    time: 1,
    events: [{ key, revision: 1, value }],
    changes: [{ key, value: { revision: 1, value } }],
  });
  const checkpoint = async (times: number) => {
    for (let index = 0; index < times; index++)
      expect((await f.send(`${probe}/checkpoint`, {})).status).toBe(200);
    return recovered(db, f.seal());
  };
  const pad = "x".repeat(120_000);
  let image = recovered(db, f.seal());
  appendV3Frames(db, f.seal(), [put("r1", pad)], () => image);
  publishV3(image);
  image = await checkpoint(8);
  expect(bucketCountOf(image.root)).toBe(MINIMUM_SNAPSHOT_BUCKETS / 2);
  let secondKey = "";
  for (let index = 1000; secondKey === ""; index++) {
    const key = `r${index}`;
    if (
      bucketOf("record", key, MINIMUM_SNAPSHOT_BUCKETS) !==
      bucketOf("record", "r1", MINIMUM_SNAPSHOT_BUCKETS)
    )
      secondKey = key;
  }
  appendV3Frames(db, f.seal(), [put(secondKey, pad)], () => image);
  publishV3(image);
  image = await checkpoint(8);
  expect(bucketCountOf(image.root)).toBe(MINIMUM_SNAPSHOT_BUCKETS);
});

const groupedBytes = (bytes: number): string =>
  String(bytes).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

const putRecord = (key: string, value: string, revision = 1): Frame => ({
  operation: "fixture.put",
  time: revision,
  events: [{ key, revision, value }],
  changes: [{ key, value: { revision, value } }],
});

function keysOnePerBucket(buckets: number) {
  const keys: string[] = [];
  const used = new Set<number>();
  for (let index = 1; keys.length < buckets; index++) {
    const key = `r${index}`;
    const ordinal = bucketOf("record", key, buckets);
    if (used.has(ordinal)) continue;
    used.add(ordinal);
    keys.push(key);
  }
  return keys;
}

async function drainStable(
  f: ReturnType<typeof guardFixture>,
  fillBytes?: number,
) {
  const db = writableStore(f.storage);
  let previous = -1;
  let drained = false;
  for (let turn = 0; turn < 60; turn++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    const count = bucketCountOf(
      recovered(db, f.seal(), undefined, fillBytes).root,
    );
    if (
      (reply.body as { value: { more: boolean } }).value.more === false &&
      count === previous
    ) {
      drained = true;
      break;
    }
    previous = count;
  }
  expect(drained).toBe(true);
  return recovered(db, f.seal(), undefined, fillBytes);
}

test("checkpoint growth cap env accepts powers of two between 32 and 512 and refuses other values", () => {
  const key = "FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX";
  expect(checkpointBucketsMaxFrom({})).toBe(32);
  expect(checkpointBucketsMaxFrom({ [key]: undefined })).toBe(32);
  for (const [raw, expected] of [
    ["32", 32],
    ["64", 64],
    ["128", 128],
    ["256", 256],
    ["512", 512],
    [64, 64],
    [256, 256],
    [512, 512],
  ] as const)
    expect(checkpointBucketsMaxFrom({ [key]: raw })).toBe(expected);
  const refusal = {
    code: "UNAVAILABLE",
    message:
      "FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX must be a power of two between 32 and 512",
    retry: "never",
  } as const;
  for (const raw of [
    "1024",
    "48",
    "16",
    "0",
    "junk",
    "-64",
    "64.5",
    "",
    48,
    1024,
    16,
    0,
    64.5,
    true,
    null,
  ]) {
    let failure: unknown;
    try {
      checkpointBucketsMaxFrom({ [key]: raw });
    } catch (error) {
      failure = error;
    }
    expect((failure as ForgeFailure).error).toEqual(refusal);
  }
});

test("checkpoint growth includes the admission reserve when no page exceeds the fill", async () => {
  const growthFillBytes = 8192;
  const reducedFillBytes = 4096;
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(growthFillBytes),
    FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "256",
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const keys = keysOnePerBucket(MINIMUM_SNAPSHOT_BUCKETS);
  const seedPad = "x".repeat(7000);
  const reservePad = "x".repeat(3780);
  let image = recovered(db, f.seal(), undefined, growthFillBytes);
  appendV3Frames(
    db,
    f.seal(),
    keys.map((key) => putRecord(key, seedPad)),
    () => image,
  );
  publishV3(image);
  image = await drainStable(f, growthFillBytes);
  expect(bucketCountOf(image.root)).toBe(MINIMUM_SNAPSHOT_BUCKETS);
  appendV3Frames(
    db,
    f.seal(),
    keys.map((key) => putRecord(key, reservePad, 2)),
    () => image,
  );
  publishV3(image);
  image = await drainStable(f, growthFillBytes);
  expect(bucketCountOf(image.root)).toBe(MINIMUM_SNAPSHOT_BUCKETS);
  const snapshotBytes = image.root.bytes.snapshot ?? 0;
  const reserve = admissionReserve(
    db,
    image,
    Date.now(),
    MINIMUM_SNAPSHOT_BUCKETS,
  );
  expect(snapshotBytes).toBeLessThan(
    MINIMUM_SNAPSHOT_BUCKETS * reducedFillBytes,
  );
  expect(snapshotBytes + reserve.snapshot).toBeGreaterThan(
    MINIMUM_SNAPSHOT_BUCKETS * reducedFillBytes,
  );
  expect(snapshotBytes + reserve.snapshot).toBeLessThanOrEqual(
    2 * MINIMUM_SNAPSHOT_BUCKETS * reducedFillBytes,
  );
  for (const page of image.root.pages)
    if (page.kind === "snapshot")
      expect(page.bytes).toBeLessThanOrEqual(reducedFillBytes);
  f.env.FORGE_CLOUD_V3_BUCKET_FILL_BYTES = String(reducedFillBytes);
  f.restart();
  image = await drainStable(f, reducedFillBytes);
  expect(bucketCountOf(image.root)).toBe(2 * MINIMUM_SNAPSHOT_BUCKETS);
  for (const key of keys)
    expect(readV3Value(db, image, "record", key)).toEqual(reservePad);
});

test("one oversize slot does not grow buckets that cannot split it", async () => {
  const fillBytes = 8192;
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "256",
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const keys = keysOnePerBucket(MINIMUM_SNAPSHOT_BUCKETS);
  const seedPad = "x".repeat(7000);
  let image = recovered(db, f.seal(), undefined, fillBytes);
  appendV3Frames(
    db,
    f.seal(),
    keys.map((key) => putRecord(key, seedPad)),
    () => image,
  );
  publishV3(image);
  image = await drainStable(f, fillBytes);
  expect(bucketCountOf(image.root)).toBe(MINIMUM_SNAPSHOT_BUCKETS);
  const oversizedPad = "x".repeat(20_000);
  appendV3Frames(
    db,
    f.seal(),
    [putRecord(keys[0]!, oversizedPad, 2)],
    () => image,
  );
  publishV3(image);
  image = await drainStable(f, fillBytes);
  expect(bucketCountOf(image.root)).toBe(MINIMUM_SNAPSHOT_BUCKETS);
  const ordinal = bucketOf("record", keys[0]!, MINIMUM_SNAPSHOT_BUCKETS);
  const page = image.root.pages.find(
    (entry) => entry.kind === "snapshot" && entry.ordinal === ordinal,
  );
  expect(page?.bytes).toBeGreaterThan(fillBytes);
  expect(page?.count).toBe(1);
  expect(readV3Value(db, image, "record", keys[0]!)).toEqual(oversizedPad);
});

test("a skewed image converges at the 256-bucket cap without roster failure", async () => {
  const fillBytes = 8192;
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "256",
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const targets = Array.from({ length: 8 }, (_value, index) => index * 32);
  const keysByBucket = new Map(
    targets.map((target) => [target, [] as string[]]),
  );
  for (
    let index = 1;
    [...keysByBucket.values()].some((keys) => keys.length < 4);
    index++
  ) {
    const key = `r${index}`;
    const keys = keysByBucket.get(bucketOf("record", key, 256));
    if (keys !== undefined && keys.length < 4) keys.push(key);
  }
  const keys = targets.flatMap((target) => keysByBucket.get(target)!);
  expect(keys).toHaveLength(32);
  expect(new Set(keys.map((key) => bucketOf("record", key, 32))).size).toBe(1);
  expect(new Set(keys.map((key) => bucketOf("record", key, 64))).size).toBe(2);
  expect(new Set(keys.map((key) => bucketOf("record", key, 128))).size).toBe(4);
  expect(new Set(keys.map((key) => bucketOf("record", key, 256))).size).toBe(8);
  keys.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const pad = "x".repeat(7000);
  let image = recovered(db, f.seal(), undefined, fillBytes);
  appendV3Frames(
    db,
    f.seal(),
    keys.map((key) => putRecord(key, pad)),
    () => image,
  );
  publishV3(image);
  image = await drainStable(f, fillBytes);
  expect(bucketCountOf(image.root)).toBe(256);
  for (const key of keys)
    expect(readV3Value(db, image, "record", key)).toEqual(pad);
  for (const page of image.root.pages)
    expect(page.bytes).toBeLessThanOrEqual(PAGE_BYTES);
});

test("a checkpoint grows from 256 to 512 buckets under the raised cap and the grown image recovers", async () => {
  const fillBytes = 8192;
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "512",
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const pad = "x".repeat(8000);
  let lowerKey = "";
  let upperKey = "";
  for (let index = 1; lowerKey === "" || upperKey === ""; index++) {
    const key = `r${index}`;
    if (bucketOf("record", key, 256) !== 0) continue;
    if (bucketOf("record", key, 512) === 0 && lowerKey === "") lowerKey = key;
    if (bucketOf("record", key, 512) === 256 && upperKey === "") upperKey = key;
  }
  const keys = [lowerKey, upperKey].sort(
    (a, b) => Number(a.slice(1)) - Number(b.slice(1)),
  );
  let image = recovered(db, f.seal(), undefined, fillBytes);
  appendV3Frames(
    db,
    f.seal(),
    keys.map((key) => putRecord(key, pad)),
    () => image,
  );
  publishV3(image);
  const counts: number[] = [];
  for (let turn = 0; turn < 10 && counts.at(-1) !== 512; turn++) {
    expect((await f.send(`${probe}/checkpoint`, {})).status).toBe(200);
    image = recovered(db, f.seal(), undefined, fillBytes);
    counts.push(bucketCountOf(image.root));
  }
  const at256 = counts.indexOf(256);
  expect(at256).toBeGreaterThanOrEqual(0);
  expect(counts[at256 + 1]).toBe(512);
  f.restart();
  const reloaded = recovered(db, f.seal(), undefined, fillBytes);
  expect(bucketCountOf(reloaded.root)).toBe(512);
  expect(readV3Value(db, reloaded, "record", lowerKey)).toEqual(pad);
  expect(readV3Value(db, reloaded, "record", upperKey)).toEqual(pad);
});

test("a checkpoint grows to the smallest sufficient buckets under the opt-in cap and the grown image restores at the same count", async () => {
  const fillBytes = 8192;
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fillBytes),
    FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "256",
  };
  const f = guardFixture(env);
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const pad = "x".repeat(8000);
  const put = (key: string): Frame => ({
    operation: "fixture.put",
    time: 1,
    events: [{ key, revision: 1, value: pad }],
    changes: [{ key, value: { revision: 1, value: pad } }],
  });
  const keys: string[] = [];
  const usedAt64 = new Set<number>();
  for (let index = 1; keys.length < 40; index++) {
    const key = `r${index}`;
    const ordinal = bucketOf("record", key, 64);
    if (usedAt64.has(ordinal)) continue;
    usedAt64.add(ordinal);
    keys.push(key);
  }
  let image = recovered(db, f.seal());
  for (const key of keys.slice(0, 30)) {
    appendV3Frames(db, f.seal(), [put(key)], () => image);
    publishV3(image);
  }
  image = await drainStable(f);
  for (const key of keys.slice(30)) {
    appendV3Frames(db, f.seal(), [put(key)], () => image);
    publishV3(image);
  }
  image = await drainStable(f);
  expect(bucketCountOf(image.root)).toBe(64);
  expect(image.root.bytes.snapshot).toBeGreaterThan(32 * fillBytes);
  expect(image.root.bytes.snapshot).toBeLessThanOrEqual(64 * fillBytes);
  for (const key of keys)
    expect(readV3Value(db, image, "record", key)).toEqual(pad);
  const pages = f.db
    .query<{ id: string; body: string }, []>(
      "SELECT id, body FROM cloud_v3_pages ORDER BY id",
    )
    .all();
  expect(pages.filter(({ id }) => id.startsWith("snapshot:"))).toHaveLength(64);
  expect(pages.filter(({ id }) => id.startsWith("directory:"))).toHaveLength(
    64,
  );
  for (const page of pages)
    expect(Buffer.byteLength(page.body)).toBeLessThanOrEqual(PAGE_BYTES);
  expect(
    admits(
      zero,
      { ...zero, snapshot: 64 * fillBytes },
      zero,
      zero,
      TRANSCRIPT_PAGES,
      fillBytes,
      64,
    ),
  ).toBe(true);
  expect(
    admits(
      zero,
      { ...zero, snapshot: 64 * fillBytes + 1 },
      zero,
      zero,
      TRANSCRIPT_PAGES,
      fillBytes,
      64,
    ),
  ).toBe(false);
  expect(
    admissionRefusal(
      zero,
      { ...zero, snapshot: 64 * fillBytes + 1 },
      zero,
      zero,
      TRANSCRIPT_PAGES,
      fillBytes,
      64,
    ),
  ).toEqual({
    message:
      "This project's history is full: snapshot 524,289 of 524,288 bytes (64 buckets x 8,192 bytes). Ordinary writes are refused to keep room to release leases, stop lanes and restore. Ask the person running the server to check the storage limit.",
    observed: {
      dimension: "snapshot",
      usedBytes: 64 * fillBytes + 1,
      limitBytes: 64 * fillBytes,
      buckets: 64,
      fillBytes,
    },
  });
  const exportedResponse = await f.fetch(
    new Request("https://fixture.example/p/a/export", { method: "POST" }),
  );
  expect(exportedResponse.status).toBe(200);
  const exported = (await exportedResponse.json()) as {
    ok: boolean;
    value: {
      manifest: Record<string, unknown>;
      pin: string;
      pages: { id: string; body: string }[];
    };
  };
  const { manifest, pin, pages: exportedPages } = exported.value;
  expect(pin).toBe(digestBytes(canonicalJson(manifest)));
  const target = guardFixture(env, {
    key: f.env.V3_SEAL_KEY as string,
  });
  using _target = target.db;
  for (const [page, member] of exportedPages.entries()) {
    const reply = await target.send(
      "restore",
      {
        page,
        ...member,
        ...(page === 0 && { manifest }),
      },
      page === 0 ? { "X-Forge-Manifest-Digest": pin } : {},
    );
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      ok: true,
      value: { page, verified: page === exportedPages.length - 1 },
    });
  }
  const restored = recovered(writableStore(target.storage), target.seal());
  expect(bucketCountOf(restored.root)).toBe(64);
  expect(restored.root.publicDigest).toBe(image.root.publicDigest);
  const restoredStore = writableStore(target.storage);
  for (const key of keys)
    expect(readV3Value(restoredStore, restored, "record", key)).toEqual(pad);
});

test("checkpoint skew retries at twice the buckets under the opt-in cap", async () => {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: "8192",
    FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX: "256",
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const pad = "x".repeat(8000);
  const put = (key: string): Frame => ({
    operation: "fixture.put",
    time: 1,
    events: [{ key, revision: 1, value: pad }],
    changes: [{ key, value: { revision: 1, value: pad } }],
  });
  let firstKey = "";
  let secondKey = "";
  for (let index = 1; firstKey === ""; index++) {
    const candidate = `r${index}`;
    for (let other = index + 1; secondKey === ""; other++) {
      const partner = `r${other}`;
      if (
        bucketOf("record", candidate, 32) === bucketOf("record", partner, 32) &&
        bucketOf("record", candidate, 64) !== bucketOf("record", partner, 64)
      ) {
        firstKey = candidate;
        secondKey = partner;
      }
    }
  }
  let image = recovered(db, f.seal());
  for (const key of [firstKey, secondKey]) {
    appendV3Frames(db, f.seal(), [put(key)], () => image);
    publishV3(image);
  }
  image = await drainStable(f);
  expect(bucketCountOf(image.root)).toBe(64);
  for (const key of [firstKey, secondKey])
    expect(readV3Value(db, image, "record", key)).toEqual(pad);
});

test("a bucket at the default cap refuses with validated bucket details", async () => {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: "8192",
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const pad = "x".repeat(8000);
  const bodyBytes = Buffer.byteLength(canonicalJson(pad));
  const put = (key: string): Frame => ({
    operation: "fixture.put",
    time: 1,
    events: [{ key, revision: 1, value: pad }],
    changes: [{ key, value: { revision: 1, value: pad } }],
  });
  const keys: string[] = [];
  for (let index = 1; keys.length < 30; index++) {
    const key = `r${index}`;
    if (bucketOf("record", key, MINIMUM_SNAPSHOT_BUCKETS) === 0) keys.push(key);
  }
  let image = recovered(db, f.seal(), undefined, 8192);
  for (const key of keys) {
    appendV3Frames(db, f.seal(), [put(key)], () => image);
    publishV3(image);
  }
  image = await drainStable(f, 8192);
  let extraKey = "";
  for (let index = 1000; extraKey === ""; index++) {
    const key = `r${index}`;
    if (bucketOf("record", key, MINIMUM_SNAPSHOT_BUCKETS) === 0) extraKey = key;
  }
  const usedBytes = image.bucketUsage[0]!.snapshot + bodyBytes;
  let failure: unknown;
  try {
    appendV3Frames(db, f.seal(), [put(extraKey)], () => image);
  } catch (error) {
    failure = error;
  }
  expect((failure as ForgeFailure).error).toEqual({
    code: "STORAGE_LIMIT_EXCEEDED",
    message: `This project's history is full: a single bucket reached its page limit of ${groupedBytes(PAGE_BYTES - RELEASE_BUCKET_HEADROOM)} bytes at ${groupedBytes(usedBytes)} bytes. Export and archive closed work.`,
    retry: "never",
    observed: {
      dimension: "bucket",
      usedBytes,
      limitBytes: PAGE_BYTES - RELEASE_BUCKET_HEADROOM,
      buckets: MINIMUM_SNAPSHOT_BUCKETS,
      fillBytes: 8192,
    },
  });
});

test("the verified value cache stays byte bounded and returns identical values while evicting", async () => {
  expect(VALUE_CACHE_BYTES_MAX).toBe(8 * MiB);
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_CLOUD_V3_BUCKET_FILL_BYTES: "8192",
  });
  using _db = f.db;
  expect((await f.send(probe, {})).status).toBe(200);
  const db = writableStore(f.storage);
  const pad = "x".repeat(4000);
  const bodyBytes = Buffer.byteLength(canonicalJson(pad));
  const put = (key: string): Frame => ({
    operation: "fixture.put",
    time: 1,
    events: [{ key, revision: 1, value: pad }],
    changes: [{ key, value: { revision: 1, value: pad } }],
  });
  const keys = ["r1", "r2", "r3"];
  let image = recovered(db, f.seal());
  for (const key of keys) {
    appendV3Frames(db, f.seal(), [put(key)], () => image);
    publishV3(image);
  }
  image = await drainStable(f);
  const cachedBytes = (candidate: typeof image): number =>
    [...candidate.values.values()].reduce(
      (total, entry) =>
        total + ("length" in entry.slot ? entry.slot.length : 0),
      0,
    );
  const expected = keys.map((key) => readV3Value(db, image, "record", key));
  expect(expected).toEqual(keys.map(() => pad));
  expect(image.valueCacheBytes).toBe(cachedBytes(image));
  const capped = recovered(db, f.seal());
  capped.valueCacheMaxBytes = bodyBytes;
  expect(keys.map((key) => readV3Value(db, capped, "record", key))).toEqual(
    expected,
  );
  expect(capped.values.size).toBe(1);
  expect(capped.valueCacheBytes).toBe(bodyBytes);
  expect([...capped.values.keys()]).toEqual([`record:${keys[2]!}`]);
  capped.values.clear();
  capped.valueCacheBytes = 0;
  expect(keys.map((key) => readV3Value(db, capped, "record", key))).toEqual(
    expected,
  );
  expect(capped.valueCacheBytes).toBe(cachedBytes(capped));
  image = capped;
  image.valueCacheMaxBytes = VALUE_CACHE_BYTES_MAX;
  readV3Value(db, image, "record", keys[0]!);
  expect(image.values.has(`record:${keys[0]!}`)).toBe(true);
  const freshPad = "y".repeat(4000);
  appendV3Frames(
    db,
    f.seal(),
    [
      {
        operation: "fixture.put",
        time: 2,
        events: [{ key: keys[0]!, revision: 2, value: freshPad }],
        changes: [{ key: keys[0]!, value: { revision: 2, value: freshPad } }],
      },
    ],
    () => image,
  );
  publishV3(image);
  expect(image.values.has(`record:${keys[0]!}`)).toBe(false);
  expect(image.valueCacheBytes).toBe(cachedBytes(image));
  expect(readV3Value(db, image, "record", keys[0]!)).toEqual(freshPad);
});

test("only configurable limits log settings once per burst per dimension", () => {
  const lines: string[] = [];
  const report = storageLimitReporter((line) => lines.push(line));
  report("snapshot", 4 * MiB, 0);
  report("snapshot", 4 * MiB, 50_000);
  report("snapshot", 4 * MiB, 70_000);
  report("transcript", MiB, 70_000);
  report("directory", 4 * MiB, 70_000);
  report("snapshot", 4 * MiB, 140_000);
  report("directory", DIRECTORY_BYTES, 200_000);
  report("bucket", PAGE_BYTES, 200_000);
  report("rows", 1024, 200_000);
  const snapshot = {
    event: "forge.v3.maintenance",
    dimension: "snapshot",
    settings: [
      "FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX",
      "FORGE_CLOUD_V3_BUCKET_FILL_BYTES",
    ],
  };
  expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
    snapshot,
    {
      event: "forge.v3.maintenance",
      dimension: "transcript",
      settings: ["FORGE_CLOUD_V3_TRANSCRIPT_PAGES"],
    },
    {
      event: "forge.v3.maintenance",
      dimension: "directory",
      settings: ["FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX"],
    },
    snapshot,
  ]);
}, 1000);
