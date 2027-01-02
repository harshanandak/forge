import { expect } from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import { inventory } from "../../cloud/src/v3-checkpoint.ts";
import * as store from "../../cloud/src/v3-store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
} from "../../src/core/config/pointer.ts";
import type {
  ForgeError,
  LeaseHolder,
  LeaseRecord,
} from "../../src/generated/types.ts";
import {
  guardFixture,
  newKey,
  noWrites,
  probe,
  recovered,
  type FixtureSnapshot,
} from "./v3-project.fixture.ts";
import {
  buffers as pageBuffers,
  jsonBytes as bytes,
  pages as pagesOf,
  rootedRecount,
  tail as rowsOf,
} from "./v3-usage.fixture.ts";
const timeout = 30_000;
const now = Date.parse("2026-11-20T12:00:00.000Z");
const hour = 3_600_000;
const expiry = now + 2 * hour;
const owner = "owner-a";
const holder: LeaseHolder = {
  actor: { kind: "agent", id: "fixture" },
  session: { id: "fixture", device: owner },
};
const largeHolder: LeaseHolder = {
  ...holder,
  session: {
    ...holder.session,
    id: "fixture" + "x".repeat(181),
    agent: "\u0001".repeat(200),
    harness: "\u0001".repeat(200),
  },
};
function groupedBytes(bytes: number): string {
  return String(bytes).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
function historyFullOf(
  dimension: Dimension,
  usedBytes: number,
  limitBytes: number,
  buckets = store.MINIMUM_SNAPSHOT_BUCKETS,
  fillBytes = TEST_BUCKET_FILL_BYTES,
): ForgeError {
  const guidance =
    dimension === "transcript" ||
    dimension === "snapshot" ||
    (dimension === "directory" && limitBytes < store.DIRECTORY_BYTES)
      ? " Ask the person running the server to check the storage limit."
      : "";
  const named =
    dimension === "snapshot"
      ? `snapshot ${groupedBytes(usedBytes)} of ${groupedBytes(limitBytes)} bytes (${buckets} buckets x ${groupedBytes(fillBytes)} bytes)`
      : dimension === "rows" || dimension === "leases"
        ? `${dimension} ${usedBytes} of ${limitBytes}`
        : `${dimension} ${groupedBytes(usedBytes)} of ${groupedBytes(limitBytes)} bytes`;
  return {
    code: "STORAGE_LIMIT_EXCEEDED",
    message:
      dimension === "leases"
        ? `Too many live claims (limit ${limitBytes}). Release one with forge issue release <id> and retry.`
        : `This project's history is full: ${named}. Ordinary writes are refused to keep room to release leases, stop lanes and restore.${guidance}`,
    retry: dimension === "leases" ? "reconcile_first" : "never",
    observed: { dimension, usedBytes, limitBytes, buckets, fillBytes },
  };
}
const bucketFullOf = (
  usedBytes: number,
  limitBytes: number,
  buckets: number,
  fillBytes: number,
): ForgeError => ({
  code: "STORAGE_LIMIT_EXCEEDED",
  message: `This project's history is full: a single bucket reached its page limit of ${groupedBytes(limitBytes)} bytes at ${groupedBytes(usedBytes)} bytes. Export and archive closed work.`,
  retry: "never",
  observed: { dimension: "bucket", usedBytes, limitBytes, buckets, fillBytes },
});
const TEST_TRANSCRIPT_PAGES = 3;
const TEST_BUCKET_FILL_BYTES = 8192;
const capacityEnv = {
  FORGE_CLOUD_V3_TRANSCRIPT_PAGES: String(TEST_TRANSCRIPT_PAGES),
  FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(TEST_BUCKET_FILL_BYTES),
};
const capacityFixture = (
  env?: unknown,
  setup?: Parameters<typeof guardFixture>[1],
  initial?: FixtureSnapshot,
) =>
  guardFixture(
    { ...capacityEnv, ...(env as object | undefined) },
    setup,
    undefined,
    initial,
  );
const cap = {
  transcript: store.transcriptAdmissionBytes(TEST_TRANSCRIPT_PAGES),
  snapshot: store.bucketAdmissionBytes(
    TEST_BUCKET_FILL_BYTES,
    store.MINIMUM_SNAPSHOT_BUCKETS,
  ),
  directory: store.directoryAdmissionBytes(store.MINIMUM_SNAPSHOT_BUCKETS),
  rows: 1024,
  raw: 1_048_576,
  leases: 64,
};
const hard = { ...cap, raw: 16 * 1_048_576, leases: Infinity };
const empty = {
  transcript: 0,
  snapshot: 0,
  directory: 0,
  rows: 0,
  raw: 0,
  leases: 0,
};
const stop = {
  ...empty,
  transcript: 4096,
  snapshot: 4096,
  directory: 512,
  rows: 1,
  raw: 4096,
};
const activation = {
  ...empty,
  transcript: 2049,
  snapshot: 2736,
  directory: 175,
  rows: 1,
  raw: 2048,
};
const remaining = {
  ...empty,
  transcript: 7168,
  snapshot: 4096,
  directory: 1024,
  rows: 2,
  raw: 7168,
};
type Measure = typeof empty;
type Dimension = keyof Measure;
type Usage = Pick<Measure, "transcript" | "snapshot" | "directory">;
type Fixture = ReturnType<typeof guardFixture>;
type Image = store.V3Image;
type Body = store.Frame & { format: "forge-cloud-commit/3"; sequence: number };
type Slot =
  | { revision?: number; value: unknown; updatedAt?: string }
  | { revision?: number; deleted: true };
type Item = readonly [
  collection: string,
  key: string,
  body: string | null,
  revision: number | undefined,
  updatedAt?: string,
];
const dimensions = Object.keys(cap) as Dimension[];
const add = (left: Measure, right: Measure): Measure =>
  Object.fromEntries(
    dimensions.map((key) => [key, left[key] + right[key]]),
  ) as Measure;
const negate = (value: Measure): Measure =>
  Object.fromEntries(dimensions.map((key) => [key, -value[key]])) as Measure;
const ordinary = add(add(stop, activation), remaining);
const dbOf = (f: Fixture) => writableStore(f.storage);
const cold = (f: Fixture) =>
  recovered(
    dbOf(f),
    f.seal(),
    store.transcriptPagesFrom(f.env),
    store.bucketFillBytesFrom(f.env),
  );
const fixtureCaps = (
  f: Fixture,
  buckets = store.MINIMUM_SNAPSHOT_BUCKETS,
): Measure => ({
  ...cap,
  transcript: store.transcriptAdmissionBytes(store.transcriptPagesFrom(f.env)),
  snapshot: store.bucketAdmissionBytes(
    store.bucketFillBytesFrom(f.env),
    Math.max(store.MINIMUM_SNAPSHOT_BUCKETS, buckets),
  ),
  directory: store.directoryAdmissionBytes(
    Math.max(store.MINIMUM_SNAPSHOT_BUCKETS, buckets),
  ),
});
const membersOf = (f: Fixture) =>
  [...pagesOf(f)]
    .filter(([id]) => id.startsWith("transcript:"))
    .sort(([a], [b]) => Number(a.split(":")[1]) - Number(b.split(":")[1]))
    .flatMap(([, body]) => JSON.parse(body) as unknown[]);
const encoded = (frame: store.Frame, sequence: number): Body => ({
  ...frame,
  format: "forge-cloud-commit/3",
  sequence,
});
const note = (time = Date.now()): store.Frame => ({
  operation: "fixture.note",
  time,
  events: [],
});
function paddedNote(
  size: number,
  sequence: number,
  time = Date.now(),
): store.Frame {
  const frame = {
    ...note(time),
    operation: "fixture.fill",
    events: [{ pad: "" }],
  };
  const padding = size - bytes(encoded(frame, sequence));
  frame.events[0]!.pad = "x".repeat(padding);
  return frame;
}
const put = (
  ...events: { key: string; revision: number; value: unknown }[]
): store.Frame => ({
  ...note(),
  operation: "fixture.put",
  events,
  changes: events.map(({ key, revision, value }) => ({
    key,
    value: { revision, value },
  })),
});
const record = (value: unknown, key = "r1", revision = 1) =>
  put({ key, revision, value });
function archived(frame: Body): unknown {
  if (frame.outcome?.result === undefined) return frame;
  const { result, ...outcome } = frame.outcome;
  return {
    ...frame,
    outcome: { ...outcome, resultDigest: digestValue(result) },
  };
}
function directory(
  [collection, key, body, revision, updatedAt]: Item,
  buckets = 1,
) {
  const identity = {
    collection,
    key,
    ...(revision === undefined ? {} : { revision }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
  const ordinal = bucketOrdinal(collection, key, buckets);
  return (
    bytes(
      body === null
        ? { ...identity, deleted: true }
        : {
            ...identity,
            page: `snapshot:${ordinal}`,
            offset: 999999,
            length: 999999,
            digest: "sha256:" + "0".repeat(64),
          },
    ) + 1
  );
}
const bucketOrdinal = (collection: string, key: string, buckets: number) =>
  store.bucketOf(
    collection as Parameters<typeof store.bucketOf>[0],
    key,
    buckets,
  );
function recount(
  items: readonly Item[],
  members: readonly unknown[],
  buckets = 1,
): Usage {
  return {
    transcript: bytes(members),
    snapshot: items.reduce(
      (sum, [, , body]) => sum + (body === null ? 0 : Buffer.byteLength(body)),
      0,
    ),
    directory:
      2 * buckets +
      items.reduce((sum, item) => sum + directory(item, buckets), 0),
  };
}
function assertUsage(f: Fixture, image: Image) {
  const actual = rootedRecount(f, image);
  const transcriptPages = [...pagesOf(f).keys()].filter((id) =>
    id.startsWith("transcript:"),
  ).length;
  expect(image.usage).toEqual({
    ...actual,
    transcript: actual.transcript + Math.max(0, transcriptPages - 1),
  });
}
const itemKey = (collection: string, key: string) => collection + ":" + key;
function applyFrame(items: Map<string, Item>, frame: store.Frame) {
  const { lease, outcome, witness, time } = frame;
  const save = (
    collection: string,
    key: string,
    value: unknown,
    revision?: number,
    updatedAt?: string,
  ) => {
    items.set(
      itemKey(collection, key),
      updatedAt === undefined
        ? [collection, key, canonicalJson(value), revision]
        : [collection, key, canonicalJson(value), revision, updatedAt],
    );
  };
  if (lease) save("lease", lease.subject, lease);
  if (outcome)
    save("outcome", outcome.id, { ...(lease && { lease }), outcome, time });
  if (witness) save("witness", witness.id, { lease, witness });
  for (const { key, value } of (frame.changes ?? []) as {
    key: string;
    value: Slot;
  }[]) {
    if ("deleted" in value)
      items.set(itemKey("record", key), ["record", key, null, value.revision]);
    else save("record", key, value.value, value.revision, value.updatedAt);
  }
}
const leaseScope = (device: string) => ({
  version: 2 as const,
  principal: digestValue(["owner", device, device]),
});
const leaseId = (device: string, raw: string) =>
  "l2:" + digestValue([2, "lease", ["owner", device, device], raw]).slice(7);
type LeaseRoute = "claim" | "renew" | "release";
function leaseFrame(
  route: LeaseRoute,
  subject: string,
  leaseHolder: LeaseHolder,
  rawId: string,
  time: number,
  retryUntil: number,
  generation: number,
  ttlMs: number | null,
  prior?: LeaseRecord,
  error?: ForgeError,
): store.Frame {
  const device = leaseHolder.session.device!;
  const scope = leaseScope(device);
  const id = leaseId(device, rawId);
  const fingerprint = canonicalJson({
    scope,
    route,
    subject,
    holder: leaseHolder,
    generation: route === "claim" ? null : generation,
    ttlMs,
  });
  const outcome = {
    id,
    scope: { family: "lease" as const, ...scope },
    fingerprint,
    retryUntil,
    status: error?.code ?? "ok",
  };
  const frame = { operation: "lease." + route, time, events: [] };
  if (error) return { ...frame, outcome: { ...outcome, result: error } };
  const lease =
    route === "release"
      ? {
          ...prior!,
          holder: leaseHolder,
          releasedAt: new Date(time).toISOString(),
        }
      : {
          subject,
          holder: leaseHolder,
          generation,
          expiresAt: new Date(time + ttlMs!).toISOString(),
        };
  return {
    ...frame,
    lease,
    outcome,
    ...(route === "claim" && {
      witness: {
        namespace: "forge/work",
        id,
        subject,
        generation,
        digest: digestBytes(fingerprint),
      },
    }),
  };
}
function releaseCost(
  lease: LeaseRecord,
  frame: store.Frame,
  sequence: number,
): Measure {
  const row = encoded(frame, sequence);
  const outcome = frame.outcome!;
  const item: Item = [
    "outcome",
    outcome.id,
    canonicalJson({ lease: frame.lease, outcome, time: frame.time }),
    undefined,
  ];
  return {
    transcript: bytes(archived(row)) + 1,
    snapshot: bytes(frame.lease) - bytes(lease) + Buffer.byteLength(item[2]!),
    directory: directory(item),
    rows: 1,
    raw: bytes(row),
    leases: 0,
  };
}
function releaseBudget(lease: LeaseRecord): Measure {
  const time = 8.64e15;
  const frame = leaseFrame(
    "release",
    lease.subject,
    lease.holder,
    "wide",
    time,
    time,
    lease.generation,
    null,
    lease,
  );
  return releaseCost(lease, frame, Number.MAX_SAFE_INTEGER);
}
function unreleased(items: Iterable<Item>): LeaseRecord[] {
  return [...items]
    .filter(([collection]) => collection === "lease")
    .map(([, , body]) => JSON.parse(body!) as LeaseRecord)
    .filter(({ releasedAt }) => releasedAt === undefined);
}
function guarded(items: Iterable<Item>, time: number): LeaseRecord[] {
  return unreleased(items).filter(
    ({ expiresAt }) => Date.parse(expiresAt) > time,
  );
}
const reserve = (items: Iterable<Item>, time: number) =>
  guarded(items, time).reduce(
    (total, lease) => add(total, releaseBudget(lease)),
    ordinary,
  );
function projection(f: Fixture, image: Image) {
  const items = new Map(
    inventory(image, pageBuffers(pagesOf(f))).map((item) => [
      itemKey(item[0], item[1]),
      [...item] as Item,
    ]),
  );
  const members = [
    ...membersOf(f),
    ...rowsOf(f, image.root.coveredHead, image.head).map(({ body }) =>
      archived(JSON.parse(body) as Body),
    ),
  ];
  return {
    items,
    members,
    transcriptUsage: image.usage.transcript,
    raw: image.tailBytes,
    rows: image.head - image.root.coveredHead,
    head: image.head,
    buckets: store.bucketCountOf(image.root),
    limits: fixtureCaps(f, store.bucketCountOf(image.root)),
  };
}
type Projection = ReturnType<typeof projection>;
function advance(state: Projection, frame: store.Frame): Projection {
  const row = encoded(frame, state.head + 1);
  const items = new Map(state.items);
  applyFrame(items, frame);
  const archivedRow = archived(row);
  return {
    ...state,
    items,
    members: [...state.members, archivedRow],
    transcriptUsage:
      state.transcriptUsage +
      bytes(archivedRow) +
      Number(state.transcriptUsage !== bytes([])),
    head: row.sequence,
    rows: state.rows + 1,
    raw: state.raw + bytes(row),
  };
}
function measure({
  items,
  members,
  transcriptUsage,
  raw,
  rows,
  buckets,
}: Projection): Measure {
  return {
    ...recount([...items.values()], members, buckets),
    transcript: transcriptUsage,
    raw,
    rows,
    leases: guarded([...items.values()], Date.now()).length,
  };
}
const ordinaryBucketBytes = store.PAGE_BYTES - store.RELEASE_BUCKET_HEADROOM;
function measureBuckets(items: readonly Item[], buckets: number) {
  const usage = Array.from({ length: buckets }, () => ({
    snapshot: 0,
    directory: bytes([]),
  }));
  for (const item of items) {
    const ordinal = bucketOrdinal(item[0], item[1], buckets);
    usage[ordinal]!.snapshot +=
      item[2] === null ? 0 : Buffer.byteLength(item[2]);
    usage[ordinal]!.directory += directory(item, buckets);
  }
  return usage;
}
function frameTouches(
  frame: store.Frame,
): readonly (readonly [collection: string, key: string])[] {
  const touches: [string, string][] = [];
  if (frame.lease) touches.push(["lease", frame.lease.subject]);
  if (frame.outcome) touches.push(["outcome", frame.outcome.id]);
  if (frame.witness) touches.push(["witness", frame.witness.id]);
  for (const { key } of (frame.changes ?? []) as { key: string }[])
    touches.push(["record", key]);
  return touches;
}
function writeRoom(
  state: Projection,
  frame: store.Frame,
  binding: "snapshot" | "directory",
  time = Date.now(),
) {
  const buckets = measureBuckets([...state.items.values()], state.buckets);
  return Math.min(
    room(state, time)[binding],
    ...frameTouches(frame).map(([collection, key]) => {
      const ordinal = bucketOrdinal(collection, key, state.buckets);
      return ordinaryBucketBytes - buckets[ordinal]![binding];
    }),
  );
}
function room(state: Projection, time = Date.now()): Measure {
  return add(
    state.limits,
    negate(add(measure(state), reserve(state.items.values(), time))),
  );
}
function assertWriteBoundary(
  state: Projection,
  frame: store.Frame,
  binding: "snapshot" | "directory",
  slack: number,
  time = Date.now(),
) {
  expect(writeRoom(state, frame, binding, time)).toBe(slack);
  const left = room(state, time);
  for (const dim of dimensions)
    if (dim !== binding) expect(left[dim], dim).toBeGreaterThanOrEqual(0);
}
function assertBoundary(
  state: Projection,
  binding: Dimension,
  slack: number,
  time = Date.now(),
) {
  const left = room(state, time);
  expect(left[binding], binding).toBe(slack);
  for (const dim of dimensions)
    if (dim !== binding) expect(left[dim], dim).toBeGreaterThanOrEqual(0);
}
function write(
  f: Fixture,
  image: Image,
  frames: readonly store.Frame[],
  synthetic = true,
) {
  const head = image.head + frames.length;
  const result = synthetic
    ? store.appendV3Frames(dbOf(f), f.seal(), frames, () => image)
    : store.append(dbOf(f), f.seal(), image, frames);
  store.publishV3(image);
  expect(result).toEqual({ head });
  expect(rowsOf(f, head - frames.length, head)).toHaveLength(frames.length);
  f.restart();
  return result;
}
async function provision(f: Fixture) {
  expect((await f.send(probe, {})).status).toBe(200);
  return cold(f);
}
function stateOf(f: Fixture, image: Image) {
  return {
    rows: rowsOf(f),
    pages: pagesOf(f),
    root: image.root,
    head: image.head,
    tailBytes: image.tailBytes,
    recordFloor: image.recordFloor,
    eventWatermark: image.eventWatermark,
    stale: image.stale,
    staged: [...image.staged],
    usage: { ...image.usage },
    entries: Object.fromEntries(
      Object.entries(image.entries).map(([key, value]) => [key, [...value]]),
    ),
  };
}
function caught(call: () => unknown): ForgeError | undefined {
  try {
    call();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error;
    throw error;
  }
  return undefined;
}
function refusalOf(
  f: Fixture,
  image: Image,
  frames: readonly store.Frame[],
): ForgeError {
  const before = projection(f, image);
  const buckets = Math.max(
    store.MINIMUM_SNAPSHOT_BUCKETS,
    image.bucketUsage.length,
  );
  const limits: Measure = {
    transcript: store.transcriptAdmissionBytes(image.transcriptPages),
    snapshot: store.bucketAdmissionBytes(image.bucketFillBytes, buckets),
    directory: store.directoryAdmissionBytes(buckets),
    rows: cap.rows,
    raw: cap.raw,
    leases: cap.leases,
  };
  let state = before;
  for (const frame of frames) {
    const after = advance(state, frame);
    const time = frame.time;
    const measureAt = (candidate: Projection): Measure => ({
      ...measure(candidate),
      leases: guarded(candidate.items.values(), time).length,
    });
    const beforeMeasure = measureAt(before);
    const afterMeasure = measureAt(after);
    const reserveBefore = reserve(before.items.values(), time);
    let reserveAfter = reserve(after.items.values(), time);
    if (frame.lease?.releasedAt !== undefined) {
      const original = unreleased(before.items.values()).find(
        (lease) => lease.subject === frame.lease!.subject,
      );
      if (
        original &&
        canonicalJson(original.holder) !== canonicalJson(frame.lease.holder)
      )
        reserveAfter = add(reserveAfter, releaseBudget(original));
    }
    for (const dimension of dimensions) {
      const total = afterMeasure[dimension] + reserveAfter[dimension];
      const limit = limits[dimension];
      const hardLimit =
        dimension === "raw"
          ? hard.raw
          : dimension === "leases"
            ? Infinity
            : limit;
      if (
        total <= limit ||
        (afterMeasure[dimension] <= hardLimit &&
          total <= beforeMeasure[dimension] + reserveBefore[dimension])
      )
        continue;
      return historyFullOf(
        dimension,
        total,
        limit,
        buckets,
        image.bucketFillBytes,
      );
    }
    const beforeBuckets = measureBuckets(
      [...state.items.values()],
      state.buckets,
    );
    const afterBuckets = measureBuckets(
      [...after.items.values()],
      after.buckets,
    );
    const touched = new Set(
      frameTouches(frame).map(([collection, key]) =>
        bucketOrdinal(collection, key, state.buckets),
      ),
    );
    const ordinaryLimit = store.PAGE_BYTES - store.RELEASE_BUCKET_HEADROOM;
    const releasable = frame.lease?.releasedAt !== undefined;
    for (const [ordinal, bucket] of afterBuckets.entries()) {
      for (const key of ["snapshot", "directory"] as const) {
        const used = bucket[key];
        if (used > store.PAGE_BYTES)
          return bucketFullOf(
            used,
            store.PAGE_BYTES,
            afterBuckets.length,
            image.bucketFillBytes,
          );
        if (releasable || used <= ordinaryLimit || !touched.has(ordinal))
          continue;
        if (used > beforeBuckets[ordinal]![key])
          return bucketFullOf(
            used,
            ordinaryLimit,
            afterBuckets.length,
            image.bucketFillBytes,
          );
      }
    }
    state = after;
  }
  throw new Error("expected a capacity refusal");
}
function refuse(
  f: Fixture,
  image: Image,
  call: (current: Image) => unknown,
  error: ForgeError,
) {
  const before = stateOf(f, image);
  const effects = f.observeEffects();
  expect(caught(() => call(image))).toEqual(error);
  expect(effects()).toEqual(noWrites);
  expect(stateOf(f, image)).toEqual(before);
  assertUsage(f, image);
  expect(caught(() => call(image))).toEqual(error);
  expect(effects()).toEqual(noWrites);
  const recoveredImage = cold(f);
  expect(caught(() => call(recoveredImage))).toEqual(error);
  expect(effects()).toEqual(noWrites);
  expect(stateOf(f, recoveredImage)).toEqual(before);
  assertUsage(f, recoveredImage);
}
function refuseFrames(
  f: Fixture,
  image: Image,
  frames: readonly store.Frame[],
  synthetic = true,
  error?: ForgeError,
) {
  refuse(
    f,
    image,
    (candidate) =>
      synthetic
        ? store.appendV3Frames(dbOf(f), f.seal(), frames, () => candidate)
        : store.append(dbOf(f), f.seal(), candidate, frames),
    error ?? refusalOf(f, image, frames),
  );
}
function inflationFrames(image: Image, fill: number) {
  expect(fill).toBeGreaterThan(0);
  const firstSeparator = Number(image.usage.transcript !== bytes([]));
  const emptyFrame = (sequence: number) =>
    bytes(encoded({ ...note(), events: [{ pad: "" }] }, sequence));
  let count = 1;
  for (;;) {
    const sizes = fill - firstSeparator - (count - 1);
    if (
      Math.ceil(sizes / count) <= store.PAGE_BYTES - 2 &&
      sizes >= count * emptyFrame(image.head + count)
    )
      break;
    count++;
  }
  const total = fill - firstSeparator - (count - 1);
  return Array.from({ length: count }, (_, index) => {
    const size = Math.floor(total / count) + Number(index < total % count);
    expect(size).toBeGreaterThanOrEqual(emptyFrame(image.head + index + 1));
    return paddedNote(size, image.head + index + 1);
  });
}
function inflateTranscript(f: Fixture, image: Image, fill: number) {
  expect(fill).toBeGreaterThanOrEqual(0);
  if (fill === 0) return;
  write(f, image, inflationFrames(image, fill));
  Object.assign(image, cold(f));
}
function fillTranscript(
  f: Fixture,
  image: Image,
  left: number,
  time = Date.now(),
) {
  const state = projection(f, image);
  const fill = room(state, time).transcript - left;
  inflateTranscript(f, image, fill);
  assertBoundary(
    { ...state, transcriptUsage: state.transcriptUsage + fill },
    "transcript",
    left,
    time,
  );
}
const checkpoint = (f: Fixture) => f.send(probe + "/checkpoint", {});
async function drain(f: Fixture) {
  for (;;) {
    const result = await checkpoint(f);
    expect(result.status).toBe(200);
    if (!(result.body as { value: { more: boolean } }).value.more) break;
  }
  expect(rowsOf(f)).toEqual([]);
  const image = cold(f);
  assertUsage(f, image);
  return image;
}
function cycles(f: Fixture, image: Image, count = 12) {
  const frames = Array.from({ length: count }, (_, i) => {
    const subject = "work-" + (i + 1);
    const claim = leaseFrame(
      "claim",
      subject,
      largeHolder,
      "claim-" + subject,
      now,
      expiry,
      1,
      hour,
    );
    return [
      claim,
      leaseFrame(
        "release",
        subject,
        largeHolder,
        "release-" + subject,
        now,
        expiry,
        1,
        null,
        claim.lease,
      ),
    ];
  }).flat();
  write(f, image, frames, false);
  return frames;
}
function directoryDelta(frame: store.Frame, buckets: number) {
  const delta = Array.from({ length: buckets }, () => 0);
  for (const change of (frame.changes ?? []) as {
    key: string;
    value: { revision: number; value?: unknown; deleted?: true };
  }[]) {
    const body =
      "value" in change.value ? canonicalJson(change.value.value) : null;
    const ordinal = bucketOrdinal("record", change.key, buckets);
    delta[ordinal]! += directory(
      ["record", change.key, body, change.value.revision],
      buckets,
    );
  }
  return delta;
}
function directoryFill(
  target: number,
  keyOf = (index: number) => "r" + (1000 + index),
  base = 2,
  buckets = store.DIRECTORY_PAGES,
) {
  const events: { key: string; revision: number; value: number }[] = [];
  let left = target - base;
  for (let index = 0; left >= 186; index++) {
    const key = keyOf(index);
    const contribution = directory(["record", key, "0", 1], buckets);
    left -= contribution;
    events.push({ key, revision: 1, value: 0 });
  }
  for (const event of events) {
    if (!left) break;
    const width = Math.min(15, left);
    event.revision = 10 ** width;
    left -= width;
  }
  expect(left).toBe(0);
  const frames = [];
  for (let index = 0; index < events.length; index += 500)
    frames.push(put(...events.slice(index, index + 500)));
  return frames;
}
const viewImage = (f: Fixture) => store.viewV3(cold(f));
export {
  timeout,
  now,
  hour,
  expiry,
  owner,
  holder,
  largeHolder,
  historyFullOf,
  TEST_TRANSCRIPT_PAGES,
  TEST_BUCKET_FILL_BYTES,
  capacityFixture,
  cap,
  hard,
  empty,
  activation,
  remaining,
  type Measure,
  type Usage,
  type Fixture,
  type Image,
  type Body,
  type Item,
  dimensions,
  add,
  negate,
  ordinary,
  dbOf,
  cold,
  membersOf,
  encoded,
  note,
  paddedNote,
  put,
  record,
  archived,
  directory,
  bucketOrdinal,
  recount,
  assertUsage,
  itemKey,
  applyFrame,
  leaseId,
  type LeaseRoute,
  leaseFrame,
  releaseCost,
  releaseBudget,
  unreleased,
  guarded,
  reserve,
  projection,
  type Projection,
  advance,
  measure,
  ordinaryBucketBytes,
  measureBuckets,
  writeRoom,
  room,
  assertWriteBoundary,
  assertBoundary,
  write,
  provision,
  stateOf,
  caught,
  refusalOf,
  refuseFrames,
  inflationFrames,
  fillTranscript,
  checkpoint,
  drain,
  cycles,
  directoryFill,
  viewImage,
};
async function fillDirectory(f: Fixture) {
  const boundaryKey = "r1000000";
  const baseCandidate = record(0, boundaryKey, 10);
  const margin = directory(
    ["record", boundaryKey, "0", 10],
    store.MINIMUM_SNAPSHOT_BUCKETS,
  );
  const frames = directoryFill(
    cap.directory - ordinary.directory - margin - 65536,
    undefined,
    undefined,
    store.MINIMUM_SNAPSHOT_BUCKETS,
  );
  let base = await provision(f);
  for (let index = 0; index < frames.length;) {
    const buckets = store.bucketCountOf(base.root);
    const usage = base.bucketUsage.map(({ directory }) => directory);
    let size = 0;
    while (index + size < frames.length) {
      const delta = directoryDelta(frames[index + size]!, buckets);
      if (
        usage.some(
          (used, ordinal) => used + delta[ordinal]! > ordinaryBucketBytes,
        )
      )
        break;
      for (const [ordinal, added] of delta.entries()) usage[ordinal]! += added;
      size++;
    }
    if (size === 0) {
      expect(buckets).toBeLessThan(store.MINIMUM_SNAPSHOT_BUCKETS);
      base = await drain(f);
      continue;
    }
    write(f, base, frames.slice(index, index + size));
    base = await drain(f);
    index += size;
  }
  expect(store.bucketCountOf(base.root)).toBe(store.MINIMUM_SNAPSHOT_BUCKETS);
  let cursor = 200000;
  const keyInBucket = () => {
    for (;;) {
      const key = "r" + cursor++;
      if (
        bucketOrdinal("record", key, store.MINIMUM_SNAPSHOT_BUCKETS) ===
        bucketOrdinal("record", boundaryKey, store.MINIMUM_SNAPSHOT_BUCKETS)
      )
        return key;
    }
  };
  const probeState = advance(projection(f, base), baseCandidate);
  const slack = writeRoom(probeState, baseCandidate, "directory");
  expect(slack).toBeGreaterThan(0);
  write(
    f,
    base,
    directoryFill(slack, keyInBucket, 0, store.MINIMUM_SNAPSHOT_BUCKETS),
  );
}
type DirectoryBoundarySeed = {
  readonly snapshot: FixtureSnapshot;
  readonly key: string;
  readonly id: string;
};
export type DirectoryBoundarySeedLoader = () => Promise<DirectoryBoundarySeed>;
export function createDirectoryBoundarySeed(): DirectoryBoundarySeedLoader {
  let pending: Promise<DirectoryBoundarySeed> | undefined;
  return () =>
    (pending ??= (async () => {
      const key = newKey();
      const id = crypto.randomUUID().replaceAll("-", "").repeat(2);
      const f = capacityFixture(
        { FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "64" },
        { key, id },
      );
      using _db = f.db;
      await fillDirectory(f);
      return {
        snapshot: {
          sql: f.db.serialize().slice(),
          kv: structuredClone([...f.values]),
        },
        key,
        id,
      };
    })());
}
export async function assertCapacityBoundary(
  dimension: "transcript" | "snapshot" | "directory",
  fromCold: boolean,
  boundary: number,
  directorySeed?: DirectoryBoundarySeedLoader,
) {
  const seed =
    dimension === "directory" && directorySeed
      ? await directorySeed()
      : undefined;
  const f = capacityFixture(
    dimension === "directory"
      ? { FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "64" }
      : undefined,
    seed ? { key: seed.key, id: seed.id } : undefined,
    seed?.snapshot,
  );
  using _db = f.db;
  let base: Image;
  const boundaryKey = "r1000000";
  if (dimension === "directory") {
    if (!seed) await fillDirectory(f);
    base = cold(f);
  } else {
    base = await provision(f);
    if (dimension === "transcript") fillTranscript(f, base, 500);
    if (dimension === "snapshot") cycles(f, base);
  }
  const image = fromCold ? cold(f) : base;
  const state = projection(f, image);
  let candidate: store.Frame;
  if (dimension === "transcript") {
    const available = room(state)[dimension];
    candidate = paddedNote(available + boundary - 1, image.head + 1);
  } else if (dimension === "snapshot") {
    const probe = record("", boundaryKey, 1);
    const padding =
      writeRoom(advance(state, probe), probe, "snapshot") + boundary;
    expect(padding).toBeGreaterThanOrEqual(0);
    candidate = record("x".repeat(padding), boundaryKey, 1);
  } else {
    candidate = record(0, boundaryKey, 10 ** (boundary + 1));
  }
  const end = advance(state, candidate);
  if (dimension === "transcript") assertBoundary(end, dimension, 0 - boundary);
  else assertWriteBoundary(end, candidate, dimension, 0 - boundary);
  if (boundary > 0) refuseFrames(f, image, [candidate]);
  else {
    write(f, image, [candidate]);
    assertUsage(f, image);
    expect(viewImage(f)).toEqual(store.viewV3(image));
  }
}
