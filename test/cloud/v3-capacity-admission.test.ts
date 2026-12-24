import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CREATE_SCHEMA } from "../../cloud/src/issue-create.ts";
import { scopeRequestId } from "../../cloud/src/issue-request-id.ts";
import { Project } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  archivedCheck,
  checkpointV3,
  digestProjection,
  inventory,
  pack,
  roster,
} from "../../cloud/src/v3-checkpoint.ts";
import { commandV3 } from "../../cloud/src/v3-commands.ts";
import { restoreV3Page } from "../../cloud/src/v3-restore.ts";
import { authenticateManifest } from "../../cloud/src/v3-seal.ts";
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
  ResultEnvelope,
} from "../../src/generated/types.ts";
import { exitCode } from "../../src/surface/result.ts";
import {
  copyTables,
  expectTypedReply,
  guardFixture,
  noWrites,
  portableOf,
  portableUpload,
  probe,
  recovered,
  trustedManifest,
  typedReplyCases,
  type Portable,
} from "./v3-project.fixture.ts";
import {
  buffers as pageBuffers,
  capacityMatrixReport,
  capacityMatrices,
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
const typedEnv = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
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
  const named =
    dimension === "snapshot"
      ? `snapshot ${groupedBytes(usedBytes)} of ${groupedBytes(limitBytes)} bytes (${buckets} buckets x ${groupedBytes(fillBytes)} bytes)`
      : dimension === "rows" || dimension === "leases"
        ? `${dimension} ${usedBytes} of ${limitBytes}`
        : `${dimension} ${groupedBytes(usedBytes)} of ${groupedBytes(limitBytes)} bytes`;
  return {
    code: "STORAGE_LIMIT_EXCEEDED",
    message: `This project's history is full: ${named}. Ordinary writes are refused to keep room to release leases, stop lanes and restore.`,
    retry: "never",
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
) => guardFixture({ ...capacityEnv, ...(env as object | undefined) }, setup);
const cap = {
  transcript: store.transcriptAdmissionBytes(TEST_TRANSCRIPT_PAGES),
  snapshot: store.bucketAdmissionBytes(
    TEST_BUCKET_FILL_BYTES,
    store.MINIMUM_SNAPSHOT_BUCKETS,
  ),
  directory: store.directoryAdmissionBytes(store.MINIMUM_SNAPSHOT_BUCKETS),
  rows: 1024,
  raw: 1_048_576,
  leases: 16,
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
const exported = (name: string): unknown => Reflect.get(store, name) as unknown;
const membersOf = (f: Fixture) =>
  [...pagesOf(f)]
    .filter(([id]) => id.startsWith("transcript:"))
    .sort(([a], [b]) => Number(a.split(":")[1]) - Number(b.split(":")[1]))
    .flatMap(([, body]) => JSON.parse(body) as unknown[]);

beforeEach(() => setSystemTime(now));
afterEach(() => setSystemTime());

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
const remove = (key: string, revision: number): store.Frame => ({
  ...note(),
  operation: "fixture.delete",
  events: [{ key, revision }],
  changes: [{ key, value: { revision, deleted: true } }],
});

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

function legacyWrite(f: Fixture, head: number, frames: readonly store.Frame[]) {
  const insert = f.db.prepare("INSERT INTO cloud_v3_commits VALUES (?, ?, ?)");
  for (const [index, frame] of frames.entries()) {
    const sequence = head + index + 1;
    const body = canonicalJson(encoded(frame, sequence));
    insert.run(sequence, body, f.sign(sequence, body));
  }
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

const headers = (device = owner, expires = expiry) => ({
  "X-Forge-Owner": device,
  "X-Forge-Owner-Expires": String(expires),
});
const wireError = (status: number, error: ForgeError) => ({
  status,
  body: { ok: false, error },
});
function exited(body: unknown) {
  const reply = body as ResultEnvelope;
  return exitCode(
    reply.ok ? reply : { ...reply, status: "FAIL", warnings: [] },
  );
}
type Reply = Awaited<ReturnType<Fixture["send"]>>;

async function refuseRoute(
  f: Fixture,
  invoke: () => Promise<Reply>,
  error: ReturnType<typeof wireError>,
  exit = 1,
) {
  expect((await f.send(probe)).status).toBe(200);
  const image = cold(f);
  const before = stateOf(f, image);
  const effects = f.observeEffects();
  const actual = await invoke();
  expect(actual).toEqual(error);
  expect(exited(actual.body)).toBe(exit);
  expect(effects()).toEqual(noWrites);
  const after = cold(f);
  expect(stateOf(f, after)).toEqual(before);
  assertUsage(f, after);
  expect(await invoke()).toEqual(error);
  expect(effects()).toEqual(noWrites);
  f.restart();
  expect(await invoke()).toEqual(error);
  expect(effects()).toEqual(noWrites);
  assertUsage(f, cold(f));
}

function useLease(
  f: Fixture,
  image: Image,
  route: LeaseRoute,
  subject: string,
  id: string,
  leaseHolder = holder,
  ttlMs = hour,
  time = Date.now(),
  expires = expiry,
  generation = 1,
) {
  const input = {
    subject,
    holder: leaseHolder,
    requestId: id,
    ttlMs,
    generation,
  };
  const command = Project.admitLeaseRequest(
    route,
    JSON.stringify(input),
    leaseHolder.session.device,
    null,
    undefined,
    expires,
    time,
  );
  const lease = store.leaseV3(dbOf(f), f.seal(), image, command, expires, time);
  f.restart();
  return lease;
}

function sendLease(
  f: Fixture,
  route: LeaseRoute,
  subject: string,
  requestId: string,
  leaseHolder = holder,
  ttlMs = hour,
  expires = expiry,
  generation = 1,
) {
  return f.send(
    probe + "/" + route,
    { subject, requestId, holder: leaseHolder, ttlMs, generation },
    headers(leaseHolder.session.device, expires),
  );
}

const calls = typedReplyCases(now, owner);
const invalidCall = {
  ...calls.create.call,
  requestId: "invalid",
  input: { title: "" },
};
const invalidError: ForgeError = {
  code: "INPUT_INVALID",
  message: CREATE_SCHEMA,
  retry: "never",
};
const typed = (f: Fixture, call: object) =>
  f.send(probe + "/command", call, headers());

function applyTyped(f: Fixture, image: Image, call: object) {
  return commandV3(dbOf(f), f.seal(), image, JSON.stringify(call), {
    project: "a",
    prefix: "forge",
    principal: ["owner", owner, owner],
    device: owner,
    expiresAt: expiry,
    now,
  });
}

type Work = Record<string, number>;

const operations: {
  row: string;
  inputBytes: number;
  elapsedMs: number;
  heapBefore: number;
  heapAfter: number;
  heapSampleMax: number;
  heapDelta: number;
  sampledHeapToInputRatio: number | null;
  counts: Work;
}[] = [];
const mixes: Record<string, unknown>[] = [];

const retainedBytes = (f: Fixture) =>
  [...pagesOf(f).values(), ...rowsOf(f).map(({ body }) => body)].reduce(
    (total, body) => total + Buffer.byteLength(body),
    0,
  );

afterAll(() => {
  const { RUNNER_TEMP, FORGE_CAPACITY_REPORT, FORGE_CAPACITY_SHARD } =
    process.env;
  if (!RUNNER_TEMP || !FORGE_CAPACITY_REPORT) return;
  if (/[^a-zA-Z0-9_-]/.test(FORGE_CAPACITY_REPORT)) {
    throw new Error("Invalid capacity report name");
  }
  const largest = operations.reduce<(typeof operations)[number] | null>(
    (prior, sample) =>
      !prior || sample.heapSampleMax > prior.heapSampleMax ? sample : prior,
    null,
  );
  writeFileSync(
    join(RUNNER_TEMP, `v3-capacity-${FORGE_CAPACITY_REPORT}.json`),
    JSON.stringify({
      schemaVersion: 1,
      status: "pending",
      baseSha: process.env.FORGE_CAPACITY_BASE,
      headSha: process.env.FORGE_CAPACITY_HEAD,
      testedSha: process.env.FORGE_CAPACITY_TESTED_SHA,
      run: process.env.GITHUB_RUN_ID,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      job: process.env.GITHUB_JOB,
      shard: FORGE_CAPACITY_SHARD,
      platform: process.platform,
      runtime: Bun.version,
      units: { elapsed: "ms", size: "bytes", work: "count" },
      instrumentation: true,
      fixture: { time: now, caps: cap, dependencyVisits: 0 },
      ...capacityMatrixReport(),
      mixes,
      operations,
      largest,
      limitations: [
        "Heap samples are Bun operation boundaries; internal peaks and isolate resource use are unknown.",
        "Capacity covers the longest admitted prefix of each fixture history.",
        "Replay counters cover value loads and traversals, with hashing and other SQL work outside the bound.",
      ],
    }),
  );
});

function workFixture(row: string, f: Fixture) {
  const observer = exported("observeV3Work");
  expect(typeof observer, `${row} passive v3 work observer`).toBe("function");
  const db = dbOf(f);
  const seal = f.seal();
  const admit = Project.admitLeaseRequest;
  const observation = (observer as typeof store.observeV3Work)(db);
  let substr = 0;
  const executeSql = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    if (
      /^SELECT CASE WHEN typeof\(body\)='blob' THEN NULL ELSE substr\(CAST\(body AS BLOB\)/i.test(
        statement,
      )
    )
      substr++;
    return executeSql(statement, ...bindings);
  };
  return {
    db,
    snapshot: observation.snapshot,
    provision: () =>
      store.provisionV3(
        db,
        seal,
        false,
        archivedCheck(db, {
          admit,
          failure: store.unavailable,
          transcriptPages: store.transcriptPagesFrom(f.env),
          bucketFillBytes: store.bucketFillBytesFrom(f.env),
        }),
      ),
    recover: () =>
      recovered(
        db,
        seal,
        store.transcriptPagesFrom(f.env),
        store.bucketFillBytesFrom(f.env),
      ),
    checkpoint: (warm?: Image) =>
      checkpointV3(
        db,
        seal,
        f.storage,
        warm,
        () => {},
        admit,
        store.transcriptPagesFrom(f.env),
        store.bucketFillBytesFrom(f.env),
      ),
    async measure<T>(run: () => T | Promise<T>, label = row, input?: number) {
      const inputBytes = input ?? retainedBytes(f);
      observation.reset();
      substr = 0;
      const heapBefore = process.memoryUsage().heapUsed;
      const start = performance.now();
      let result: T;
      try {
        result = await run();
      } finally {
        const elapsedMs = performance.now() - start;
        const heapAfter = process.memoryUsage().heapUsed;
        const heapSampleMax = Math.max(heapBefore, heapAfter);
        operations.push({
          row: label,
          inputBytes,
          elapsedMs,
          heapBefore,
          heapAfter,
          heapSampleMax,
          heapDelta: heapAfter - heapBefore,
          sampledHeapToInputRatio: inputBytes
            ? heapSampleMax / inputBytes
            : null,
          counts: observation.snapshot(),
        });
      }
      const counts = observation.snapshot();
      expect(counts["reads.sql"] ?? 0).toBe(substr);
      return { result, counts };
    },
  };
}

type WorkFixture = ReturnType<typeof workFixture>;

function workTest(
  row: string,
  run: (f: Fixture, work: WorkFixture, image: Image) => Promise<void>,
) {
  test(
    row,
    async () => {
      const f = capacityFixture(typedEnv, { id: "a".repeat(64) });
      using _db = f.db;
      const work = workFixture(row, f);
      await run(f, work, work.provision());
    },
    timeout,
  );
}

function assertPass(counts: Work, phase: string, ...evaluations: number[]) {
  expect(counts[`passes.${phase}`] ?? 0, phase).toBe(evaluations.length);
  for (const [index, count] of evaluations.entries())
    expect(counts[`frames.${phase}.${index + 1}`] ?? 0, phase).toBe(count);
}

function assertLoadBound(
  counts: Work,
  recordsAtStart = counts["records.start"] ?? 0,
) {
  const count = (key: string) => counts[key] ?? 0;
  expect(count("reads")).toBeLessThanOrEqual(
    recordsAtStart +
      4 * (count("frames.ordinary") + count("decisions.typed")) +
      count("records.changed") +
      count("leases.activation") +
      count("leases.admission") +
      count("leases.revoke"),
  );
}

function seedWorkHistory(f: Fixture, image: Image) {
  for (const { call } of [calls.create, calls.claim])
    expect(applyTyped(f, image, call).status).toBe(200);
}

workTest(
  "P1 measures typed decision, append verification and warm publish",
  async (f, work, image) => {
    const { result, counts } = await work.measure(() =>
      applyTyped(f, image, calls.create.call),
    );
    expect(result.status).toBe(200);
    assertPass(counts, "append", 1);
    assertPass(counts, "publish", 1);
    expect(counts["decisions.typed"]).toBe(1);
    expect(counts).toMatchObject({
      "frames.ordinary": 2,
      "records.changed": 1,
      "reads.missing.outcome": 1,
    });
    assertLoadBound(counts);
  },
);

workTest(
  "P1 CONTROL publishes a multi-frame warm append",
  async (f, work, image) => {
    const frames = [record("first"), record("second", "r2")];
    const { counts } = await work.measure(() => write(f, image, frames));
    assertPass(counts, "append", frames.length);
    assertPass(counts, "publish", frames.length);
    expect(counts).toMatchObject({
      "frames.ordinary": 2 * frames.length,
      "records.changed": frames.length,
    });
    expect(counts.reads ?? 0).toBe(0);
    assertUsage(f, image);
  },
);

workTest(
  "P2 and L1 measure rooted recovery with empty and nonempty tails",
  async (f, work, image) => {
    seedWorkHistory(f, image);
    await work.checkpoint(image);
    for (const tail of [0, 1]) {
      if (tail)
        expect(applyTyped(f, work.recover(), calls.update.call).status).toBe(
          200,
        );
      const expected = store.viewV3(cold(f));
      const effects = f.observeEffects();
      const { result, counts } = await work.measure(work.recover);
      assertPass(counts, "archived", 2);
      assertPass(counts, "tail", tail);
      expect(counts["frames.ordinary"]).toBe(2 + tail);
      expect(counts["records.changed"]).toBe(1 + tail);
      expect(counts["reads.archived.memory"]).toBeGreaterThan(0);
      expect(counts["reads.archived.sql"] ?? 0).toBe(0);
      expect((counts["reads.sql"] ?? 0) > 0).toBe(tail > 0);
      assertLoadBound(counts);
      expect(store.viewV3(result)).toEqual(expected);
      expect(effects()).toEqual(noWrites);
    }
  },
);

workTest(
  "P3 measures genesis, a matching warm checkpoint and a partial cut",
  async (f, work, first) => {
    seedWorkHistory(f, first);
    const turns = [
      [0, 2, 0, [4, 15], [2, 10]],
      [2, 1, 0, [4, 23], [3, 17]],
      [3, 12, 1, [3, 18], [3, 18]],
    ] as const;
    for (const [
      archived,
      cut,
      left,
      [inventory, items],
      [reconcile, checked],
    ] of turns) {
      const warm = archived ? work.recover() : first;
      if (archived === 2)
        expect(applyTyped(f, warm, calls.update.call).status).toBe(200);
      if (left)
        write(
          f,
          warm,
          Array.from({ length: cut + left }, () => note()),
        );
      const { result, counts } = await work.measure(() =>
        work.checkpoint(warm),
      );
      expect(result).toMatchObject({
        coveredHead: archived + cut,
        more: left > 0,
      });
      assertPass(counts, "archived", archived, archived + cut);
      assertPass(counts, "tail", cut, 0);
      expect(counts).toMatchObject({
        "passes.inventory": inventory,
        "visits.inventory": items,
        "passes.reconcile": reconcile,
        "visits.reconcile": checked,
      });
      if (archived === 2) expect(counts["reads.buffer"]).toBeGreaterThan(0);
      assertLoadBound(counts);
    }
  },
);

async function stageFinalPage(
  target: Fixture,
  work: WorkFixture,
  backup: Portable,
) {
  const upload = portableUpload(
    {
      ...target,
      send: (_route, payload, headers) => {
        const value = restoreV3Page(
          work.db,
          target.seal(),
          JSON.stringify(payload),
          headers?.["X-Forge-Manifest-Digest"] ?? null,
          false,
          Project.admitLeaseRequest,
          store.transcriptPagesFrom(target.env),
          store.bucketFillBytesFrom(target.env),
        );
        return Promise.resolve({ status: 200, body: { ok: true, value } });
      },
    },
    backup,
    "forge-cloud-portable/5",
  );
  const finalPage = backup.pages.length - 1;
  for (let page = 0; page < finalPage; page++)
    expect((await upload(page)).status).toBe(200);
  return Object.assign(() => upload(finalPage), {
    finalPage,
    inputBytes: backup.pages.reduce(
      (total, page) => total + Buffer.byteLength(page.body),
      0,
    ),
  });
}

test.each(["P4", "P5"])(
  "%s measures an accepted final restore page and exact retry",
  async (row) => {
    const target = capacityFixture(typedEnv, { id: "b".repeat(64) });
    using _target = target.db;
    const work = workFixture(row, target);
    const source = capacityFixture(typedEnv, { id: "a".repeat(64) });
    using _source = source.db;
    seedWorkHistory(source, await provision(source));
    await drain(source);
    const backup = portableOf(source);
    const finish = await stageFinalPage(target, work, backup);
    const prior = row === "P5" ? await finish() : undefined;
    const effects = target.observeEffects();
    const { result, counts } = await work.measure(
      finish,
      row,
      finish.inputBytes,
    );
    expect(result).toEqual({
      status: 200,
      body: { ok: true, value: { page: finish.finalPage, verified: true } },
    });
    for (const pass of ["portable", "archived"]) {
      assertPass(counts, pass, 2);
      expect(counts[`reads.${pass}.memory`]).toBeGreaterThan(0);
      expect(counts[`reads.${pass}.sql`] ?? 0).toBe(0);
    }
    assertPass(counts, "tail");
    expect(counts).toMatchObject({
      "frames.activation": 1,
      "leases.activation": 1,
    });
    assertLoadBound(counts);
    if (prior) {
      const off = await portableUpload(
        target,
        backup,
        "forge-cloud-portable/5",
      )(finish.finalPage);
      expect(JSON.stringify(result)).toBe(JSON.stringify(prior));
      expect(JSON.stringify(result)).toBe(JSON.stringify(off));
      expect(effects()).toEqual(noWrites);
      const route = matrixFixture("c");
      using _route = route.db;
      const upload = portableUpload(
        {
          ...route,
          send: async (...args) => {
            const reply = await route.fetch(route.request(...args));
            return {
              status: reply.status,
              body: new Uint8Array(await reply.arrayBuffer()),
            };
          },
        },
        backup,
      );
      for (const page of [0, 1]) expect((await upload(page)).status).toBe(200);
      const accepted = await upload(2);
      expect(accepted.status).toBe(200);
      const retryEffects = route.observeEffects();
      expect(await upload(2)).toEqual(accepted);
      expect(retryEffects()).toEqual(noWrites);
    }
  },
  timeout,
);

workTest(
  "L2 measures sixteen lease visits in admission, activation and revoke",
  async (f, work, image) => {
    for (let i = 1; i <= 16; i++)
      useLease(f, image, "claim", `work-${i}`, `claim-${i}`);
    const admission = await work.measure(() =>
      write(f, image, [record("admission probe")]),
    );
    expect(admission.counts["leases.admission"]).toBe(16);
    assertLoadBound(admission.counts);
    const root = await drain(f);
    const target = capacityFixture(typedEnv, { id: "b".repeat(64) });
    using _target = target.db;
    const targetWork = workFixture("L2 restore", target);
    const finish = await stageFinalPage(target, targetWork, portableOf(f));
    const activation = await targetWork.measure(
      finish,
      "L2 activation",
      finish.inputBytes,
    );
    expect(activation.counts["leases.activation"]).toBe(16);
    assertLoadBound(activation.counts);
    const warm = work.recover();
    expect(warm.head).toBe(root.head);
    const revoked = await work.measure(() =>
      store.revokeV3Leases(
        work.db,
        f.seal(),
        warm,
        {
          id: "fixture",
          hash: "",
          device: owner,
          session: holder.session.id,
          agent: null,
          harness: null,
          expiresAt: expiry,
          revokedAt: null,
          approver: null,
        },
        now,
      ),
    );
    expect(revoked.result).toHaveLength(16);
    expect(revoked.counts["leases.revoke"]).toBe(16);
    assertLoadBound(revoked.counts);
    expect({
      "L admission lease loads": admission.counts["reads.admission.lease"],
      "A activation lease loads": activation.counts["reads.activation.lease"],
    }).toEqual({
      "L admission lease loads": 16,
      "A activation lease loads": 16,
    });
    expect({
      "L warm admission reader loads":
        admission.counts["reads.admission.memory.lease"],
      "A activation reader loads":
        activation.counts["reads.activation.sql.lease"],
      "L revoke admission reader loads":
        revoked.counts["reads.admission.memory.lease"],
    }).toEqual({
      "L warm admission reader loads": 16,
      "A activation reader loads": 16,
      "L revoke admission reader loads": 16,
    });
  },
);

function workRecord(number: number, revision: number, prefix: string) {
  return {
    key: `r${number}`,
    revision,
    value: {
      id: `work-${number}`,
      title: `Issue ${number}`,
      status: "open",
      prefix,
      createdAt: new Date(now).toISOString(),
      labels: [],
      dependsOn: [],
    },
  };
}

for (const row of ["L1", "L2", "L3", "L4"]) {
  workTest(
    `L1 value loads cover inherited alias history ${row}`,
    async (f, work, image) => {
      for (let start = 1; start <= 48; start += 12)
        write(f, image, [
          put(
            ...Array.from({ length: 12 }, (_, i) =>
              workRecord(
                start + i,
                1,
                row === "L3" && start + i === 9 ? "old" : "forge",
              ),
            ),
          ),
        ]);

      await drain(f);
      const warm = work.recover();
      const id = row === "L3" ? "old-9" : "zz-1";
      const flood = (start: number, quantity: number) => {
        for (let i = start; i < start + quantity; i++) {
          const requestId = `alias-${String(i).padStart(4, "0")}`;
          const call = {
            ...calls.update.call,
            requestId,
            input: { ...calls.update.call.input, id },
          };
          expect(caught(() => applyTyped(f, warm, call))?.code).toBe(
            row === "L3" ? "LEASE_NOT_HELD" : "INPUT_INVALID",
          );
        }
      };
      if (row === "L4") {
        flood(0, 1);
        for (let batch = 0; batch < 8; batch++) {
          write(f, warm, [
            put(
              ...Array.from({ length: 4 }, (_, i) =>
                workRecord(i + 1, batch + 2, batch % 2 ? "old" : "new"),
              ),
            ),
          ]);
          flood(batch * 10 + 1, 10);
        }
      } else if (row === "L1") flood(0, 48);
      else {
        const { counts } = await work.measure(() => flood(0, 48));
        expect(counts["decisions.typed"]).toBe(48);
        assertLoadBound(counts, 48);
        expect(counts["reads.sql"] ?? 0).toBeLessThanOrEqual(624);
      }
      const { result, counts } = await work.measure(work.recover);
      assertPass(counts, "archived", 4);
      assertPass(counts, "tail", row === "L4" ? 89 : 48);
      assertLoadBound(counts, 48);
      expect(counts["reads.sql"] ?? 0).toBeLessThanOrEqual(
        row === "L4" ? 436 : 240,
      );
      expect(store.viewV3(result)).toEqual(store.viewV3(warm));
    },
  );
}

workTest(
  "L1 distinguishes missing, tombstone and in-memory record reads",
  async (f, work, image) => {
    write(f, image, [record("deleted"), remove("r1", 2), record("live", "r2")]);
    const snapshot = work.snapshot();
    expect(snapshot).toBeDefined();
    snapshot.reads = 100;
    Object.freeze(snapshot);
    expect(work.snapshot().reads).not.toBe(100);
    const { result, counts } = await work.measure(() =>
      ["r0", "r1", "r2"].map((key) =>
        store.readV3Value(work.db, image, "record", key),
      ),
    );
    expect(result).toEqual([undefined, undefined, "live"]);
    expect(counts).toMatchObject({
      reads: 3,
      "reads.missing": 1,
      "reads.tombstone": 1,
      "reads.memory": 1,
      "reads.missing.record": 1,
      "reads.tombstone.record": 1,
      "reads.memory.record": 1,
    });
  },
);

test(
  "observer registration preserves accepted writes, bytes, digests and capacity refusal",
  async () => {
    const setup = {
      key: Buffer.alloc(32, 5).toString("base64url"),
      id: "4".repeat(64),
    };
    const plain = capacityFixture(typedEnv, setup);
    const measured = capacityFixture(typedEnv, setup);
    using _plain = plain.db;
    using _measured = measured.db;
    const work = workFixture("neutrality", measured);
    work.provision();
    const start = await provision(plain);
    write(
      plain,
      start,
      Array.from({ length: cap.rows - ordinary.rows - 1 }, () => note()),
    );
    copyTables(plain, measured);
    const comparable = work.recover();
    for (const frames of [[note()], [note()]]) {
      const effectsPlain = plain.observeEffects();
      const effectsMeasured = measured.observeEffects();
      const head = start.head;
      const off = caught(() => write(plain, start, frames));
      const on = caught(() => write(measured, comparable, frames));
      expect(on).toEqual(off);
      if (head + ordinary.rows === cap.rows)
        expect(off).toEqual(historyFullOf("rows", 1025, cap.rows));
      else expect(off).toBeUndefined();
      expect(effectsMeasured()).toEqual(effectsPlain());
      expect(stateOf(measured, comparable)).toEqual(stateOf(plain, start));
      if (off) expect(effectsMeasured()).toEqual(noWrites);
    }
    expect(store.viewV3(comparable)).toEqual(store.viewV3(start));
  },
  timeout,
);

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

function legacyInflateTranscript(f: Fixture, image: Image, fill: number) {
  expect(fill).toBeGreaterThanOrEqual(0);
  if (fill === 0) return;
  legacyWrite(f, image.head, inflationFrames(image, fill));
  f.restart();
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

async function rebalance(f: Fixture) {
  let count = 0;
  for (let index = 0; index < 8; index++) {
    const image = await drain(f);
    const next = store.bucketCountOf(image.root);
    if (next === count) return image;
    count = next;
  }
  throw new Error("bucket rebalancing did not converge");
}

async function restore(target: Fixture, backup: Portable) {
  const upload = portableUpload(target, backup, "forge-cloud-portable/5");
  const finalPage = backup.pages.length - 1;
  for (const page of backup.pages.keys())
    expect(await upload(page)).toEqual({
      status: 200,
      body: { ok: true, value: { page, verified: page === finalPage } },
    });
  target.restart();
  expect((await target.send(probe)).status).toBe(200);
  const image = cold(target);
  assertUsage(target, image);
  return image;
}

const capacityMixes = [
  "create-only",
  "lifecycle",
  "refusal-only",
  "unknown-prefix flood",
] as const;
type CapacityMix = (typeof capacityMixes)[number];

function mixSteps(f: Fixture, image: Image, mix: CapacityMix, number: number) {
  const id = `forge-${number}`;
  const step = (call: typeof calls.create.call) => {
    const requestId = `mix-${call.op}-${String(number).padStart(4, "0")}`;
    return {
      operation: call.op,
      requestId,
      invoke: () => applyTyped(f, image, { ...call, requestId }),
    };
  };
  if (mix === "create-only") return [step(calls.create.call)];
  if (mix === "refusal-only") return [step(invalidCall)];
  if (mix === "unknown-prefix flood")
    return [
      step({
        ...calls.update.call,
        input: { ...calls.update.call.input, id: "zz-1" },
      }),
    ];
  const requestId = `mix-release-${String(number).padStart(4, "0")}`;
  return [
    step(calls.create.call),
    step({ ...calls.claim.call, input: { ...calls.claim.call.input, id } }),
    step({ ...calls.update.call, input: { ...calls.update.call.input, id } }),
    {
      operation: "lease.release",
      requestId,
      invoke: () =>
        useLease(f, image, "release", `issue:work-${number}`, requestId),
    },
  ];
}

function nextMixFrame(
  prior: { frame: Body; number: number },
  requestId: string,
  number: number,
  sequence: number,
) {
  const template = canonicalJson(prior.frame).replaceAll(
    new RegExp(`\\b(forge-|work-|r)${prior.number}\\b`, "g"),
    (_match: string, prefix: string) => prefix + number,
  );
  const frame = JSON.parse(template) as Body;
  const { outcome, witness } = frame;
  const family = outcome!.scope.family;
  const digest = digestValue([2, family, ["owner", owner, owner], requestId]);
  const id = (family === "lease" ? "l2:" : "c2:") + digest.slice(7);
  return {
    ...frame,
    sequence,
    outcome: { ...outcome!, id },
    ...(witness && { witness: { ...witness, id } }),
  };
}

function fillMix(f: Fixture, image: Image, mix: CapacityMix) {
  const start = image.head;
  const last = new Map<string, { frame: Body; number: number }>();
  const refusal = mix === "refusal-only" || mix === "unknown-prefix flood";
  for (let complete = 0; complete <= cap.rows; complete++) {
    const number = complete + 1;
    const steps = mixSteps(f, image, mix, number);
    for (const step of steps) {
      const head = image.head;
      const previous = last.get(step.operation);
      const next =
        previous && nextMixFrame(previous, step.requestId, number, head + 1);
      const effects = f.observeEffects();
      const before = structuredClone(stateOf(f, image));
      const error = caught(step.invoke);
      if (error?.code === "STORAGE_LIMIT_EXCEEDED") {
        expect(effects()).toEqual(noWrites);
        expect(image.head).toBe(head);
        expect(stateOf(f, image)).toEqual(before);
        expect(next).toBeDefined();
        const state = projection(f, image);
        const proposed = advance(state, next!);
        expect(error).toEqual(refusalOf(f, image, [next!]));
        const used = measure(state);
        const beforeRoom = room(state);
        const afterRoom = room(proposed);
        const binding = dimensions.filter((dim) => afterRoom[dim] < 0);
        expect(binding.length).toBeGreaterThan(0);
        if (mix === "lifecycle" && binding.includes("leases"))
          expect(complete).toBe(16);
        expect(head - start).toBe(
          complete * steps.length + steps.indexOf(step),
        );
        for (const dim of dimensions)
          expect(beforeRoom[dim], dim).toBeGreaterThanOrEqual(0);
        assertUsage(f, image);
        expect(store.viewV3(cold(f))).toEqual(store.viewV3(image));
        mixes.push({
          row: "M1 CONTROL",
          fixture: mix,
          operations: steps.map(({ operation }) => operation),
          seedFrames: start,
          acceptedFrames: head - start,
          completeCycles: complete,
          partialCycleFrames: steps.indexOf(step),
          refusedOperation: step.operation,
          refusalCode: error.code,
          used,
          reserve: reserve(state.items.values(), now),
          binding,
          proposedCost: add(measure(proposed), negate(used)),
          proposedRoom: afterRoom,
        });
        return;
      }
      expect(error?.code).toBe(refusal ? "INPUT_INVALID" : undefined);
      const { frame, body } = readMatrixFrame(
        f,
        head,
        step.operation,
        undefined,
      );
      if (next) {
        expect(Buffer.byteLength(body)).toBe(bytes(next));
        expect(bytes(archived(frame))).toBe(bytes(archived(next)));
      }
      last.set(step.operation, { number, frame });
    }
  }
  throw new Error("capacity mix did not reach its first refusal");
}

const appliedRecords = (frames: readonly Body[]) =>
  frames.reduce((total, { changes }) => total + (changes?.length ?? 0), 0);

function assertCapacity(f: Fixture, image: Image, expectedReserve: Measure) {
  assertUsage(f, image);
  const used = measure(projection(f, image));
  for (const dim of dimensions)
    expect(used[dim] + expectedReserve[dim], dim).toBeLessThanOrEqual(cap[dim]);
  const pageSizes = Object.fromEntries(
    [...pagesOf(f)].map(([key, body]) => [key, Buffer.byteLength(body)]),
  );
  for (const size of Object.values(pageSizes))
    expect(size).toBeLessThanOrEqual(cap.transcript);
  return { used, pageSizes, reserve: expectedReserve };
}

async function projectMix(
  f: Fixture,
  work: WorkFixture,
  image: Image,
  fixture: string,
) {
  const archive = membersOf(f) as Body[];
  const tail = rowsOf(f, image.root.coveredHead);
  let cut = 0;
  let cutBytes = 0;
  const sizes = tail.map(({ body }) => Buffer.byteLength(body));
  expect(Math.max(...sizes)).toBeLessThanOrEqual(262_144);
  for (const size of sizes.slice(0, 12)) {
    if (cutBytes + size > 524_288) break;
    cut++;
    cutBytes += size;
  }
  const pending = tail.map(({ body }) => JSON.parse(body) as Body);
  const selected = pending.slice(0, cut);
  const turn = await work.measure(
    () => work.checkpoint(image),
    `M2 ${fixture} checkpoint`,
  );
  expect(turn.result).toMatchObject({
    coveredHead: image.root.coveredHead + cut,
    more: cut < tail.length,
  });
  assertPass(turn.counts, "archived", archive.length, archive.length + cut);
  assertPass(turn.counts, "tail", cut, 0);
  expect(turn.counts["frames.ordinary"]).toBe(2 * (archive.length + cut));
  expect(turn.counts["records.changed"] ?? 0).toBe(
    2 * (appliedRecords(archive) + appliedRecords(selected)),
  );
  assertLoadBound(turn.counts);

  const recovery = await work.measure(work.recover, `M2 ${fixture} recovery`);
  const recovered = recovery.result;
  expect(recovered.head).toBe(image.head);
  assertPass(recovery.counts, "archived", archive.length + cut);
  assertPass(recovery.counts, "tail", tail.length - cut);
  expect(recovery.counts["frames.ordinary"]).toBe(archive.length + tail.length);
  const changed = appliedRecords(archive) + appliedRecords(pending);
  expect(recovery.counts["records.changed"] ?? 0).toBe(changed);
  assertLoadBound(recovery.counts);
  const sourceReserve = reserve(projection(f, recovered).items.values(), now);
  const source = assertCapacity(f, recovered, sourceReserve);
  const covered = turn.result.more ? await drain(f) : recovered;
  expect(covered.root.coveredHead).toBe(covered.head);
  const beforeRestore = projection(f, covered);

  const target = matrixFixture("b");
  using _target = target.db;
  const targetWork = workFixture(`M2 ${fixture} restore`, target);
  const finish = await stageFinalPage(target, targetWork, portableOf(f));
  const restored = await targetWork.measure(
    finish,
    `M2 ${fixture} restore`,
    finish.inputBytes,
  );
  expect(restored.result).toEqual({
    status: 200,
    body: { ok: true, value: { page: finish.finalPage, verified: true } },
  });
  assertPass(restored.counts, "portable", covered.head);
  assertPass(restored.counts, "archived", covered.head);
  expect(restored.counts["frames.ordinary"]).toBe(2 * covered.head);
  expect(restored.counts["records.changed"] ?? 0).toBe(2 * changed);
  assertLoadBound(restored.counts);
  const activated = cold(target);
  expect(activated.head).toBe(covered.head + 1);
  expect(guarded(projection(target, activated).items.values(), now)).toEqual(
    [],
  );
  assertActivatedProjection(target, activated, beforeRestore);
  mixes.push({
    row: "M2 CONTROL",
    fixture,
    cut,
    cutBytes,
    rowsLeft: tail.length - cut,
    source,
    activation: assertCapacity(target, activated, remaining),
  });
}

for (const mix of capacityMixes)
  workTest(`M1/M2 CONTROL capacity of ${mix}`, async (f, work, warm) => {
    let image = warm;
    if (mix === "unknown-prefix flood") {
      for (let start = 1; start <= 48; start += 12)
        write(f, image, [
          put(
            ...Array.from({ length: 12 }, (_, i) =>
              workRecord(start + i, 1, "forge"),
            ),
          ),
        ]);
      await drain(f);
      image = work.recover();
      expect(image.entries.record.size).toBe(48);
    }
    fillMix(f, image, mix);
    await projectMix(f, work, image, mix);
  });

workTest(
  "M2 CONTROL sixteen guarded leases and a partial checkpoint",
  async (f, work, image) => {
    const claims = claimFrames(16);
    write(f, image, claims, false);
    expect(guarded(projection(f, image).items.values(), now)).toHaveLength(16);
    await projectMix(f, work, image, "sixteen guarded leases");
    const recovered = work.recover();
    for (const { lease } of claims)
      expect(
        useLease(
          f,
          recovered,
          "release",
          lease!.subject,
          `release-${lease!.subject}`,
          lease!.holder,
        ).releasedAt,
      ).toBe(new Date(now).toISOString());
  },
);

type Admits = (
  before: Measure,
  after: Measure,
  beforeReserve: Measure,
  afterReserve: Measure,
  transcriptPages?: number,
  bucketFillBytes?: number,
  buckets?: number,
) => boolean;

test(
  "A1 accepts equality at every ordinary capacity limit",
  () => {
    const candidate = exported("admits");
    expect(typeof candidate).toBe("function");
    const measured = candidate as Admits;
    const admits: Admits = (before, after, beforeReserve, afterReserve) =>
      measured(
        before,
        after,
        beforeReserve,
        afterReserve,
        TEST_TRANSCRIPT_PAGES,
        TEST_BUCKET_FILL_BYTES,
        store.MINIMUM_SNAPSHOT_BUCKETS,
      );
    expect(ordinary).toEqual({
      transcript: 13_313,
      snapshot: 10_928,
      directory: 1711,
      rows: 4,
      raw: 13_312,
      leases: 0,
    });
    expect(
      admits(
        empty,
        { ...empty, transcript: 2, directory: 2 },
        ordinary,
        ordinary,
      ),
    ).toBe(true);
    for (const dimension of dimensions) {
      const afterReserve = {
        ...empty,
        [dimension]: dimension === "leases" ? 0 : 1,
      };
      for (const delta of [-1, 0, 1]) {
        const after = {
          ...empty,
          [dimension]: cap[dimension] - afterReserve[dimension] + delta,
        };
        expect(admits(empty, after, empty, afterReserve), dimension).toBe(
          delta <= 0,
        );
      }
    }
  },
  timeout,
);

test(
  "A2 permits non-increase on legacy capacity up to each hard limit",
  () => {
    const candidate = exported("admits");
    expect(typeof candidate).toBe("function");
    const measured = candidate as Admits;
    const admits: Admits = (before, after, beforeReserve, afterReserve) =>
      measured(
        before,
        after,
        beforeReserve,
        afterReserve,
        TEST_TRANSCRIPT_PAGES,
        TEST_BUCKET_FILL_BYTES,
        store.MINIMUM_SNAPSHOT_BUCKETS,
      );
    for (const dimension of dimensions) {
      const limit = Number.isFinite(hard[dimension]) ? hard[dimension] : 17;
      const before = { ...empty, [dimension]: limit };
      const reserved = { ...empty, [dimension]: 2 };
      for (const delta of [-1, 0, 1]) {
        const after = { ...empty, [dimension]: limit + delta };
        expect(admits(before, after, reserved, reserved), dimension).toBe(
          delta <= 0,
        );
      }
      expect(
        admits(before, { ...before, [dimension]: limit + 1 }, reserved, empty),
        dimension,
      ).toBe(dimension === "leases");
    }
  },
  timeout,
);

const holderProfiles = [
  [
    "ASCII",
    { ...holder, session: { ...holder.session, agent: "a".repeat(200) } },
  ],
  [
    "quotation marks",
    { ...holder, session: { ...holder.session, agent: '"'.repeat(100) } },
  ],
  [
    "control characters",
    { ...holder, session: { ...holder.session, agent: "\u0001".repeat(100) } },
  ],
  [
    "maximum escaped labels",
    {
      actor: { kind: "agent", id: "\u0001".repeat(200) },
      session: {
        id: "\u0001".repeat(200),
        device: "\u0001".repeat(256),
        agent: "\u0001".repeat(200),
        harness: "\u0001".repeat(200),
      },
    },
  ],
] as const;

test(
  "A3 maximum release succeeds in a headroom-only full bucket",
  async () => {
    const f = capacityFixture({ FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "16" });
    using _db = f.db;
    const image = await provision(f);
    const leaseHolder = holderProfiles.at(-2)![1];
    const lease = useLease(
      f,
      image,
      "claim",
      "work-full",
      "claim-full",
      leaseHolder,
    );
    expect(image.bucketUsage).toHaveLength(1);
    let keyNumber = 1000;
    for (;;) {
      const key = `r${keyNumber++}`;
      const probe = record({ pad: "" }, key, 1);
      const slack = writeRoom(
        advance(projection(f, image), probe),
        probe,
        "snapshot",
      );
      expect(slack).toBeGreaterThan(1);
      const padding = Math.min(8192, slack - 1);
      write(f, image, [record({ pad: "x".repeat(padding) }, key, 1)]);
      if (padding === slack - 1) break;
    }
    expect(
      caught(() =>
        store.appendV3Frames(
          dbOf(f),
          f.seal(),
          [record("", `r${keyNumber}`, 1)],
          () => image,
        ),
      ),
    ).toEqual(refusalOf(f, image, [record("", `r${keyNumber}`, 1)]));
    const ordinaryLimit = store.PAGE_BYTES - store.RELEASE_BUCKET_HEADROOM;
    expect(image.bucketUsage[0]!.snapshot).toBe(ordinaryLimit - 1);
    expect(
      useLease(f, image, "release", lease.subject, "release-full", leaseHolder)
        .releasedAt,
    ).toBe(new Date(now).toISOString());
  },
  timeout,
);

test(
  "A3 deterministic revoke succeeds in its full outcome bucket at 32 buckets",
  async () => {
    const f = capacityFixture({ FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "16" });
    using _db = f.db;
    let image = await provision(f);
    const lease = useLease(f, image, "claim", "work-revoke", "claim-revoke");
    const seedKeys = [];
    for (let index = 1; seedKeys.length < 4; index++) {
      const key = `r${index}`;
      if (store.bucketOf("record", key, store.MINIMUM_SNAPSHOT_BUCKETS) === 0)
        seedKeys.push(key);
    }
    write(
      f,
      image,
      seedKeys.map((key) => record({ pad: "x".repeat(8192) }, key, 1)),
    );
    image = await rebalance(f);
    expect(store.bucketCountOf(image.root)).toBe(
      store.MINIMUM_SNAPSHOT_BUCKETS,
    );
    const principal = ["owner", owner, owner] as const;
    const rawId = `revoke/fixture/${lease.subject}`;
    const requestId = scopeRequestId("lease", principal, rawId);
    const outcomeBucket = store.bucketOf(
      "outcome",
      requestId,
      store.MINIMUM_SNAPSHOT_BUCKETS,
    );
    const keys = [];
    for (let index = 1000; keys.length < 40; index++) {
      const key = `r${index}`;
      if (
        store.bucketOf("record", key, store.MINIMUM_SNAPSHOT_BUCKETS) ===
        outcomeBucket
      )
        keys.push(key);
    }
    let failure: ForgeError | undefined;
    let used = 0;
    let key = keys[0]!;
    for (const candidate of keys) {
      key = candidate;
      const frame = record({ pad: "x".repeat(8192) }, key, 1);
      failure = caught(() =>
        store.appendV3Frames(dbOf(f), f.seal(), [frame], () => image),
      );
      if (failure) break;
      store.publishV3(image);
      used++;
    }
    expect(used).toBeGreaterThan(0);
    expect(failure).toEqual(
      refusalOf(f, image, [record({ pad: "x".repeat(8192) }, key, 1)]),
    );
    const probe = record({ pad: "" }, key, 1);
    const padding =
      writeRoom(advance(projection(f, image), probe), probe, "snapshot") - 1;
    expect(padding).toBeGreaterThan(0);
    write(f, image, [record({ pad: "x".repeat(padding) }, key, 1)]);
    const ordinaryLimit = store.PAGE_BYTES - store.RELEASE_BUCKET_HEADROOM;
    expect(image.bucketUsage[outcomeBucket]!.snapshot).toBe(ordinaryLimit - 1);
    expect(
      store.revokeV3Leases(
        dbOf(f),
        f.seal(),
        image,
        {
          id: "fixture",
          hash: "",
          device: owner,
          session: holder.session.id,
          agent: null,
          harness: null,
          expiresAt: expiry,
          revokedAt: null,
          approver: null,
        },
        now,
      ),
    ).toEqual([lease.subject]);
    store.publishV3(image);
    expect(image.bucketUsage[outcomeBucket]!.snapshot).toBeGreaterThan(
      ordinaryLimit,
    );
    let index = 10000;
    while (
      store.bucketOf("record", `r${index}`, store.MINIMUM_SNAPSHOT_BUCKETS) ===
      outcomeBucket
    )
      index++;
    write(f, image, [record("", `r${index}`, 1)]);
    image = await drain(f);
    expect(store.bucketCountOf(image.root)).toBe(
      store.MINIMUM_SNAPSHOT_BUCKETS,
    );
    expect(image.bucketUsage[outcomeBucket]!.snapshot).toBeGreaterThan(
      ordinaryLimit,
    );
    const target = capacityFixture({ FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "16" });
    using _target = target.db;
    const restored = await restore(target, portableOf(f));
    expect(restored.bucketUsage[outcomeBucket]!.snapshot).toBe(
      image.bucketUsage[outcomeBucket]!.snapshot,
    );
  },
  timeout,
);

test.each(holderProfiles)(
  "A3 release reserve dominates both encodings with %s",
  async (_label, leaseHolder) => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const lease = useLease(f, image, "claim", "work-1", "claim", leaseHolder);
    expect(
      useLease(f, image, "release", lease.subject, "release", leaseHolder)
        .releasedAt,
    ).toBe(new Date(now).toISOString());
    const release = JSON.parse(rowsOf(f).at(-1)!.body) as Body;
    const ordinaryRelease = leaseFrame(
      "release",
      lease.subject,
      leaseHolder,
      "release",
      now,
      expiry,
      1,
      null,
      lease,
    );
    expect(release).toEqual(encoded(ordinaryRelease, 2));
    const revoke = leaseFrame(
      "release",
      lease.subject,
      leaseHolder,
      "revoke/token/work-1",
      now,
      Date.parse(lease.expiresAt),
      1,
      null,
      lease,
    );
    const candidate = exported("releaseBudget");
    expect(typeof candidate).toBe("function");
    const budget = (candidate as (record: LeaseRecord) => Measure)(lease);
    expect(budget).toEqual(releaseBudget(lease));
    for (const frame of [release, revoke])
      for (const dim of dimensions)
        expect(releaseCost(lease, frame, 2)[dim], dim).toBeLessThanOrEqual(
          budget[dim],
        );
    assertUsage(f, image);
  },
  timeout,
);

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

for (const dimension of ["transcript", "snapshot", "directory"] as const) {
  const name = { transcript: "B1", snapshot: "B2", directory: "B3" }[dimension];
  for (const fromCold of [false, true])
    test.each([-1, 0, 1])(
      name +
        " " +
        dimension +
        (fromCold ? " cold" : " warm") +
        " capacity at cap plus %i",
      async (boundary) => {
        const f = capacityFixture(
          dimension === "directory"
            ? { FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "64" }
            : undefined,
        );
        using _db = f.db;
        let base: Image;
        const boundaryKey = "r1000000";
        if (dimension === "directory") {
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
          base = await provision(f);
          for (let index = 0; index < frames.length;) {
            const buckets = store.bucketCountOf(base.root);
            const usage = base.bucketUsage.map(({ directory }) => directory);
            let size = 0;
            while (index + size < frames.length) {
              const delta = directoryDelta(frames[index + size]!, buckets);
              if (
                usage.some(
                  (used, ordinal) =>
                    used + delta[ordinal]! > ordinaryBucketBytes,
                )
              )
                break;
              for (const [ordinal, added] of delta.entries())
                usage[ordinal]! += added;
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
          expect(store.bucketCountOf(base.root)).toBe(
            store.MINIMUM_SNAPSHOT_BUCKETS,
          );
          let cursor = 200000;
          const keyInBucket = () => {
            for (;;) {
              const key = "r" + cursor++;
              if (
                bucketOrdinal("record", key, store.MINIMUM_SNAPSHOT_BUCKETS) ===
                bucketOrdinal(
                  "record",
                  boundaryKey,
                  store.MINIMUM_SNAPSHOT_BUCKETS,
                )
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
            directoryFill(
              slack,
              keyInBucket,
              0,
              store.MINIMUM_SNAPSHOT_BUCKETS,
            ),
          );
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
        if (dimension === "transcript")
          assertBoundary(end, dimension, 0 - boundary);
        else assertWriteBoundary(end, candidate, dimension, 0 - boundary);
        if (boundary > 0) refuseFrames(f, image, [candidate]);
        else {
          write(f, image, [candidate]);
          assertUsage(f, image);
          expect(viewImage(f)).toEqual(store.viewV3(image));
        }
      },
      dimension === "directory" ? timeout * 2 : timeout,
    );
}

test(
  "B6 fragmented transcript admission stops inside the page budget and checkpointing continues",
  async () => {
    const f = capacityFixture({ FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "5" });
    using _db = f.db;
    const image = await provision(f);
    useLease(f, image, "claim", "work-large", "claim-large");
    let current = await drain(f);
    const body = "x".repeat(64 * 1024);
    const first = encoded(record(body, "r1", 1), current.head + 1);
    expect(bytes(first)).toBeGreaterThan(store.PAGE_BYTES / 2);
    let accepted = 0;
    let refusal: ForgeError | undefined;
    for (let revision = 1; revision <= 8; revision++) {
      const frame = record(body, "r1", revision);
      const error = caught(() => write(f, current, [frame]));
      if (error) {
        refusal = error;
        break;
      }
      accepted++;
      current = await drain(f);
    }
    expect(refusal).toEqual(
      refusalOf(f, current, [record(body, "r1", accepted + 1)]),
    );
    expect(accepted).toBe(3);
    const transcriptCount = [...pagesOf(f).keys()].filter((id) =>
      id.startsWith("transcript:"),
    ).length;
    expect(transcriptCount).toBeLessThanOrEqual(5);
    expect((await checkpoint(f)).status).toBe(200);
    expect(rowsOf(f)).toEqual([]);
    assertUsage(f, cold(f));
  },
  timeout,
);

const viewImage = (f: Fixture) => store.viewV3(cold(f));

test.each([
  ["false", false],
  ["true", true],
] as const)(
  "B4 row admission and checkpoint recovery with a guarded lease %s",
  async (_name, guardedLease) => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    if (guardedLease) useLease(f, image, "claim", "work-1", "claim");
    const admissibleNotes = guardedLease ? 1018 : 1020;
    write(
      f,
      image,
      Array.from({ length: admissibleNotes - 1 }, () => note()),
    );
    expect(room(projection(f, image)).rows).toBe(1);
    const send = () => f.send(probe + "/commits", { frames: [note()] });
    expect((await send()).status).toBe(200);
    expect(rowsOf(f)).toHaveLength(admissibleNotes + Number(guardedLease));
    const full = cold(f);
    assertBoundary(projection(f, full), "rows", 0);
    await refuseRoute(f, send, wireError(503, refusalOf(f, cold(f), [note()])));
    const result = await checkpoint(f);
    expect(result).toMatchObject({
      status: 200,
      body: { ok: true, value: { more: true } },
    });
    expect((await send()).status).toBe(200);
    expect(cold(f).head).toBe(full.head + 1);
    assertUsage(f, cold(f));
  },
  timeout,
);

test.each(["raw", "typed"] as const)(
  "B5 refuses the seventeenth %s lease and can reuse a released subject",
  async (route) => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    await provision(f);
    expect((await typed(f, calls.create.call)).status).toBe(200);
    for (let index = 1; index <= 16; index++)
      expect(
        (await sendLease(f, "claim", "work-" + index, "claim-" + index)).status,
      ).toBe(200);
    assertBoundary(projection(f, cold(f)), "leases", 0);
    await refuseRoute(
      f,
      route === "raw"
        ? () => sendLease(f, "claim", "work-17", "claim-17")
        : () => typed(f, calls.claim.call),
      wireError(
        503,
        route === "raw"
          ? refusalOf(f, cold(f), [
              leaseFrame(
                "claim",
                "work-17",
                holder,
                "claim-17",
                now,
                expiry,
                1,
                hour,
              ),
            ])
          : historyFullOf("leases", 17, cap.leases),
      ),
    );
    expect(
      (await sendLease(f, "release", "work-16", "release-16")).status,
    ).toBe(200);
    expect(await sendLease(f, "claim", "work-16", "reclaim-16")).toMatchObject({
      status: 200,
      body: { ok: true, value: { subject: "work-16", generation: 2 } },
    });
    const image = cold(f);
    expect([
      image.entries.lease.size,
      image.entries.witness.size,
      image.entries.outcome.size,
    ]).toEqual([16, 17, 19]);
    assertUsage(f, image);
  },
  timeout,
);

test(
  "B5 claim and release of twenty distinct subjects each succeed because only live leases count toward the cap",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    const image = await provision(f);
    for (let index = 1; index <= 20; index++) {
      const subject = "work-" + index;
      const claimed = useLease(f, image, "claim", subject, "claim-" + subject);
      expect(claimed.generation).toBe(1);
      const released = useLease(
        f,
        image,
        "release",
        subject,
        "release-" + subject,
      );
      expect(released.releasedAt).toBe(new Date(now).toISOString());
    }
    const recovered = cold(f);
    expect(recovered.entries.lease.size).toBe(20);
    expect(guarded(projection(f, recovered).items.values(), now)).toHaveLength(
      0,
    );
    assertUsage(f, recovered);
  },
  timeout,
);

test(
  "B5 sixteen live leases refuse a seventeenth new claim and releasing one admits the next new subject",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    const image = await provision(f);
    for (let index = 1; index <= 16; index++)
      useLease(f, image, "claim", "work-" + index, "claim-" + index);
    expect(
      caught(() => useLease(f, image, "claim", "work-17", "claim-17")),
    ).toEqual(
      refusalOf(f, image, [
        leaseFrame(
          "claim",
          "work-17",
          holder,
          "claim-17",
          now,
          expiry,
          1,
          hour,
        ),
      ]),
    );
    useLease(f, image, "release", "work-16", "release-16");
    const claimed = useLease(f, image, "claim", "work-17", "claim-17-retry");
    expect(claimed).toMatchObject({ subject: "work-17", generation: 1 });
    expect(cold(f).entries.lease.size).toBe(17);
  },
  timeout,
);

test(
  "B5 restore admits twenty released leases plus two live leases and activation releases every live lease",
  async () => {
    const source = capacityFixture();
    const target = capacityFixture();
    using _source = source.db;
    using _target = target.db;
    const image = await provision(source);
    for (let index = 1; index <= 20; index++) {
      const subject = "work-" + index;
      useLease(source, image, "claim", subject, "claim-" + subject);
      useLease(source, image, "release", subject, "release-" + subject);
    }
    useLease(source, image, "claim", "work-21", "claim-work-21");
    useLease(source, image, "claim", "work-22", "claim-work-22");
    await drain(source);
    const before = cold(source);
    expect(before.entries.lease.size).toBe(22);
    for (const subject of ["work-21", "work-22"])
      expect(
        (before.load("lease", subject) as LeaseRecord).releasedAt,
      ).toBeUndefined();
    const restored = await restore(target, portableOf(source));
    expect(restored.entries.lease.size).toBe(22);
    for (const subject of ["work-21", "work-22"]) {
      const lease = restored.load("lease", subject) as LeaseRecord;
      expect(lease.releasedAt).toBeDefined();
      expect(lease.expiresAt).toBe(new Date(now + hour).toISOString());
    }
    expect(
      guarded(projection(target, restored).items.values(), now),
    ).toHaveLength(0);
  },
  timeout,
);

test(
  "B5 a holder from before a release stays stale after the same subject is reclaimed at the next generation",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    const image = await provision(f);
    const second: LeaseHolder = {
      ...holder,
      session: { ...holder.session, id: "second" },
    };
    useLease(f, image, "claim", "work-1", "claim-first");
    useLease(f, image, "release", "work-1", "release-first");
    const reclaimed = useLease(
      f,
      image,
      "claim",
      "work-1",
      "claim-second",
      second,
    );
    expect(reclaimed.generation).toBe(2);
    expect(
      await sendLease(
        f,
        "renew",
        "work-1",
        "stale-renew",
        holder,
        hour,
        expiry,
        1,
      ),
    ).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: "LEASE_STALE" } },
    });
    expect(
      await sendLease(
        f,
        "release",
        "work-1",
        "stale-release",
        holder,
        hour,
        expiry,
        1,
      ),
    ).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: "LEASE_STALE" } },
    });
    const current = cold(f).load("lease", "work-1") as LeaseRecord;
    expect(current.generation).toBe(2);
    expect(current.releasedAt).toBeUndefined();
  },
  timeout,
);

test(
  "B5 sixteen expired leases do not block a seventeenth distinct subject",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    const image = await provision(f);
    for (let index = 1; index <= 16; index++)
      useLease(f, image, "claim", "work-" + index, "claim-" + index, holder, 1);
    const afterExpiry = now + 2;
    setSystemTime(afterExpiry);
    const claimed = useLease(
      f,
      image,
      "claim",
      "work-17",
      "claim-work-17",
      holder,
      hour,
    );
    expect(claimed.generation).toBe(1);
    const recovered = cold(f);
    expect(recovered.entries.lease.size).toBe(17);
    expect(
      guarded(projection(f, recovered).items.values(), afterExpiry),
    ).toHaveLength(1);
    assertUsage(f, recovered);
  },
  timeout,
);

test(
  "B5 many expired unreleased leases in one nearly full bucket are admitted and restore leaves them unchanged",
  async () => {
    const fill = 32768;
    const env = {
      ...typedEnv,
      FORGE_CLOUD_V3_BUCKET_FILL_BYTES: String(fill),
      FORGE_CLOUD_V3_TRANSCRIPT_PAGES: String(store.TRANSCRIPT_PAGES),
    };
    const f = capacityFixture(env);
    const target = capacityFixture(env);
    using _db = f.db;
    using _target = target.db;
    let image = await provision(f);
    const count = 120;
    const subjects: string[] = [];
    for (let n = 1; subjects.length < count; n++)
      if (bucketOrdinal("lease", "expired-" + n, store.SNAPSHOT_BUCKETS) === 0)
        subjects.push("expired-" + n);
    const step = 20;
    for (let at = 0; at < count; at += step) {
      write(
        f,
        image,
        subjects
          .slice(at, at + step)
          .map((subject, index) =>
            leaseFrame(
              "claim",
              subject,
              holder,
              "claim-" + subject,
              now + (at + index) * 2,
              expiry,
              1,
              1,
            ),
          ),
        false,
      );
      image = await rebalance(f);
    }
    const expiredAt = now + count * 2;
    setSystemTime(expiredAt);
    expect(image.bucketUsage[0]!.snapshot).toBeGreaterThan(fill * 0.8);
    const state = projection(f, image);
    expect(unreleased(state.items.values())).toHaveLength(count);
    expect(guarded(state.items.values(), expiredAt)).toHaveLength(0);
    const restored = await restore(target, portableOf(f));
    expect(restored.entries.lease.size).toBe(count);
    const items = projection(target, restored).items.values();
    expect(unreleased(items)).toHaveLength(count);
    expect(guarded(items, Date.now())).toHaveLength(0);
  },
  timeout,
);

test(
  "B5 an earlier batch frame cannot inflate the live lease baseline",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    const image = await provision(f);
    const claimsAt = (prefix: string, time: number) =>
      Array.from({ length: 16 }, (_, index) =>
        leaseFrame(
          "claim",
          prefix + (index + 1),
          holder,
          "claim-" + prefix + (index + 1),
          time,
          time + 2 * hour,
          1,
          hour,
        ),
      );
    write(f, image, claimsAt("expired-", now), false);
    write(f, image, claimsAt("live-", now + hour + 1), false);
    const batchTime = now + 2 * hour;
    const claim = leaseFrame(
      "claim",
      "work-c",
      holder,
      "claim-work-c",
      batchTime,
      batchTime + hour,
      1,
      hour,
    );
    refuseFrames(f, image, [note(now), claim], false);
    expect(cold(f).entries.lease.has("work-c")).toBe(false);
  },
  timeout,
);

test(
  "B5 release before claim succeeds at sixteen live leases while the reverse batch is atomic and renewal succeeds",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    const image = await provision(f);
    const claims = claimFrames(16);
    write(f, image, claims, false);
    const prior = claims[15]!.lease!;
    const release = leaseFrame(
      "release",
      prior.subject,
      prior.holder,
      "release-work-16",
      now + 1,
      expiry,
      1,
      null,
      prior,
    );
    const claim = leaseFrame(
      "claim",
      "work-17",
      holder,
      "claim-work-17",
      now + 2,
      expiry,
      1,
      hour,
    );
    refuseFrames(f, image, [claim, release], false);
    write(f, image, [release, claim], false);
    const renewalTime = now + hour / 2 + 1000;
    setSystemTime(renewalTime);
    const renewed = useLease(
      f,
      image,
      "renew",
      "work-17",
      "renew-work-17",
      holder,
      hour,
      renewalTime,
      expiry,
      1,
    );
    expect(Date.parse(renewed.expiresAt)).toBe(renewalTime + hour);
    expect(
      guarded(projection(f, cold(f)).items.values(), renewalTime),
    ).toHaveLength(16);
  },
  timeout,
);

const other: LeaseHolder = {
  ...holder,
  session: { ...holder.session, id: "other" },
};
function heldError(lease: LeaseRecord): ForgeError {
  const { subject, holder: current, expiresAt, generation } = lease;
  const { actor, session } = current;
  const description =
    "device " +
    session.device +
    ", agent " +
    (session.agent ?? actor.id) +
    ", harness " +
    (session.harness ?? "unspecified") +
    ", session " +
    session.id;
  return {
    code: "LEASE_HELD",
    message:
      subject +
      " is leased by " +
      description +
      " until " +
      expiresAt +
      "; read its state to reconcile instead of retrying",
    retry: "reconcile_first",
    lease: { subject, holder: current, generation, expiresAt },
  };
}
const leaseConflict = (lease: LeaseRecord, time: number) =>
  leaseFrame(
    "claim",
    lease.subject,
    other,
    "reused-refusal",
    time,
    time + 1,
    1,
    1,
    undefined,
    heldError(lease),
  );

function rawPlan(f: Fixture, image: Image, lease: LeaseRecord, limit: number) {
  let state = projection(f, image);
  const frames: store.Frame[] = [];
  for (let time = now + 2; ; time += 2) {
    const candidate = leaseConflict(lease, time);
    const next = advance(state, candidate);
    if (next.raw > limit) return { frames, state, candidate, next };
    frames.push(candidate);
    state = next;
  }
}

test(
  "B6 a replaced lease refusal binds raw tail first and fits after checkpoint",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const lease = useLease(f, image, "claim", "work-1", "live", largeHolder);
    const plan = rawPlan(
      f,
      image,
      lease,
      cap.raw - reserve(projection(f, image).items.values(), now).raw,
    );
    for (const frame of plan.frames) {
      setSystemTime(frame.time);
      const reply = await sendLease(
        f,
        "claim",
        lease.subject,
        "reused-refusal",
        other,
        1,
        frame.time + 1,
      );
      expect(reply).toEqual(wireError(409, heldError(lease)));
    }
    const tail = cold(f);
    const used = measure(plan.state);
    expect(tail.usage).toEqual(rootedRecount(f, tail));
    expect(tail.usage).toEqual({
      transcript: used.transcript,
      snapshot: used.snapshot,
      directory: used.directory,
    });
    expect(tail.tailBytes).toBe(used.raw);
    expect(tail.entries.outcome.size).toBe(2);
    const left = room(plan.next, plan.candidate.time);
    expect(left.raw).toBeLessThan(0);
    expect(room(plan.state, plan.candidate.time).raw).toBeGreaterThanOrEqual(0);
    for (const dim of dimensions)
      if (dim !== "raw") expect(left[dim], dim).toBeGreaterThan(0);
    setSystemTime(plan.candidate.time);
    const same = () =>
      sendLease(
        f,
        "claim",
        lease.subject,
        "reused-refusal",
        other,
        1,
        plan.candidate.time + 1,
      );
    await refuseRoute(
      f,
      same,
      wireError(503, refusalOf(f, cold(f), [plan.candidate])),
    );
    expect((await checkpoint(f)).status).toBe(200);
    expect(await same()).toEqual(wireError(409, heldError(lease)));
    expect(cold(f).head).toBe(tail.head + 1);
    assertUsage(f, cold(f));
  },
  timeout,
);

test(
  "B6 legacy raw tail admits a stored-holder release and refuses ordinary raw growth",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const lease = useLease(f, image, "claim", "work-1", "live", largeHolder);
    const plan = rawPlan(f, image, lease, cap.raw + 10_000);
    legacyWrite(f, image.head, plan.frames);
    f.restart();
    const time = plan.candidate.time;
    setSystemTime(time);
    const prior = cold(f);
    const state = projection(f, prior);
    expect(prior.tailBytes).toBeGreaterThan(cap.raw);
    expect(prior.tailBytes).toBeLessThan(hard.raw);
    const release = leaseFrame(
      "release",
      lease.subject,
      lease.holder,
      "legacy-release",
      time,
      expiry,
      1,
      null,
      lease,
    );
    expect(room(advance(state, release), time).raw).toBeGreaterThanOrEqual(
      room(state, time).raw,
    );
    const effects = f.observeEffects();
    const releaseReply = await sendLease(
      f,
      "release",
      lease.subject,
      "legacy-release",
      lease.holder,
    );
    expect(releaseReply).toMatchObject({
      status: 200,
      body: { value: release.lease },
    });
    expect(effects()).toEqual({
      sqlWriteAttempts: 1,
      sqlAndKvIntact: false,
      alarmWrites: 1,
    });
    const released = cold(f);
    expect(
      rowsOf(f, prior.head).map(({ body }) => JSON.parse(body) as Body),
    ).toEqual([encoded(release, prior.head + 1)]);
    assertUsage(f, released);
    refuseFrames(f, released, [note()]);
  },
  timeout,
);

test(
  "P1 a stopped restored root refuses before ordinary capacity",
  async () => {
    const source = capacityFixture();
    const target = capacityFixture();
    using _source = source.db;
    using _target = target.db;
    const image = await provision(source);
    write(source, image, [record("portable")]);
    await drain(source);
    const restored = await restore(target, portableOf(source));
    await refuseRoute(
      target,
      () => target.send(probe + "/commits", { frames: [note()] }),
      wireError(409, {
        code: "INPUT_CONFLICT",
        message: "The restored project is stopped",
        retry: "never",
      }),
      4,
    );
    expect(cold(target).root).toEqual(restored.root);
  },
  timeout,
);

test(
  "P2 a stale head wins before ordinary capacity",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const stale = await provision(f);
    const current = cold(f);
    fillTranscript(f, current, 0);
    const before = f.snapshot();
    const effects = f.observeEffects();
    expect(
      caught(() => store.append(dbOf(f), f.seal(), stale, [note()])),
    ).toEqual({
      code: "UNAVAILABLE",
      message: "Cloud v3 root is unavailable",
      retry: "never",
    });
    expect(stale.stale).toBe(true);
    expect(stale.staged).toEqual([]);
    expect(f.snapshot()).toEqual(before);
    expect(effects()).toEqual(noWrites);
    assertUsage(f, current);
  },
  timeout,
);

test(
  "P3 the per-frame size refusal wins before ordinary capacity",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    fillTranscript(f, image, 0);
    refuseFrames(
      f,
      image,
      [paddedNote(store.PAGE_BYTES + 1, image.head + 1)],
      true,
      {
        code: "STORAGE_LIMIT_EXCEEDED",
        message: "This write is too large to keep in the project's history",
        retry: "never",
      },
    );
  },
  timeout,
);

test(
  "P4 whole-batch validation wins over an earlier over-capacity prefix",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    write(f, image, [record("present")]);
    fillTranscript(f, image, 0);
    refuseFrames(
      f,
      image,
      [note(), record("cannot replace without advancing revision")],
      true,
      {
        code: "INPUT_INVALID",
        message: "Invalid v3 record transition",
        retry: "never",
      },
    );
  },
  timeout,
);

test(
  "P5 records no command refusal at zero room and replays the original responses byte for byte",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    await provision(f);
    const send = (call: object) =>
      f.sendText(probe + "/command", call, headers());
    const ok = await send(calls.create.call);
    const invalid = await send(invalidCall);
    expectTypedReply(ok, calls.create.expected);
    expectTypedReply(invalid, { status: 400, error: invalidError, exit: 6 });
    fillTranscript(f, cold(f), 0);
    f.restart();
    await refuseRoute(
      f,
      () => typed(f, { ...invalidCall, requestId: "new-invalid" }),
      wireError(
        503,
        historyFullOf("transcript", cap.transcript + 708, cap.transcript),
      ),
    );
    const effects = f.observeEffects();
    expect(await send(invalidCall)).toEqual(invalid);
    expect(await send(calls.create.call)).toEqual(ok);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "P6 records no wrong-session release refusal at zero room",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    useLease(f, image, "claim", "work-1", "claim");
    fillTranscript(f, image, 0);
    await refuseRoute(
      f,
      () => sendLease(f, "release", "work-1", "wrong", other),
      wireError(
        503,
        historyFullOf("transcript", cap.transcript + 790, cap.transcript),
      ),
    );
    const result = await sendLease(f, "release", "work-1", "right");
    expect(result.status).toBe(200);
    assertUsage(f, cold(f));
  },
  timeout,
);

test(
  "P7 a 1025-row probe batch uses the capacity failure code",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    refuseFrames(
      f,
      image,
      Array.from({ length: 1025 }, () => note()),
    );
  },
  timeout,
);

function claimFrames(count: number, leaseHolder = holder) {
  return Array.from({ length: count }, (_, index) => {
    const subject = "work-" + (index + 1);
    const sessionHolder = {
      ...leaseHolder,
      session: {
        ...leaseHolder.session,
        id: leaseHolder.session.id + Math.floor(index / 4),
      },
    };
    return leaseFrame(
      "claim",
      subject,
      sessionHolder,
      "claim-" + subject,
      now,
      expiry,
      1,
      hour,
    );
  });
}

function releasedAndLiveFrames(releasedCount: number, liveCount: number) {
  const frames: store.Frame[] = [];
  for (let index = 1; index <= releasedCount; index++) {
    const subject = "released-" + index;
    const claim = leaseFrame(
      "claim",
      subject,
      holder,
      "claim-" + subject,
      now,
      expiry,
      1,
      hour,
    );
    frames.push(
      claim,
      leaseFrame(
        "release",
        subject,
        holder,
        "release-" + subject,
        now,
        expiry,
        1,
        null,
        claim.lease,
      ),
    );
  }
  for (let index = 1; index <= liveCount; index++)
    frames.push(
      leaseFrame(
        "claim",
        "live-" + index,
        holder,
        "claim-live-" + index,
        now,
        expiry,
        1,
        hour,
      ),
    );
  return frames;
}

async function leaseSource(f: Fixture) {
  const image = await provision(f);
  const claims = claimFrames(16);
  write(f, image, claims, false);
  fillTranscript(f, image, 0);
  return { image, leases: claims.map(({ lease }) => lease!) };
}

const extraNote = (image: Image) => paddedNote(4096, image.head + 1);

test(
  "R1 releases sixteen leases across four sessions at zero ordinary room and restores",
  async () => {
    const source = capacityFixture();
    const target = capacityFixture();
    using _source = source.db;
    using _target = target.db;
    const { image, leases } = await leaseSource(source);
    const fullNote = () =>
      source.send(probe + "/commits", { frames: [extraNote(cold(source))] });
    const observeNote = async () => {
      const image = cold(source);
      const expected = refusalOf(source, image, [extraNote(image)]);
      const effects = source.observeEffects();
      const reply = await fullNote();
      return { reply, writes: effects(), expected };
    };
    const original = await observeNote();
    const released = [];
    const attempts = [];
    for (const lease of leases) {
      const reply = await sendLease(
        source,
        "release",
        lease.subject,
        "release-" + lease.subject,
        lease.holder,
      );
      released.push(reply);
      if (released.length % 4 === 0) attempts.push(await observeNote());
    }
    expect(original.reply).toEqual(wireError(503, original.expected));
    expect(original.writes).toEqual(noWrites);
    for (const [index, reply] of released.entries())
      expect(reply).toMatchObject({
        status: 200,
        body: {
          value: {
            subject: leases[index]!.subject,
            releasedAt: new Date(now).toISOString(),
          },
        },
      });
    expect(attempts).toHaveLength(4);
    for (const attempt of attempts) {
      expect(attempt.reply).toEqual(wireError(503, attempt.expected));
      expect(attempt.writes).toEqual(noWrites);
    }
    expect(rowsOf(source)).toHaveLength(image.head + 16);
    assertUsage(source, cold(source));
    await refuseRoute(
      source,
      fullNote,
      wireError(
        503,
        refusalOf(source, cold(source), [extraNote(cold(source))]),
      ),
    );
    const covered = await drain(source);
    const restored = await restore(target, portableOf(source));
    expect(restored.entries.lease.size).toBe(16);
    expect(restored.head).toBe(covered.head + 1);
  },
  timeout,
);

const longer: LeaseHolder = {
  ...holder,
  session: {
    ...holder.session,
    agent: "agent".repeat(30),
    harness: "harness".repeat(25),
  },
};
test.each([-1, 0])(
  "R2 renewal transcript room equals its full cost plus %i",
  async (delta) => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const prior = useLease(f, image, "claim", "work-1", "claim");
    const renewalAt = now + hour / 2 + 1;
    setSystemTime(renewalAt);
    const renew = leaseFrame(
      "renew",
      prior.subject,
      longer,
      "renew",
      renewalAt,
      expiry,
      1,
      hour,
      prior,
    );
    const afterFiller = advance(projection(f, image), note());
    const cost = add(
      room(afterFiller),
      negate(room(advance(afterFiller, renew))),
    );
    for (const dim of dimensions)
      expect(Number.isSafeInteger(cost[dim]), dim).toBe(true);
    expect(cost.transcript).toBeGreaterThan(
      releaseBudget(renew.lease!).transcript - releaseBudget(prior).transcript,
    );
    fillTranscript(f, image, cost.transcript + delta);
    const state = projection(f, image);
    assertBoundary(advance(state, renew), "transcript", delta);
    if (delta < 0)
      await refuseRoute(
        f,
        () => sendLease(f, "renew", prior.subject, "renew", longer),
        wireError(503, refusalOf(f, cold(f), [renew])),
      );
    else {
      expect(
        await sendLease(f, "renew", prior.subject, "renew", longer),
      ).toMatchObject({
        status: 200,
        body: { ok: true, value: renew.lease },
      });
      const renewed = cold(f);
      expect(
        rowsOf(f, image.head).map(({ body }) => JSON.parse(body) as Body),
      ).toEqual([encoded(renew, image.head + 1)]);
      assertBoundary(projection(f, renewed), "transcript", 0);
      expect(
        (await sendLease(f, "release", prior.subject, "release", longer))
          .status,
      ).toBe(200);
      assertUsage(f, cold(f));
    }
  },
  timeout,
);

test.each(["longer", "shorter", "full cost"] as const)(
  "R3 release with a different holder at %s",
  async (kind) => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const original = kind === "shorter" ? longer : holder;
    const different = kind === "shorter" ? holder : longer;
    const prior = useLease(f, image, "claim", "work-1", "claim", original);
    const release = leaseFrame(
      "release",
      prior.subject,
      different,
      "release",
      now,
      expiry,
      1,
      null,
      prior,
    );
    const cost = releaseCost(prior, release, image.head + 2);
    fillTranscript(f, image, kind === "full cost" ? cost.transcript : 0);
    const state = projection(f, image);
    const kept = add(
      room(advance(state, release)),
      negate(releaseBudget(prior)),
    );
    expect(kept.transcript).toBe(kind === "full cost" ? 0 : -cost.transcript);
    const call = () =>
      sendLease(f, "release", prior.subject, "release", different);
    if (kind === "full cost") {
      for (const dim of dimensions)
        expect(kept[dim], dim).toBeGreaterThanOrEqual(0);
      expect(await call()).toMatchObject({
        status: 200,
        body: { value: release.lease },
      });
      assertUsage(f, cold(f));
    } else
      await refuseRoute(
        f,
        call,
        wireError(503, refusalOf(f, cold(f), [release])),
      );
  },
  timeout,
);

test(
  "R4 expiration frees reserve and an expired release still spends room to record",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const prior = useLease(
      f,
      image,
      "claim",
      "work-1",
      "claim",
      largeHolder,
      1000,
    );
    fillTranscript(f, image, 0);
    const before = stateOf(f, image);
    const effects = f.observeEffects();
    const probeFrame = note();
    const expectedBlocked = refusalOf(f, image, [probeFrame]);
    const blocked = caught(() =>
      store.append(dbOf(f), f.seal(), image, [probeFrame]),
    );
    const blockedEffects = effects();
    const unchanged = stateOf(f, image);
    if (blocked === undefined) store.publishV3(image);
    setSystemTime(now + 1001);
    write(f, image, [note()]);
    const expired = await sendLease(
      f,
      "release",
      prior.subject,
      "expired",
      largeHolder,
    );
    expect(blocked).toEqual(expectedBlocked);
    expect(blockedEffects).toEqual(noWrites);
    expect(unchanged).toEqual(before);
    expect(expired).toMatchObject({
      status: 409,
      body: {
        ok: false,
        error: { code: "LEASE_EXPIRED", retry: "reconcile_first" },
      },
    });
    const current = cold(f);
    expect(current.head).toBe(image.head + 1);
    assertUsage(f, current);
    fillTranscript(f, current, 0);
    await refuseRoute(
      f,
      () => sendLease(f, "release", prior.subject, "expired-new", largeHolder),
      wireError(
        503,
        historyFullOf("transcript", cap.transcript + 3804, cap.transcript),
      ),
    );
  },
  timeout,
);

test(
  "R5 claim refuses when the frame fits and its new release reserve does not",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const candidate = leaseFrame(
      "claim",
      "work-1",
      largeHolder,
      "new",
      now,
      expiry,
      1,
      hour,
    );
    const price = bytes(encoded(candidate, 2)) + 1;
    fillTranscript(f, image, price);
    const state = projection(f, image);
    expect(room(advance(state, candidate)).transcript).toBe(
      -releaseBudget(candidate.lease!).transcript,
    );
    await refuseRoute(
      f,
      () => sendLease(f, "claim", "work-1", "new", largeHolder),
      wireError(503, refusalOf(f, cold(f), [candidate])),
    );
    expect(cold(f).entries.lease.size).toBe(0);
    expect(cold(f).entries.witness.size).toBe(0);
    expect(cold(f).entries.outcome.size).toBe(0);
  },
  timeout,
);

test.each([
  ["false", false],
  ["true", true],
] as const)(
  "R6 atomic revoke-shaped batch with a changed final holder %s",
  async (_name, different) => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const initial = claimFrames(3);
    write(f, image, initial, false);
    fillTranscript(f, image, 0);
    const releases = initial
      .slice(0, different ? 3 : 2)
      .map(({ lease }, index) => {
        const actual = lease!;
        const changed =
          different && index === 2
            ? {
                ...actual.holder,
                session: { ...actual.holder.session, harness: "x".repeat(200) },
              }
            : actual.holder;
        return leaseFrame(
          "release",
          actual.subject,
          changed,
          "revoke/token/" + actual.subject,
          now,
          Date.parse(actual.expiresAt),
          actual.generation,
          null,
          actual,
        );
      });
    let prefix = projection(f, image);
    for (const frame of releases.slice(0, 2)) {
      prefix = advance(prefix, frame);
      for (const dim of dimensions)
        expect(room(prefix)[dim], dim).toBeGreaterThanOrEqual(0);
    }
    if (different) {
      const post = room(advance(prefix, releases[2]!));
      expect(
        post.transcript - releaseBudget(initial[2]!.lease!).transcript,
      ).toBeLessThan(0);
      refuseFrames(f, image, releases, false);
    } else {
      write(f, image, releases, false);
      assertUsage(f, image);
      const recoveredImage = cold(f);
      expect(store.viewV3(recoveredImage)).toEqual(store.viewV3(image));
      for (const { lease } of releases)
        expect(
          store.readV3Value(dbOf(f), recoveredImage, "lease", lease!.subject),
        ).toEqual(lease);
    }
  },
  timeout,
);

function legacyTranscript(f: Fixture, image: Image, target: number) {
  legacyInflateTranscript(f, image, target - image.usage.transcript);
  expect(image.usage.transcript).toBe(target);
  return image;
}

test(
  "I1 ineligible history refuses growth and allows a fitting release and read-only replay",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    await provision(f);
    const send = () =>
      f.sendText(probe + "/command", calls.create.call, headers());
    const first = await send();
    expectTypedReply(first, calls.create.expected);
    const image = cold(f);
    const lease = useLease(f, image, "claim", "work-1", "lease");
    const ineligible = legacyTranscript(f, image, cap.transcript - 5000);
    expect(room(projection(f, ineligible)).transcript).toBeLessThan(0);
    await refuseRoute(
      f,
      () => typed(f, { ...calls.createWithFields.call, requestId: "growth" }),
      wireError(
        503,
        historyFullOf("transcript", cap.transcript + 10387, cap.transcript),
      ),
    );
    expect(
      await sendLease(f, "release", lease.subject, "release"),
    ).toMatchObject({
      status: 200,
      body: { value: { releasedAt: new Date(now).toISOString() } },
    });
    const effects = f.observeEffects();
    expect((await f.send(probe)).status).toBe(200);
    expect(await send()).toEqual(first);
    expect(effects()).toEqual(noWrites);
    assertUsage(f, cold(f));
  },
  timeout,
);

test(
  "I2 a legacy seventeenth lease may release but no eighteenth subject may be added",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    await provision(f);
    const initial = claimFrames(17);
    legacyWrite(f, 0, initial);
    f.restart();
    const prior = initial[0]!.lease!;
    expect(
      (
        await sendLease(
          f,
          "release",
          prior.subject,
          "legacy-release",
          prior.holder,
        )
      ).status,
    ).toBe(200);
    await refuseRoute(
      f,
      () => sendLease(f, "claim", "work-18", "new-18"),
      wireError(
        503,
        refusalOf(f, cold(f), [
          leaseFrame(
            "claim",
            "work-18",
            holder,
            "new-18",
            now,
            expiry,
            1,
            hour,
          ),
        ]),
      ),
    );
    const image = cold(f);
    expect(image.entries.lease.size).toBe(17);
    assertUsage(f, image);
  },
  timeout,
);

test(
  "I3 a same-holder release cannot cross the hard transcript bound",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const lease = useLease(f, image, "claim", "work-1", "lease");
    const release = leaseFrame(
      "release",
      lease.subject,
      lease.holder,
      "hard",
      now,
      expiry,
      1,
      null,
      lease,
    );
    const cost = releaseCost(lease, release, image.head + 2).transcript;
    const legacy = legacyTranscript(f, image, cap.transcript - cost + 1);
    expect(measure(advance(projection(f, legacy), release)).transcript).toBe(
      cap.transcript + 1,
    );
    await refuseRoute(
      f,
      () => sendLease(f, "release", lease.subject, "hard"),
      wireError(503, refusalOf(f, cold(f), [release])),
    );
  },
  timeout,
);

function portableArtifact(frames: readonly store.Frame[], minimumBuckets = 1) {
  const items = new Map<string, Item>();
  const members = frames.map((frame, index) => {
    applyFrame(items, frame);
    return frame.operation === "fixture.note"
      ? { sequence: index + 1 }
      : archived(encoded(frame, index + 1));
  });
  const sorted = [...items.values()].sort(([a, k], [b, l]) =>
    a === b ? (k < l ? -1 : 1) : a < b ? -1 : 1,
  );
  let buckets = minimumBuckets;
  let projectionPages = pack(sorted, buckets);
  while (
    [...projectionPages.values()].some(
      (body) => Buffer.byteLength(body) > store.PAGE_BYTES,
    )
  ) {
    buckets *= 2;
    if (buckets > store.DIRECTORY_PAGES)
      throw new Error("Portable fixture cannot pack an item into one page");
    projectionPages = pack(sorted, buckets);
  }
  const transcriptPages: string[] = [];
  let currentMembers: unknown[] = [];
  for (const member of members) {
    const candidate = [...currentMembers, member];
    if (
      currentMembers.length !== 0 &&
      Buffer.byteLength(canonicalJson(candidate)) > store.PAGE_BYTES
    ) {
      transcriptPages.push(canonicalJson(currentMembers));
      currentMembers = [member];
    } else currentMembers = candidate;
  }
  transcriptPages.push(canonicalJson(currentMembers));
  const head = frames.length;
  const pages = [
    ...Array.from({ length: buckets }, (_value, ordinal) => ({
      id: `directory:${ordinal}`,
      body: projectionPages.get(`directory:${ordinal}`)!,
    })),
    ...Array.from({ length: buckets }, (_value, ordinal) => ({
      id: `snapshot:${ordinal}`,
      body: projectionPages.get(`snapshot:${ordinal}`)!,
    })),
    ...transcriptPages.map((body, index) => ({
      id: `transcript:${index}`,
      body,
    })),
  ];
  const backup: Portable = {
    pages,
    head,
    eventWatermark: frames.reduce((sum, frame) => sum + frame.events.length, 0),
    recordFloor: Math.max(
      0,
      ...sorted
        .filter(([collection]) => collection === "record")
        .map(([, key]) => Number(key.slice(1))),
    ),
    publicDigest: digestProjection(sorted),
    source: "capacity-fixture",
  };
  return {
    backup,
    items,
    sorted,
    members,
    buckets,
    usage: recount(sorted, members, buckets),
  };
}

type Artifact = ReturnType<typeof portableArtifact>;
function activateComponent(f: Fixture, artifact: Artifact) {
  const { backup, sorted } = artifact;
  const { pages, ...metadata } = backup;
  const stored = new Map(pages.map(({ id, body }) => [id, body]));
  const manifest = trustedManifest(f.seal(), {
    ...metadata,
    format: "forge-cloud-portable/5",
    pages: pages.map(({ id, body }) => ({
      id,
      bytes: Buffer.byteLength(body),
      hash: digestBytes(body),
    })),
  });
  const verified = authenticateManifest(
    f.seal(),
    manifest,
    digestValue(manifest),
  )!;
  const db = dbOf(f);
  const imported = store.recoverV3(db, f.seal(), {
    admit: Project.admitLeaseRequest,
    manifest: verified,
    portableTranscript: pages
      .filter(({ id }) => id.startsWith("transcript:"))
      .map(({ body }) => body),
  });
  expect(imported.usage).toEqual(artifact.usage);
  store.activateV3(
    db,
    f.seal(),
    imported,
    roster(stored, sorted, backup.head),
    stored,
    backup.publicDigest,
  );
  const image = cold(f);
  const body = rowsOf(f)[0]!.body;
  assertUsage(f, image);
  return { body, image };
}

type ActivationFrame = { control: unknown; time: number };
function activatedItems(source: readonly Item[], body: string) {
  const { control, time } = JSON.parse(body) as ActivationFrame;
  const items: Item[] = source
    .filter(([collection]) => collection !== "control")
    .map((item) => {
      const [collection, key, value, revision] = item;
      if (collection !== "lease") return item;
      const lease = JSON.parse(value!) as LeaseRecord;
      return lease.releasedAt === undefined &&
        Date.parse(lease.expiresAt) > time
        ? [
            collection,
            key,
            canonicalJson({
              ...lease,
              releasedAt: new Date(time).toISOString(),
            }),
            revision,
          ]
        : item;
    });
  items.push(["control", "global", canonicalJson(control), undefined]);
  return items;
}

function activatedUsage(artifact: Artifact, body: string) {
  const logical = recount(
    activatedItems(artifact.sorted, body),
    [...artifact.members, JSON.parse(body)],
    artifact.buckets,
  );
  const transcriptPages = artifact.backup.pages.filter(({ id }) =>
    id.startsWith("transcript:"),
  ).length;
  return {
    ...logical,
    transcript: logical.transcript + Math.max(0, transcriptPages - 1),
  };
}

function validTranscriptFrames(target: number) {
  const key = "r1";
  const emptyCost = (sequence: number) =>
    bytes(encoded(record("", key, sequence), sequence));
  const logicalCost = (sequence: number, padding: number) =>
    emptyCost(sequence) + 2 * padding + Number(sequence !== 1);
  const maximumPadding = (sequence: number) =>
    Math.floor((store.PAGE_BYTES - 2 - emptyCost(sequence)) / 2);
  const estimate = Math.max(1, Math.floor(target / (store.PAGE_BYTES - 2)));
  for (const compressedNote of [false, true]) {
    for (
      let fullCount = Math.max(0, estimate - 4);
      fullCount <= estimate + 4;
      fullCount++
    ) {
      const full = Array.from({ length: fullCount }, (_, index) => {
        const sequence = index + 1;
        return {
          sequence,
          padding: maximumPadding(sequence),
        };
      });
      const variable = fullCount + 1;
      const end = fullCount + 2;
      const compressed = end + 1;
      let total = 2 + logicalCost(end, 0) + logicalCost(variable, 0);
      if (compressedNote) total += bytes({ sequence: compressed }) + 1;
      for (const frame of full)
        total += logicalCost(frame.sequence, frame.padding);
      const extra = target - total;
      if (
        extra < 0 ||
        extra % 2 !== 0 ||
        emptyCost(variable) + extra > store.PAGE_BYTES - 2
      )
        continue;
      return [
        ...full.map(({ sequence, padding }) =>
          record("x".repeat(padding), key, sequence),
        ),
        record("x".repeat(extra / 2), key, variable),
        record("", key, end),
        ...(compressedNote ? [note()] : []),
      ];
    }
  }
  throw new Error(`No valid transcript boundary for ${target}`);
}

const pageKinds = ["transcript", "snapshot", "directory"] as const;
const activationError: ForgeError = {
  code: "STORAGE_LIMIT_EXCEEDED",
  message: "The restored history is too large to activate",
  retry: "never",
};
const invalidRestore = wireError(400, {
  code: "RESTORE_INVALID_ROW",
  message: "Cloud v3 portable restore could not be verified",
  retry: "never",
});
const tableNames = ({ db }: Fixture) =>
  db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);

for (const kind of pageKinds) {
  test.each([-1, 0, 1])(
    "X1 " + kind + " activation at cap plus %i",
    async (delta) => {
      const activationEnv =
        kind === "directory"
          ? { FORGE_CLOUD_V3_TRANSCRIPT_PAGES: "64" }
          : undefined;
      const seed = capacityFixture(activationEnv);
      const component = capacityFixture(activationEnv);
      const target = capacityFixture(activationEnv);
      using _seed = seed.db;
      using _component = component.db;
      using _target = target.db;
      const ids = [
        "cf314cbb-07ca-46e8-b45b-fbec8a88e083",
        "1be06559-e694-4a85-b13e-8ab79702d19a",
      ] as const;
      let id = 0;
      const random = spyOn(crypto, "randomUUID").mockImplementation(
        () => ids[id++ % ids.length]!,
      );
      try {
        const seedActivation = activateComponent(
          seed,
          portableArtifact([]),
        ).body;
        const transcriptCap = store.transcriptAdmissionBytes(
          store.transcriptPagesFrom(component.env),
        );
        const wanted =
          (kind === "transcript"
            ? transcriptCap
            : kind === "directory"
              ? store.directoryAdmissionBytes(store.MINIMUM_SNAPSHOT_BUCKETS)
              : cap[kind]) + delta;
        let artifact: Artifact;
        if (kind === "transcript")
          artifact = transcriptBoundary(seedActivation, delta);
        else if (kind === "snapshot") {
          const hotBucket = 0;
          const claims: store.Frame[] = [];
          for (let subjectIndex = 1; claims.length < 16; subjectIndex++) {
            const subject = `work-${subjectIndex}`;
            if (
              bucketOrdinal(
                "lease",
                subject,
                store.MINIMUM_SNAPSHOT_BUCKETS,
              ) !== hotBucket
            )
              continue;
            const sessionHolder = {
              ...largeHolder,
              session: {
                ...largeHolder.session,
                id: largeHolder.session.id + Math.floor((subjectIndex - 1) / 4),
              },
            };
            const device = sessionHolder.session.device!;
            for (let suffix = 0; ; suffix++) {
              const rawId = `claim-${subject}-${suffix}`;
              const receipt = leaseId(device, rawId);
              if (
                bucketOrdinal(
                  "outcome",
                  receipt,
                  store.MINIMUM_SNAPSHOT_BUCKETS,
                ) === hotBucket &&
                bucketOrdinal(
                  "witness",
                  receipt,
                  store.MINIMUM_SNAPSHOT_BUCKETS,
                ) === hotBucket
              ) {
                claims.push(
                  leaseFrame(
                    "claim",
                    subject,
                    sessionHolder,
                    rawId,
                    now,
                    expiry,
                    1,
                    hour,
                  ),
                );
                break;
              }
            }
          }
          let hotKey = "";
          for (let index = 1000; ; index++) {
            const key = `r${index}`;
            if (
              bucketOrdinal("record", key, store.MINIMUM_SNAPSHOT_BUCKETS) ===
              hotBucket
            ) {
              hotKey = key;
              break;
            }
          }
          const hotKeys = [hotKey];
          const coldKeys: string[] = [];
          for (
            let index = 1001;
            hotKeys.length < 4 || coldKeys.length < 7;
            index++
          ) {
            const key = `r${index}`;
            const bucket = bucketOrdinal(
              "record",
              key,
              store.MINIMUM_SNAPSHOT_BUCKETS,
            );
            if (bucket === hotBucket) {
              if (key !== hotKey && hotKeys.length < 4) hotKeys.push(key);
            } else if (
              coldKeys.length < 7 &&
              coldKeys.every(
                (existing) =>
                  bucketOrdinal(
                    "record",
                    existing,
                    store.MINIMUM_SNAPSHOT_BUCKETS,
                  ) !== bucket,
              )
            )
              coldKeys.push(key);
          }
          const recordKeys = [...hotKeys, ...coldKeys].sort(
            (left, right) => Number(left.slice(1)) - Number(right.slice(1)),
          );
          const base = portableArtifact(
            [...claims, ...recordKeys.map((key) => record("", key))],
            store.MINIMUM_SNAPSHOT_BUCKETS,
          );
          const buckets = measureBuckets(
            base.sorted,
            store.MINIMUM_SNAPSHOT_BUCKETS,
          );
          const padding =
            wanted - activatedUsage(base, seedActivation).snapshot;
          const hotPadding =
            ordinaryBucketBytes + delta - buckets[hotBucket]!.snapshot;
          const coldPadding = padding - hotPadding;
          expect(hotPadding).toBeGreaterThanOrEqual(0);
          expect(coldPadding).toBeGreaterThanOrEqual(0);
          const paddingOf = new Map<string, number>();
          for (const [index, key] of hotKeys.entries())
            paddingOf.set(
              key,
              Math.floor(hotPadding / hotKeys.length) +
                Number(index < hotPadding % hotKeys.length),
            );
          for (const [index, key] of coldKeys.entries())
            paddingOf.set(
              key,
              Math.floor(coldPadding / coldKeys.length) +
                Number(index < coldPadding % coldKeys.length),
            );
          artifact = portableArtifact(
            [
              ...claims,
              ...recordKeys.map((key) =>
                record("x".repeat(paddingOf.get(key)!), key),
              ),
            ],
            store.MINIMUM_SNAPSHOT_BUCKETS,
          );
        } else {
          const control = directory(
            ["control", "global", "{}", undefined],
            store.MINIMUM_SNAPSHOT_BUCKETS,
          );
          artifact = portableArtifact(
            directoryFill(
              wanted - control,
              undefined,
              2 * store.MINIMUM_SNAPSHOT_BUCKETS,
              store.MINIMUM_SNAPSHOT_BUCKETS,
            ),
            store.MINIMUM_SNAPSHOT_BUCKETS,
          );
        }
        for (const { body } of artifact.backup.pages)
          expect(Buffer.byteLength(body)).toBeLessThanOrEqual(store.PAGE_BYTES);
        const candidate = activateComponent(component, artifact);
        const expected = activatedUsage(artifact, candidate.body);
        expect(candidate.image.usage).toEqual(expected);
        expect(expected[kind]).toBe(wanted);
        for (const other of pageKinds)
          if (other !== kind)
            expect(expected[other], other).toBeLessThanOrEqual(
              other === "transcript" ? transcriptCap : cap[other],
            );

        const tables = tableNames(target);
        const upload = portableUpload(
          target,
          artifact.backup,
          "forge-cloud-portable/5",
        );
        const finalPage = artifact.backup.pages.length - 1;
        for (let page = 0; page < finalPage; page++)
          expect(await upload(page)).toEqual({
            status: 200,
            body: { ok: true, value: { page, verified: false } },
          });
        const { kv } = target.snapshot();
        const effects = target.observeEffects();
        const last = await upload(finalPage);
        if (delta > 0) {
          expect(last).toEqual(wireError(503, activationError));
          expect(exited(last.body)).toBe(1);
          expect(tableNames(target)).not.toContain("cloud_v3_restore");
          expect(effects()).toMatchObject({
            alarmWrites: 0,
            sqlAndKvIntact: false,
          });
          expect(effects().sqlWriteAttempts).toBeGreaterThan(0);
          expect(tableNames(target)).toEqual([
            ...tables,
            "domain_cloud_pragma",
          ]);
          expect(target.snapshot().kv).toEqual(kv);
          expect(store.hasV3Root(dbOf(target))).toBe(false);
          expect(
            target.db
              .query(
                "SELECT name FROM sqlite_schema WHERE name IN ('cloud_v3_pages', 'cloud_v3_commits')",
              )
              .all(),
          ).toEqual([]);
          target.restart();
          const retryEffects = target.observeEffects();
          const retry = await upload(finalPage);
          expect(retry).toEqual(invalidRestore);
          expect(exited(retry.body)).toBe(1);
          expect(retryEffects()).toEqual(noWrites);
          expect(tableNames(target)).not.toContain("cloud_v3_restore");
          expect(target.snapshot().kv).toEqual(kv);
        } else {
          expect(last).toEqual({
            status: 200,
            body: { ok: true, value: { page: finalPage, verified: true } },
          });
          target.restart();
          expect(rowsOf(target)[0]!.body).toBe(candidate.body);
          const image = cold(target);
          expect(image.root).toEqual(candidate.image.root);
          expect(image.usage).toEqual(expected);
          assertUsage(target, image);
        }
      } finally {
        random.mockRestore();
      }
    },
    timeout,
  );
}

test(
  "X1 restore refuses activation that would overflow one snapshot bucket",
  async () => {
    const target = guardFixture(typedEnv);
    using _target = target.db;
    const controlBucket = store.bucketOf(
      "control",
      "global",
      store.DIRECTORY_PAGES,
    );
    const keys = [];
    for (let index = 1; keys.length < 12; index++) {
      const key = "r" + index;
      if (
        store.bucketOf("record", key, store.DIRECTORY_PAGES) === controlBucket
      )
        keys.push(key);
    }
    const records = keys.map((key) => ({
      key,
      revision: 1,
      value: { pad: "x".repeat(21_825) },
    }));
    const artifact = portableArtifact(
      [0, 4, 8].map((first) => {
        const batch = records.slice(first, first + 4);
        return {
          operation: "fixture.put",
          time: now,
          events: batch,
          changes: batch.map(({ key, revision, value }) => ({
            key,
            value: { revision, value },
          })),
        };
      }),
      store.DIRECTORY_PAGES,
    );
    const concentrated = artifact.backup.pages.find(
      ({ id }) => id === `snapshot:${controlBucket}`,
    )!;
    expect(Buffer.byteLength(concentrated.body)).toBeLessThanOrEqual(
      store.PAGE_BYTES,
    );
    expect(artifact.usage.snapshot).toBeLessThanOrEqual(
      store.bucketAdmissionBytes(store.BUCKET_FILL_BYTES),
    );
    const tables = tableNames(target);
    const { kv } = target.snapshot();
    const upload = portableUpload(
      target,
      artifact.backup,
      "forge-cloud-portable/5",
    );
    const finalPage = artifact.backup.pages.length - 1;
    for (let page = 0; page < finalPage; page++)
      expect((await upload(page)).status).toBe(200);
    const reply = await upload(finalPage);
    expect(reply).toEqual(
      wireError(413, {
        code: "RESTORE_TOO_LARGE",
        message: "The restored history is too large to activate",
        retry: "never",
      }),
    );
    expect(exited(reply.body)).toBe(1);
    expect(tableNames(target)).not.toContain("cloud_v3_restore");
    expect(tableNames(target)).toEqual([...tables, "domain_cloud_pragma"]);
    expect(target.snapshot().kv).toEqual(kv);
    expect(store.hasV3Root(dbOf(target))).toBe(false);
  },
  timeout,
);

test(
  "X1 more than sixteen imported leases keeps the existing restore refusal",
  async () => {
    const target = capacityFixture();
    using _target = target.db;
    const tables = tableNames(target);
    const { kv } = target.snapshot();
    const { backup } = portableArtifact(claimFrames(17));
    const upload = portableUpload(target, backup);
    expect((await upload(0)).status).toBe(200);
    expect((await upload(1)).status).toBe(200);
    const reply = await upload(2);
    expect(reply).toEqual(
      wireError(413, {
        code: "RESTORE_TOO_LARGE",
        message: "Too many imported leases for activation",
        retry: "never",
      }),
    );
    expect(exited(reply.body)).toBe(1);
    expect(tableNames(target)).not.toContain("cloud_v3_restore");
    expect(store.hasV3Root(dbOf(target))).toBe(false);
    expect(tableNames(target)).toEqual([...tables, "domain_cloud_pragma"]);
    expect(target.snapshot().kv).toEqual(kv);
  },
  timeout,
);

test(
  "X1 restore refuses twenty released leases plus seventeen live leases",
  async () => {
    const target = capacityFixture();
    using _target = target.db;
    const tables = tableNames(target);
    const { kv } = target.snapshot();
    const { backup } = portableArtifact(releasedAndLiveFrames(20, 17));
    const upload = portableUpload(target, backup, "forge-cloud-portable/5");
    const finalPage = backup.pages.length - 1;
    for (let page = 0; page < finalPage; page++)
      expect((await upload(page)).status).toBe(200);
    const reply = await upload(finalPage);
    expect(reply).toEqual(
      wireError(413, {
        code: "RESTORE_TOO_LARGE",
        message: "Too many imported leases for activation",
        retry: "never",
      }),
    );
    expect(exited(reply.body)).toBe(1);
    expect(tableNames(target)).not.toContain("cloud_v3_restore");
    expect(store.hasV3Root(dbOf(target))).toBe(false);
    expect(tableNames(target)).toEqual([...tables, "domain_cloud_pragma"]);
    expect(target.snapshot().kv).toEqual(kv);
  },
  timeout,
);

test(
  "X1 recovery fold refuses twenty released leases plus seventeen live leases at activation",
  () => {
    const component = capacityFixture();
    const f = capacityFixture();
    using _component = component.db;
    using _db = f.db;
    const history = releasedAndLiveFrames(20, 17);
    const seedHistory = Array.from({ length: history.length }, (_, index) =>
      record("", "r1", index + 1),
    );
    const seed = activateComponent(component, portableArtifact(seedHistory));
    const activationFrame = JSON.parse(seed.body) as unknown;
    const rows = history.map((frame, index) => encoded(frame, index + 1));
    expect(
      caught(() =>
        store.foldTranscript(
          dbOf(f),
          [...rows, activationFrame],
          "archived",
          Project.admitLeaseRequest,
        ),
      ),
    ).toEqual({
      code: "UNAVAILABLE",
      message: "Cloud v3 root is unavailable",
      retry: "never",
    });
  },
  timeout,
);

function transcriptBoundary(activation: string, delta: number) {
  const wanted = cap.transcript + delta;
  const activationCost = Buffer.byteLength(activation) + 1;
  let pageOverhead = 0;
  for (;;) {
    const target = wanted - activationCost - pageOverhead;
    const artifact = portableArtifact(validTranscriptFrames(target));
    const pages = artifact.backup.pages.filter(({ id }) =>
      id.startsWith("transcript:"),
    ).length;
    expect(artifact.usage.transcript).toBe(target);
    if (pages - 1 === pageOverhead) return artifact;
    pageOverhead = pages - 1;
  }
}

test.each(["different", "same"] as const)(
  "v3 restore retries the %s artifact after an over-capacity refusal",
  async (retry) => {
    const seed = capacityFixture();
    const target = capacityFixture();
    using _seed = seed.db;
    using _target = target.db;
    const ids = [
      "cf314cbb-07ca-46e8-b45b-fbec8a88e083",
      "1be06559-e694-4a85-b13e-8ab79702d19a",
    ] as const;
    let id = 0;
    const random = spyOn(crypto, "randomUUID").mockImplementation(
      () => ids[id++ % ids.length]!,
    );
    try {
      const activation = activateComponent(seed, portableArtifact([])).body;
      const excess = transcriptBoundary(activation, 1);
      expect(activatedUsage(excess, activation).transcript).toBe(
        cap.transcript + 1,
      );
      const upload = portableUpload(
        target,
        excess.backup,
        "forge-cloud-portable/5",
      );
      const staged = (page: number) => ({
        status: 200,
        body: { ok: true, value: { page, verified: false } },
      });
      const excessFinal = excess.backup.pages.length - 1;
      for (let page = 0; page < excessFinal; page++)
        expect(await upload(page)).toEqual(staged(page));
      id = 0;
      const refusal = await upload(excessFinal);
      expect(refusal).toEqual(wireError(503, activationError));
      expect(exited(refusal.body)).toBe(1);

      if (retry === "same") {
        const effects = target.observeEffects();
        const finalOnly = await upload(excessFinal);
        expect(finalOnly).toEqual(invalidRestore);
        expect(exited(finalOnly.body)).toBe(1);
        expect(effects()).toEqual(noWrites);
        expect(store.hasV3Root(dbOf(target))).toBe(false);
        for (let page = 0; page < excessFinal; page++)
          expect(await upload(page)).toEqual(staged(page));
        id = 0;
        expect(await upload(excessFinal)).toEqual(refusal);
        expect(tableNames(target)).not.toContain("cloud_v3_restore");
        expect(store.hasV3Root(dbOf(target))).toBe(false);
      } else {
        const component = capacityFixture();
        using _component = component.db;
        const exact = transcriptBoundary(activation, 0);
        id = 0;
        const candidate = activateComponent(component, exact).image;
        expect(candidate.usage.transcript).toBe(cap.transcript);
        const replace = portableUpload(
          target,
          exact.backup,
          "forge-cloud-portable/5",
        );
        const exactFinal = exact.backup.pages.length - 1;
        for (let page = 0; page < exactFinal; page++)
          expect(await replace(page)).toEqual(staged(page));
        id = 0;
        expect(await replace(exactFinal)).toEqual({
          status: 200,
          body: { ok: true, value: { page: exactFinal, verified: true } },
        });
        const { load: _load, ...image } = cold(target);
        const { load: _candidateLoad, ...expected } = candidate;
        expect(image).toEqual(expected);
      }
    } finally {
      random.mockRestore();
    }
  },
  timeout,
);

test(
  "X2 a capacity-filled eligible source can restore with room for promotion and resume",
  async () => {
    const source = capacityFixture();
    const target = capacityFixture();
    using _source = source.db;
    using _target = target.db;
    const { image, leases } = await leaseSource(source);
    assertBoundary(projection(source, image), "transcript", 0);
    refuseFrames(source, image, [note()]);
    const covered = await drain(source);
    expect(
      guarded(projection(source, covered).items.values(), now)
        .map(({ subject }) => subject)
        .sort(),
    ).toEqual(leases.map(({ subject }) => subject).sort());
    const restored = await restore(target, portableOf(source));
    for (const kind of pageKinds)
      expect(restored.usage[kind] + remaining[kind], kind).toBeLessThanOrEqual(
        cap[kind],
      );
    for (const { subject } of leases)
      expect(
        store.readV3Value(dbOf(target), restored, "lease", subject)?.releasedAt,
      ).toBe(new Date(now).toISOString());
    expect(restored.head).toBe(covered.head + 1);
  },
  timeout,
);

for (const pageBacked of [false, true]) {
  const mode = pageBacked ? "page-backed" : "in-memory";
  test.each([0, 1])(
    "Overlay " + mode + " record replacement with second-prefix excess %i",
    async (delta) => {
      const f = capacityFixture();
      using _db = f.db;
      let image = await provision(f);
      cycles(f, image);
      write(f, image, [
        record("old"),
        record("deleted", "r2"),
        remove("r2", 2),
      ]);
      if (pageBacked) image = await drain(f);
      expect(image.entries.record.get("r1")).toMatchObject(
        pageBacked
          ? {
              page: `snapshot:${bucketOrdinal(
                "record",
                "r1",
                store.bucketCountOf(image.root),
              )}`,
              revision: 1,
            }
          : { value: "old", revision: 1 },
      );
      expect(image.entries.record.get("r2")).toEqual({
        revision: 2,
        deleted: true,
      });
      expect(image.entries.record.get("r3")).toBeUndefined();
      const state = projection(f, image);
      const first = record("x".repeat(500), "r1", 2);
      const prefix = advance(state, first);
      const probe = put(
        { key: "r1", revision: 3, value: "" },
        { key: "r3", revision: 1, value: true },
      );
      const padding =
        writeRoom(advance(prefix, probe), probe, "snapshot") + delta;
      expect(padding).toBeGreaterThanOrEqual(0);
      const second = put(
        {
          key: "r1",
          revision: 3,
          value: "y".repeat(padding),
        },
        { key: "r3", revision: 1, value: true },
      );
      const end = advance(prefix, second);
      expect(room(prefix).snapshot).toBeGreaterThan(0);
      for (const dim of dimensions)
        expect(room(prefix)[dim], dim).toBeGreaterThanOrEqual(0);
      assertWriteBoundary(end, second, "snapshot", 0 - delta);
      if (delta) refuseFrames(f, image, [first, second]);
      else {
        write(f, image, [first, second]);
        expect(image.usage).toMatchObject({ snapshot: measure(end).snapshot });
        assertUsage(f, image);
        expect(viewImage(f)).toEqual(store.viewV3(image));
        expect(cold(f).entries.record.get("r2")).toEqual({
          revision: 2,
          deleted: true,
        });
      }
    },
    timeout,
  );
}

test(
  "Overlay a renew and a release use the successive values of the same lease slot",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    let image = await provision(f);
    const lease = useLease(f, image, "claim", "work-1", "claim");
    image = await drain(f);
    const renew = leaseFrame(
      "renew",
      lease.subject,
      longer,
      "renew",
      now,
      expiry,
      1,
      hour,
      lease,
    );
    const release = leaseFrame(
      "release",
      lease.subject,
      longer,
      "release",
      now,
      expiry,
      1,
      null,
      renew.lease,
    );
    const afterFiller = advance(projection(f, image), note());
    const used = add(
      room(afterFiller),
      negate(room(advance(afterFiller, renew))),
    );
    fillTranscript(
      f,
      image,
      used.transcript + releaseBudget(lease).transcript + 20,
    );
    let prefix = projection(f, image);
    for (const frame of [renew, release]) {
      prefix = advance(prefix, frame);
      for (const dim of dimensions)
        expect(room(prefix)[dim], dim).toBeGreaterThanOrEqual(0);
    }
    write(f, image, [renew, release], false);
    assertUsage(f, image);
    expect(viewImage(f)).toEqual(store.viewV3(image));
  },
  timeout,
);

test(
  "Clock reuse of expired reserve can later hit the hard bound after rollback",
  async () => {
    const f = capacityFixture();
    using _db = f.db;
    const image = await provision(f);
    const claims = claimFrames(9, largeHolder);
    write(f, image, claims, false);
    const spent = now + hour + 1;
    setSystemTime(spent);
    fillTranscript(f, image, 0, spent);
    const beforeRollback = projection(f, image);
    expect(guarded(beforeRollback.items.values(), spent)).toEqual([]);
    expect(room(beforeRollback, spent).transcript).toBe(0);
    expect(guarded(beforeRollback.items.values(), now)).toHaveLength(9);
    expect(room(beforeRollback, now).transcript).toBeLessThan(0);
    setSystemTime(now);
    let state = beforeRollback;
    let blocked: store.Frame | undefined;
    for (const { lease } of claims) {
      const actual = lease!;
      const release = leaseFrame(
        "release",
        actual.subject,
        actual.holder,
        "rollback-" + actual.subject,
        now,
        expiry,
        1,
        null,
        actual,
      );
      const candidate = advance(state, release);
      if (measure(candidate).transcript > cap.transcript) {
        blocked = release;
        break;
      }
      expect(room(candidate, now).transcript).toBeGreaterThanOrEqual(
        room(state, now).transcript,
      );
      write(f, image, [release], false);
      state = candidate;
    }
    expect(image.head).toBeGreaterThan(beforeRollback.head);
    expect(blocked).toBeDefined();
    expect(
      room(advance(state, blocked!), now).transcript,
    ).toBeGreaterThanOrEqual(room(state, now).transcript);
    refuseFrames(f, image, [blocked!], false);
  },
  timeout,
);

test(
  "C1 probe read, view and byte-for-byte typed replay stay read-only at zero room",
  async () => {
    const f = capacityFixture(typedEnv);
    using _db = f.db;
    await provision(f);
    const send = () =>
      f.sendText(probe + "/command", calls.create.call, headers());
    const first = await send();
    expectTypedReply(first, calls.create.expected);
    const image = cold(f);
    fillTranscript(f, image, 0);
    const before = store.viewV3(image);
    const effects = f.observeEffects();
    for (const restart of [false, true]) {
      if (restart) f.restart();
      expect(await f.send(probe)).toEqual({
        status: 200,
        body: { ok: true, value: before },
      });
      expect(await send()).toEqual(first);
      expect(effects()).toEqual(noWrites);
    }
  },
  timeout,
);

type HolderProfile = (typeof holderProfiles)[number][0];
type MatrixCase = {
  holderProfile: HolderProfile;
  holderBytes: number;
  holderCounts: Partial<Record<HolderProfile, number>>;
  sourceGuardedLeases: number;
};

const matrixFixture = (id = "a") =>
  capacityFixture(typedEnv, { id: id.repeat(64) });
const packedDirectory = (f: Fixture) =>
  [...pagesOf(f)]
    .filter(([id]) => id.startsWith("directory:"))
    .reduce((total, [, body]) => total + Buffer.byteLength(body), 0);

function packedOverlayBytes(items: readonly Item[], buckets = 1) {
  return [...pack(items, buckets)]
    .filter(([id]) => id.startsWith("directory:"))
    .reduce((total, [, body]) => total + Buffer.byteLength(body), 0);
}

function byteRow(
  kind: string,
  profile: HolderProfile | null,
  before: Usage,
  after: Usage,
  body: string,
  member: unknown,
  packed: {
    before: number;
    after: number;
    method: "stored-pages" | "overlay-pack";
  },
) {
  const archivedElementBytes = bytes(member);
  const transcriptContributionBytes =
    archivedElementBytes + Number(before.transcript > 2);
  const packedDirectoryBytes = packed.after;
  expect(after.transcript - before.transcript, kind).toBe(
    transcriptContributionBytes,
  );
  expect(packedDirectoryBytes, kind).toBeLessThanOrEqual(after.directory);
  return {
    kind,
    method: packed.method,
    holderIndependent: profile === null,
    holderProfile: profile,
    rawBodyBytes: Buffer.byteLength(body),
    archivedElementBytes,
    transcriptContributionBytes,
    snapshotDeltaBytes: after.snapshot - before.snapshot,
    conservativeDirectoryDeltaBytes: after.directory - before.directory,
    packedDirectoryBytes,
    packedDirectoryDeltaBytes: packedDirectoryBytes - packed.before,
  };
}

const { byteMatrix, reserveMatrix } = capacityMatrices;

function readMatrixFrame(
  f: Fixture,
  head: number,
  operation: string,
  result: unknown,
  time = now,
) {
  const rows = rowsOf(f, head);
  expect(rows, `${operation}: ${JSON.stringify(result)}`).toHaveLength(1);
  const { body, sequence } = rows[0]!;
  const frame = JSON.parse(body) as Body;
  expect(sequence).toBe(head + 1);
  expect(frame).toMatchObject({ operation, time, sequence });
  expect(body).toBe(canonicalJson(frame));
  return { body, frame };
}

async function measureFrame(
  f: Fixture,
  profile: HolderProfile | null,
  kind: string,
  operation: string,
  status: string,
  invoke: () => Promise<unknown> | void,
) {
  const before = projection(f, cold(f));
  const priorDirectory = packedDirectory(f);
  const time = Date.now();
  const result = await invoke();
  const { body, frame } = readMatrixFrame(
    f,
    before.head,
    operation,
    result,
    time,
  );
  expect(frame.outcome?.status, kind).toBe(status);
  const expected = advance(before, frame);
  const image = await drain(f);
  const members = membersOf(f);
  expect(members).toEqual(expected.members);
  const usage = recount(
    [...expected.items.values()],
    members,
    store.bucketCountOf(image.root),
  );
  expect(image.usage).toEqual(usage);
  const packedItems = [...projection(f, image).items.values()];
  const directoryPage = packedDirectory(f);
  expect(directoryPage, kind).toBe(
    packedOverlayBytes(packedItems, store.bucketCountOf(image.root)),
  );
  expect(
    [...pagesOf(f)]
      .filter(([id]) => id.startsWith("snapshot:"))
      .reduce((total, [, body]) => total + Buffer.byteLength(body), 0),
    kind,
  ).toBe(usage.snapshot);
  byteMatrix.push(
    byteRow(kind, profile, measure(before), usage, body, members.at(-1), {
      before: priorDirectory,
      after: directoryPage,
      method: "stored-pages",
    }),
  );
  return frame;
}

test.each(holderProfiles)(
  "5d B1 CONTROL measures typed and raw lease frames with %s",
  async (profile, leaseHolder) => {
    const f = matrixFixture();
    using _db = f.db;
    await provision(f);
    if (profile === "ASCII") {
      for (const [kind, call, status] of [
        ["create success", calls.create.call, "ok"],
        ["create input refusal", invalidCall, "INPUT_INVALID"],
      ] as const)
        await measureFrame(f, null, kind, call.op, status, () =>
          typed(f, call),
        );
    } else {
      expect((await typed(f, calls.create.call)).status).toBe(200);
      await drain(f);
    }

    const { actor, session } = leaseHolder;
    const measureHolderFrame = measureFrame.bind(null, f, profile);
    const subject = "work-100";
    let prior: LeaseRecord | undefined;
    for (const [kind, route, id, status] of [
      ["raw lease claim", "claim", "raw-claim", "ok"],
      ["lease refusal", "claim", "raw-held", "LEASE_HELD"],
      ["raw lease renew", "renew", "raw-renew", "ok"],
      ["raw lease release", "release", "raw-release", "ok"],
    ] as const) {
      if (route === "renew") setSystemTime(now + hour / 2 + 1);
      const frame = await measureHolderFrame(
        kind,
        "lease." + route,
        status,
        () => sendLease(f, route, subject, id, leaseHolder),
      );
      if (route === "renew") setSystemTime(now);
      if (kind === "raw lease claim")
        expect(frame.lease?.holder).toEqual(leaseHolder);
      if (route === "renew") prior = frame.lease;
      if (route === "release") expectReleaseFits(prior!, frame);
    }

    const revokedSubject = "work-101";
    const revokedLease = useLease(
      f,
      cold(f),
      "claim",
      revokedSubject,
      "revoke-claim",
      leaseHolder,
    );
    await drain(f);
    const revoke = await measureHolderFrame(
      "revoke-shaped lease release",
      "lease.release",
      "ok",
      () => {
        const token = {
          id: "0".repeat(32),
          hash: "0".repeat(64),
          device: session.device ?? owner,
          session: session.id,
          agent: session.agent ?? null,
          harness: session.harness ?? null,
          expiresAt: expiry,
          revokedAt: null,
          approver: null,
        };
        expect(
          store.revokeV3Leases(dbOf(f), f.seal(), cold(f), token, now),
        ).toEqual([revokedSubject]);
        f.restart();
      },
    );
    expectReleaseFits(revokedLease, revoke);

    for (const [kind, call, status] of [
      ["claim success", calls.claim.call, "ok"],
      ["update success", calls.update.call, "ok"],
      [
        "update state refusal",
        calls.revisionConflict.call,
        "REVISION_CONFLICT",
      ],
      [
        "claim state refusal",
        { ...calls.claim.call, requestId: "held" },
        "LEASE_HELD",
      ],
    ] as const) {
      const input = { ...call, context: { ...call.context, actor, session } };
      const frame = await measureHolderFrame(kind, call.op, status, () =>
        f.send(probe + "/command", input, headers(session.device)),
      );
      if (kind === "claim success")
        expect(frame.lease?.holder).toEqual(leaseHolder);
    }
  },
  timeout,
);

function expectReleaseFits(lease: LeaseRecord, ...frames: Body[]) {
  const budget = releaseBudget(lease);
  expect(store.releaseBudget(lease)).toEqual(budget);
  for (const frame of frames) {
    const cost = releaseCost(lease, frame, frame.sequence);
    for (const dim of dimensions)
      expect(cost[dim], dim).toBeLessThanOrEqual(budget[dim]);
  }
  return budget;
}

function checkedReleaseBudget(lease: LeaseRecord) {
  const { subject, holder, generation, expiresAt } = lease;
  const release = leaseFrame.bind(null, "release", subject, holder);
  const requests = [
    ["release", expiry],
    ["revoke/token/" + subject, Date.parse(expiresAt)],
  ] as const;
  const frames = requests.map(([id, retryUntil]) => {
    const frame = release(id, now, retryUntil, generation, null, lease);
    return encoded(frame, Number.MAX_SAFE_INTEGER);
  });
  return expectReleaseFits(lease, ...frames);
}

function reserveRow(
  info: MatrixCase,
  phase: "ordinary" | "activated",
  leases: LeaseRecord[],
  retainedLeaseEntries: number,
  admitted = true,
) {
  const fixed = phase === "ordinary" ? ordinary : remaining;
  const reserveFor = admitted ? checkedReleaseBudget : releaseBudget;
  const releaseBudgets = leases.map(reserveFor).reduce(add, empty);
  return {
    ...info,
    phase,
    admitted,
    guardedLeases: leases.length,
    retainedLeaseEntries,
    fixed,
    releaseBudgets,
    reserve: add(fixed, releaseBudgets),
  };
}

function captureReserve(
  info: MatrixCase,
  f: Fixture,
  image: Image,
  phase: "ordinary" | "activated",
) {
  const state = projection(f, image);
  const leases = guarded(state.items.values(), now);
  expect(leases).toHaveLength(
    phase === "ordinary" ? info.sourceGuardedLeases : 0,
  );
  expect(Boolean(image.root.activationDigest)).toBe(phase === "activated");
  const used = measure(state);
  const row = reserveRow(info, phase, leases, used.leases);
  for (const dimension of dimensions)
    expect(
      used[dimension] + row.reserve[dimension],
      dimension,
    ).toBeLessThanOrEqual(cap[dimension]);
  reserveMatrix.push(row);
  return leases;
}

function assertActivatedProjection(
  target: Fixture,
  image: Image,
  before: Projection,
) {
  const { body, frame } = readMatrixFrame(
    target,
    before.head,
    "restore.activate",
    undefined,
  );
  expect(frame.sequence).toBe(image.head);
  const slots = activatedItems([...before.items.values()], body);
  const logical = recount(
    slots,
    [...before.members, frame],
    store.bucketCountOf(image.root),
  );
  const transcriptPages = [...pagesOf(target).keys()].filter((id) =>
    id.startsWith("transcript:"),
  ).length;
  const after = {
    ...logical,
    transcript: logical.transcript + Math.max(0, transcriptPages - 1),
  };
  expect(image.usage).toEqual(after);
  const entries = slots.map<[string, Item]>((item) => [
    itemKey(item[0], item[1]),
    item,
  ]);
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  expect([...projection(target, image).items]).toEqual(entries);
  return { body, frame, after, entries };
}

function captureActivation(
  source: Fixture,
  target: Fixture,
  image: Image,
  info: MatrixCase,
) {
  const before = projection(source, cold(source));
  const { body, frame, after, entries } = assertActivatedProjection(
    target,
    image,
    before,
  );
  const priorDirectory = packedDirectory(source);
  expect(packedDirectory(target)).toBe(priorDirectory);
  const count = info.sourceGuardedLeases;
  for (const [method, directoryPage] of [
    ["stored-pages", packedDirectory(target)],
    [
      "overlay-pack",
      packedOverlayBytes(
        entries.map(([, item]) => item),
        store.bucketCountOf(image.root),
      ),
    ],
  ] as const)
    byteMatrix.push({
      ...byteRow(
        "restore activation",
        count === 0 ? null : info.holderProfile,
        measure(before),
        after,
        body,
        frame,
        { before: priorDirectory, after: directoryPage, method },
      ),
      sourceGuardedLeases: count,
      holderCounts: info.holderCounts,
      retainedLeaseEntries: image.entries.lease.size,
    });
}

test.each(holderProfiles)(
  "5d B2 measures both reserve phases with %s",
  async (profile, leaseHolder) => {
    expect(directory(["control", "global", "null", undefined])).toBe(
      activation.directory,
    );
    expect(ordinary).toEqual({
      transcript: 13313,
      snapshot: 10928,
      directory: 1711,
      rows: 4,
      raw: 13312,
      leases: 0,
    });
    expect(remaining).toEqual({
      transcript: 7168,
      snapshot: 4096,
      directory: 1024,
      rows: 2,
      raw: 7168,
      leases: 0,
    });
    let nextUuid = 0;
    const random = spyOn(crypto, "randomUUID").mockImplementation(
      () => `00000000-0000-4000-8000-${String(++nextUuid).padStart(12, "0")}`,
    );
    try {
      const holderBytes = bytes(leaseHolder);
      expect(holderBytes).toBeLessThanOrEqual(8192);
      for (const count of [0, 1, 16]) {
        const source = matrixFixture();
        const target = matrixFixture("b");
        using _source = source.db;
        using _target = target.db;
        const image = await provision(source);
        const lease = useLease.bind(null, source, image);
        const mixed = count === 16 && profile === "maximum escaped labels";
        const holderCounts: MatrixCase["holderCounts"] = {
          [profile]: mixed ? 1 : count,
        };
        if (mixed) holderCounts.ASCII = 15;
        if (count < 16) {
          for (const [route, subject, id, time] of [
            ["claim", "work-190", "expired", now - 2 * hour],
            ["claim", "work-191", "retained", now],
            ["release", "work-191", "released", now],
          ] as const)
            lease(route, subject, id, holder, hour, time);
        }
        const startHead = image.head;
        for (let index = 0; index < count; index++) {
          const subject = "work-" + (100 + index);
          const sample =
            mixed && index > 0 ? holderProfiles[0][1] : leaseHolder;
          lease("claim", subject, "claim-" + subject, sample);
        }
        expect(image.head).toBe(startHead + count);
        expect(rowsOf(source, startHead, image.head)).toHaveLength(count);
        const info = {
          holderProfile: profile,
          holderBytes,
          holderCounts,
          sourceGuardedLeases: count,
        };
        expect(image.entries.lease.size).toBe(count + (count < 16 ? 2 : 0));
        assertUsage(source, image);
        const leases = captureReserve(info, source, image, "ordinary");
        await drain(source);
        const activated = await restore(target, portableOf(source));
        expect(activated.entries.lease.size).toBe(image.entries.lease.size);
        captureReserve(info, target, activated, "activated");
        if (count > 0 || profile === "ASCII")
          captureActivation(source, target, activated, info);
        const full = cold(source);
        if (mixed) fillTranscript(source, full, 0);
        const expected = reserve(projection(source, full).items.values(), now);
        const db = dbOf(source);
        const observation = store.observeV3Work(db);
        store.inheritV3Work(full, db);
        if (mixed) {
          const effects = source.observeEffects();
          expect(
            caught(() => store.append(db, source.seal(), full, [note()])),
          ).toEqual(refusalOf(source, full, [note()]));
          expect(effects()).toEqual(noWrites);
        } else {
          const probe = record(
            "B2 ordinary reserve probe",
            `r${full.recordFloor + 1}`,
          );
          write(source, full, [probe], false);
        }
        const counts = observation.snapshot();
        for (const dim of dimensions)
          expect(
            counts[`reserve.before.${dim}`],
            `B2 ordinary reserve parity ${dim}`,
          ).toBe(expected[dim]);
        if (mixed) {
          const homogeneous = { ...info, holderCounts: { [profile]: count } };
          const projected = leases.map((lease) => ({
            ...lease,
            holder: leaseHolder,
          }));
          reserveMatrix.push(
            reserveRow(homogeneous, "ordinary", projected, count, false),
            reserveRow(homogeneous, "activated", [], count, false),
          );
        }
      }
    } finally {
      random.mockRestore();
    }
  },
  timeout,
);
