import { expect, setDefaultTimeout, test } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import {
  BUCKET_FILL_BYTES,
  DIRECTORY_BYTES,
  DIRECTORY_PAGES,
  MINIMUM_SNAPSHOT_BUCKETS,
  ROSTER_PAGES,
  SNAPSHOT_BUCKETS,
  TRANSCRIPT_PAGES,
  admissionRefusal,
  admits,
  appendV3Frames,
  bucketAdmissionBytes,
  bucketCountOf,
  bucketOf,
  directoryAdmissionBytes,
  publishV3,
  type Frame,
} from "../../cloud/src/v3-store.ts";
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
      "This project's history is full: snapshot 4,194,305 of 4,194,304 bytes (32 buckets x 131,072 bytes). Ordinary writes are refused to keep room to release leases, stop lanes and restore.",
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
  const invalid = [
    { ...details, dimension: "free text" },
    { ...details, usedBytes: -1 },
    { ...details, limitBytes: 1.5 },
    { ...details, buckets: 0 },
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
  expect(bucketCountOf(image.root)).toBe(MINIMUM_SNAPSHOT_BUCKETS);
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
