import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  canonicalJsonStats,
  digestBytes,
  digestValue,
  digestValues,
  isObject,
  matchesCanonicalJson,
} from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { recordNumber } from "./v3-record-transitions.ts";
import { type DurableStorage, TABLE_PROBE } from "./store.ts";
import {
  archive,
  BUCKET_FILL_BYTES,
  bucketCountOf,
  bucketOf,
  COLLECTIONS,
  COMMITS,
  createBoundedBufferLookup,
  directoryEntry,
  DIRECTORY_PAGES,
  directoryAdmissionBytes,
  countWork,
  entryDigest,
  foldTranscriptPages,
  inheritV3Work,
  MANIFEST_BYTES,
  MINIMUM_SNAPSHOT_BUCKETS,
  type PageBufferLookup,
  PAGE_BYTES,
  PAGES,
  PAGE_SCHEMA,
  readSealedRoot,
  recoverV3,
  recomputeV3ProjectionUsage,
  releaseV3ImageMemory,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  transcriptPageFrames,
  ROOT,
  TAIL_ROWS,
  advancePortableBacking,
  admissionReserve,
  type Discovery,
  type PortableBackingPages,
  type Usage,
  type V3Image,
  type VerifiedDirectories,
} from "./v3-store.ts";
import { BOUNDED_MAC, type Seal, signRoot, verifyRow } from "./v3-seal.ts";

const STAGE = "cloud_v3_checkpoint";
const STAGED = "cloud_v3_checkpoint_pages";
const RETIRED = "cloud_v3_retired_pages";
export { PAGE_BYTES };
const TURN_ROWS = 64;
const TURN_MAX_NON_TAIL_ROWS = 39;
const TURN_TAIL_ROWS = Math.floor((TURN_ROWS - TURN_MAX_NON_TAIL_ROWS) / 2);
const TURN_TAIL_BYTES = 512 * 1024;
const activeStages = new WeakSet<DurableStorage>();

const unverified = () =>
  new ForgeFailure({
    code: "UNAVAILABLE",
    message: "Cloud v3 checkpoint cannot be verified within one turn",
    retry: "never",
  });

function requireCheckpoint(condition: unknown): asserts condition {
  if (!condition) throw unverified();
}

const isVerifiedPageMap = (
  pages: VerifiedDirectories | undefined,
): pages is ReadonlyMap<string, string> => pages instanceof Map;

const isVerifiedPageSet = (
  pages: VerifiedDirectories | undefined,
): pages is ReadonlySet<string> => pages instanceof Set;

const verifiedPageBody = (
  pages: VerifiedDirectories | undefined,
  id: string,
): string | undefined => (isVerifiedPageMap(pages) ? pages.get(id) : undefined);

const hasVerifiedPage = (
  pages: VerifiedDirectories | undefined,
  id: string,
): boolean =>
  isVerifiedPageSet(pages)
    ? pages.has(id)
    : isVerifiedPageMap(pages) && pages.get(id) !== undefined;

export function checkpointPrefixLength(lengths: readonly number[]): number {
  let count = 0;
  let remaining = TURN_TAIL_BYTES;
  for (const bytes of lengths) {
    if (count === TURN_TAIL_ROWS || bytes > remaining) break;
    remaining -= bytes;
    count++;
  }
  return count;
}

type Item = readonly [
  string,
  string,
  string | null,
  number | undefined,
  string?,
];

export function inventory(
  image: V3Image,
  pages: PageBufferLookup,
  collections: readonly (typeof COLLECTIONS)[number][] = COLLECTIONS,
): Item[] {
  countWork(image, "passes.inventory");
  const buckets = Math.max(1, image.bucketUsage.length);
  const items = collections.flatMap((collection) => {
    const produce = (key: string): Item => {
      countWork(image, "visits.inventory");
      const slot = image.entries[collection].get(key)!;
      const item = (body: string | null): Item =>
        slot.updatedAt === undefined
          ? [collection, key, body, slot.revision]
          : [collection, key, body, slot.revision, slot.updatedAt];
      if ("deleted" in slot) return item(null);
      if ("value" in slot) return item(canonicalJson(slot.value));
      if (!("page" in slot)) {
        const loaded = image.load(collection, key);
        requireCheckpoint(loaded !== undefined);
        return item(canonicalJson(loaded));
      }
      const data = pages
        .get(slot.page)
        ?.subarray(slot.offset, slot.offset + slot.length);
      requireCheckpoint(
        data?.length === slot.length && digestBytes(data) === slot.digest,
      );
      const body = data.toString("utf8");
      requireCheckpoint(digestBytes(body) === slot.digest);
      return item(body);
    };
    const keys = [...image.entries[collection].keys()];
    const byKey = new Map(
      keys
        .map((key) => [bucketOf(collection, key, buckets), key] as const)
        .sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
        .map((pair): [string, Item] => [pair[1], produce(pair[1])]),
    );
    return keys.sort().map((key) => byKey.get(key)!);
  });
  inheritV3Work(items, image);
  return items;
}

export function storedPages(db: SqlDatabase, table: string) {
  const rows = db.all(
    `SELECT id, CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${table} ORDER BY id LIMIT ${ROSTER_PAGES + 1}`,
  );
  requireCheckpoint(rows.length <= ROSTER_PAGES);
  return new Map(
    rows.map(({ id, body }) => {
      requireCheckpoint(typeof id === "string" && typeof body === "string");
      return [id, body];
    }),
  );
}

function grouped(items: readonly Item[], buckets: number) {
  const groups = Array.from({ length: buckets }, () => [] as Item[]);
  for (const item of items) {
    const ordinal = bucketOf(
      item[0] as (typeof COLLECTIONS)[number],
      item[1],
      buckets,
    );
    groups[ordinal]!.push(item);
  }
  return groups;
}

function sufficientBuckets(
  items: readonly Item[],
  pages: ReadonlyMap<string, string>,
  buckets: number,
  bucketFillBytes: number,
  usage: Usage,
  reserve: Usage,
): boolean {
  const groups = grouped(items, buckets);
  for (const [id, body] of pages) {
    const bytes = Buffer.byteLength(body);
    if (bytes > PAGE_BYTES) return false;
    if (bytes <= bucketFillBytes) continue;
    const snapshotOrdinal = ordinalOf(id, "snapshot");
    if (snapshotOrdinal !== undefined) {
      const group = groups[snapshotOrdinal];
      if (
        group === undefined ||
        group.filter((item) => item[2] !== null).length > 1
      )
        return false;
      continue;
    }
    const directoryOrdinal = ordinalOf(id, "directory");
    if (directoryOrdinal === undefined) return false;
    const directoryGroup = groups[directoryOrdinal];
    if (directoryGroup === undefined || directoryGroup.length > 1) return false;
  }
  if (usage.snapshot > buckets * bucketFillBytes) return false;
  const admissionBuckets = Math.max(MINIMUM_SNAPSHOT_BUCKETS, buckets);
  if (usage.snapshot + reserve.snapshot > admissionBuckets * bucketFillBytes)
    return false;
  if (usage.directory + reserve.directory > directoryAdmissionBytes(buckets))
    return false;
  return true;
}

function ordinalOf(id: string, kind: string) {
  const prefix = `${kind}:`;
  if (!id.startsWith(prefix)) return undefined;
  const suffix = id.slice(prefix.length);
  if (!/^(0|[1-9][0-9]*)$/.test(suffix)) return undefined;
  const ordinal = Number(suffix);
  return Number.isSafeInteger(ordinal) ? ordinal : undefined;
}

function ordinals(pages: ReadonlyMap<string, string>, kind: string) {
  const found = [...pages.keys()]
    .map((id) => ordinalOf(id, kind))
    .filter((ordinal) => ordinal !== undefined)
    .sort((a, b) => a - b);
  requireCheckpoint(
    found.length > 0 && found.every((ordinal, index) => ordinal === index),
  );
  return found;
}

function bucketCount(pages: ReadonlyMap<string, string>) {
  const directories = ordinals(pages, "directory");
  const snapshots = ordinals(pages, "snapshot");
  requireCheckpoint(
    directories.length <= DIRECTORY_PAGES &&
      (directories.length & (directories.length - 1)) === 0 &&
      directories.length === snapshots.length,
  );
  return directories.length;
}

export function pack(items: readonly Item[], buckets = 1) {
  const packed = new Map<string, string>();
  for (const [ordinal, group] of grouped(items, buckets).entries()) {
    let offset = 0;
    const snapshot: string[] = [];
    const page = `snapshot:${ordinal}`;
    const directory = group.map(
      ([collection, key, body, revision, updatedAt]) => {
        const metadata = {
          ...(revision === undefined ? {} : { revision }),
          ...(updatedAt === undefined ? {} : { updatedAt }),
        };
        if (body === null)
          return { collection, key, ...metadata, deleted: true };
        const length = Buffer.byteLength(body);
        const entry = {
          collection,
          key,
          ...metadata,
          page,
          offset,
          length,
          digest: digestBytes(body),
        };
        offset += length;
        snapshot.push(body);
        return entry;
      },
    );
    packed.set(`directory:${ordinal}`, canonicalJson(directory));
    packed.set(page, snapshot.join(""));
  }
  return packed;
}

type TranscriptMeta = {
  id: string;
  ordinal: number;
  count: number;
  bytes: number;
  hash: string;
};

function transcriptMeta(body: string, ordinal: number): TranscriptMeta {
  const frames = transcriptPageFrames(body);
  return {
    id: `transcript:${ordinal}`,
    ordinal,
    count: frames.length,
    bytes: Buffer.byteLength(body),
    hash: digestBytes(body),
  };
}

function transcriptMetas(pages: ReadonlyMap<string, string>) {
  const ids = [...pages.keys()].filter((id) => id.startsWith("transcript:"));
  const metas = ids.map((id) => {
    const ordinal = Number(id.slice("transcript:".length));
    requireCheckpoint(Number.isSafeInteger(ordinal) && ordinal >= 0);
    return transcriptMeta(pages.get(id)!, ordinal);
  });
  metas.sort((a, b) => a.ordinal - b.ordinal);
  requireCheckpoint(metas.every((meta, index) => meta.ordinal === index));
  return metas;
}

export function roster(
  pages: ReadonlyMap<string, string>,
  items: readonly Item[],
  cut: number,
  transcripts = transcriptMetas(pages),
  transcriptPageBudget = TRANSCRIPT_PAGES,
) {
  let covered = 0;
  const transcript = transcripts.map((meta) => {
    const first = meta.count ? covered + 1 : null;
    covered += meta.count;
    const last = meta.count ? covered : null;
    return { ...meta, kind: "transcript", first, last };
  });
  requireCheckpoint(covered === cut);
  const counts = {
    directory: items.length,
    snapshot: items.filter((item) => item[2] !== null).length,
    transcript: covered,
  };
  const buckets = bucketCount(pages);
  const groups = grouped(items, buckets);
  const directories = [];
  const snapshots = [];
  for (const [ordinal, group] of groups.entries()) {
    const directoryId = `directory:${ordinal}`;
    const snapshotId = `snapshot:${ordinal}`;
    const directoryBody = pages.get(directoryId);
    const snapshotBody = pages.get(snapshotId);
    requireCheckpoint(
      directoryBody !== undefined && snapshotBody !== undefined,
    );
    directories.push({
      id: directoryId,
      kind: "directory",
      ordinal,
      count: group.length,
      first: group[0]?.slice(0, 2) ?? null,
      last: group.at(-1)?.slice(0, 2) ?? null,
      bytes: Buffer.byteLength(directoryBody),
      hash: digestBytes(directoryBody),
    });
    snapshots.push({
      id: snapshotId,
      kind: "snapshot",
      ordinal,
      count: group.filter((item) => item[2] !== null).length,
      first: null,
      last: null,
      bytes: Buffer.byteLength(snapshotBody),
      hash: digestBytes(snapshotBody),
    });
  }
  const listed = [...directories, ...snapshots, ...transcript];
  requireCheckpoint(
    transcripts.length <= transcriptPageBudget &&
      transcripts.length + 2 * buckets <= ROSTER_PAGES,
  );
  requireCheckpoint(listed.every(({ bytes }) => bytes <= PAGE_BYTES));
  return {
    counts,
    bytes: {
      directory: directories.reduce((total, { bytes }) => total + bytes, 0),
      snapshot: snapshots.reduce((total, { bytes }) => total + bytes, 0),
      transcript: transcript.reduce((total, { bytes }) => total + bytes, 0),
    },
    pages: listed,
  };
}

export function reconcile(
  pages: ReadonlyMap<string, string>,
  expected: readonly Item[],
) {
  countWork(expected, "passes.reconcile");
  const buckets = bucketCount(pages);
  for (const [ordinal, group] of grouped(expected, buckets).entries()) {
    const body = pages.get(`directory:${ordinal}`);
    const snapshot = pages.get(`snapshot:${ordinal}`);
    requireCheckpoint(body !== undefined && snapshot !== undefined);
    const bytes = Buffer.from(snapshot);
    let offset = 0;
    const entries = group.map(
      ([collection, key, value, revision, updatedAt]) => {
        countWork(expected, "visits.reconcile");
        const metadata = {
          ...(revision === undefined ? {} : { revision }),
          ...(updatedAt === undefined ? {} : { updatedAt }),
        };
        if (value === null)
          return { collection, key, ...metadata, deleted: true };
        const length = Buffer.byteLength(value);
        const digest = digestBytes(value);
        requireCheckpoint(
          digestBytes(bytes.subarray(offset, offset + length)) === digest,
        );
        const page = `snapshot:${ordinal}`;
        const entry = { collection, key, page, offset, length, digest };
        offset += length;
        return { ...entry, ...metadata };
      },
    );
    requireCheckpoint(
      offset === bytes.length && canonicalJson(entries) === body,
    );
  }
}

export interface BucketRosterStats {
  readonly directories: readonly {
    readonly count: number;
    readonly first: readonly [string, string] | null;
    readonly last: readonly [string, string] | null;
  }[];
  readonly snapshotCounts: readonly number[];
  readonly totalItems: number;
  readonly totalLive: number;
  readonly recordFloor: number;
}

export function digestProjection(items: readonly Item[]) {
  const entries = function* () {
    for (const [collection, key, body, revision, updatedAt] of items)
      yield [
        collection,
        key,
        entryDigest(
          body === null ? null : digestBytes(body),
          revision,
          updatedAt,
        ),
      ];
  };
  return digestValues(entries());
}

export function digestImageProjection(image: V3Image) {
  const entries = function* () {
    for (const collection of COLLECTIONS) {
      for (const key of [...image.entries[collection].keys()].sort()) {
        const slot = image.entries[collection].get(key)!;
        const digest =
          "deleted" in slot
            ? null
            : "value" in slot
              ? canonicalJsonStats(slot.value).digest
              : slot.digest;
        yield [
          collection,
          key,
          entryDigest(digest, slot.revision, slot.updatedAt),
        ];
      }
    }
  };
  return digestValues(entries());
}

export function reconcileImage(
  image: V3Image,
  buckets: number,
  readSnapshot: (ordinal: number) => string | undefined,
  checkDirectory: (ordinal: number, entries: readonly unknown[]) => void,
  recordInventory = false,
  storePages = false,
): BucketRosterStats {
  if (recordInventory) countWork(image, "passes.inventory");
  countWork(image, "passes.reconcile");
  const groups = Array.from(
    { length: buckets },
    () => [] as [(typeof COLLECTIONS)[number], string][],
  );
  for (const collection of COLLECTIONS) {
    for (const key of [...image.entries[collection].keys()].sort())
      groups[bucketOf(collection, key, buckets)]!.push([collection, key]);
  }
  const directories: {
    count: number;
    first: readonly [string, string] | null;
    last: readonly [string, string] | null;
  }[] = [];
  const snapshotCounts: number[] = [];
  let totalItems = 0;
  let totalLive = 0;
  let recordFloor = 0;
  for (let ordinal = 0; ordinal < buckets; ordinal++) {
    const group = groups[ordinal]!;
    const snapshot = readSnapshot(ordinal);
    requireCheckpoint(snapshot !== undefined);
    const bytes = Buffer.from(snapshot);
    let offset = 0;
    let live = 0;
    const entries = group.map(([collection, key]) => {
      if (collection === "record")
        recordFloor = Math.max(recordFloor, recordNumber(key));
      if (recordInventory) countWork(image, "visits.inventory");
      countWork(image, "visits.reconcile");
      const slot = image.entries[collection].get(key)!;
      const metadata = {
        ...(slot.revision === undefined ? {} : { revision: slot.revision }),
        ...(slot.updatedAt === undefined ? {} : { updatedAt: slot.updatedAt }),
      };
      if ("deleted" in slot)
        return { collection, key, ...metadata, deleted: true };
      let length: number;
      let digest: string;
      if ("value" in slot) {
        const actual = canonicalJsonStats(slot.value);
        length = actual.bytes;
        digest = actual.digest;
      } else {
        length = slot.length;
        digest = slot.digest;
      }
      requireCheckpoint(
        offset + length <= bytes.length &&
          digestBytes(bytes.subarray(offset, offset + length)) === digest,
      );
      const entry = {
        collection,
        key,
        page: `snapshot:${ordinal}`,
        offset,
        length,
        digest,
      };
      offset += length;
      live++;
      const stored = { ...entry, ...metadata };
      if (storePages) {
        const { collection: _collection, key: _key, ...slot } = stored;
        image.entries[collection].set(key, slot);
      }
      return stored;
    });
    requireCheckpoint(offset === bytes.length);
    checkDirectory(ordinal, entries);
    directories.push({
      count: group.length,
      first: group[0] ?? null,
      last: group.at(-1) ?? null,
    });
    snapshotCounts.push(live);
    totalItems += group.length;
    totalLive += live;
  }
  return { directories, snapshotCounts, totalItems, totalLive, recordFloor };
}

export function streamingRoster(
  stats: BucketRosterStats,
  head: number,
  members: readonly { id: string; bytes: number; hash: string }[],
  transcriptBodies: Iterable<{ id: string; body: string } | TranscriptMeta>,
  transcriptPageBudget = TRANSCRIPT_PAGES,
): ReturnType<typeof roster> {
  const byId = new Map(members.map((member) => [member.id, member]));
  let covered = 0;
  const transcript = [...transcriptBodies].map((entry) => {
    const ordinal = Number(entry.id.slice("transcript:".length));
    const meta = "count" in entry ? entry : transcriptMeta(entry.body, ordinal);
    const member = byId.get(entry.id);
    requireCheckpoint(
      member !== undefined &&
        meta.bytes === member.bytes &&
        meta.hash === member.hash,
    );
    const first = meta.count ? covered + 1 : null;
    covered += meta.count;
    const last = meta.count ? covered : null;
    return { ...meta, kind: "transcript", first, last };
  });
  requireCheckpoint(covered === head);
  const buckets = stats.directories.length;
  const directories = stats.directories.map((meta, ordinal) => {
    const id = `directory:${ordinal}`;
    const member = byId.get(id);
    requireCheckpoint(member !== undefined);
    return {
      id,
      kind: "directory",
      ordinal,
      count: meta.count,
      first: meta.first ? [...meta.first] : null,
      last: meta.last ? [...meta.last] : null,
      bytes: member.bytes,
      hash: member.hash,
    };
  });
  const snapshots = stats.snapshotCounts.map((count, ordinal) => {
    const id = `snapshot:${ordinal}`;
    const member = byId.get(id);
    requireCheckpoint(member !== undefined);
    return {
      id,
      kind: "snapshot",
      ordinal,
      count,
      first: null,
      last: null,
      bytes: member.bytes,
      hash: member.hash,
    };
  });
  const listed = [...directories, ...snapshots, ...transcript];
  requireCheckpoint(
    transcript.length <= transcriptPageBudget &&
      transcript.length + 2 * buckets <= ROSTER_PAGES &&
      listed.every(({ bytes }) => bytes <= PAGE_BYTES),
  );
  return {
    counts: {
      directory: stats.totalItems,
      snapshot: stats.totalLive,
      transcript: covered,
    },
    bytes: {
      directory: directories.reduce((total, { bytes }) => total + bytes, 0),
      snapshot: snapshots.reduce((total, { bytes }) => total + bytes, 0),
      transcript: transcript.reduce((total, { bytes }) => total + bytes, 0),
    },
    pages: listed,
  };
}

const RESTORE_ACTIVATION_TOKEN = '"operation":"restore.activate"';

function transcriptActivationBoundary(
  entries: readonly { id: string; count: number }[],
  coveredHead: number,
  read: (id: string) => string,
): number {
  let after = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    const body = read(entry.id);
    if (body.includes(RESTORE_ACTIVATION_TOKEN)) {
      const frames = transcriptPageFrames(body);
      for (let frame = frames.length - 1; frame >= 0; frame -= 1) {
        const candidate = frames[frame];
        if (isObject(candidate) && candidate.operation === "restore.activate")
          return coveredHead - after - entry.count + frame + 1;
      }
    }
    after += entry.count;
  }
  return 0;
}

function adoptFoldedImage(image: V3Image, folded: V3Image) {
  const buckets = bucketCountOf(image.root);
  for (const collection of COLLECTIONS) {
    image.entries[collection].clear();
    const ordered = [...folded.entries[collection].keys()]
      .map((key) => [bucketOf(collection, key, buckets), key] as const)
      .sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    for (const [, key] of ordered)
      image.entries[collection].set(key, folded.entries[collection].get(key)!);
  }
  recomputeV3ProjectionUsage(image);
  image.recordFloor = folded.recordFloor;
  image.head = folded.head;
  image.eventWatermark = folded.eventWatermark;
  image.fold = folded.fold!;
}

export function archivedCheck(
  db: SqlDatabase,
  options: {
    admit: AdmitLeaseRequest;
    failure: () => Error;
    pages?: ReadonlyMap<string, string> | undefined;
    backing?: PortableBackingPages | undefined;
    transcriptPages?: number | undefined;
    bucketFillBytes?: number | undefined;
  },
) {
  const { admit, failure } = options;
  const sealed = (
    image: V3Image,
    { current }: Discovery,
    verifiedPages?: VerifiedDirectories,
  ) => {
    const { root } = image;
    const carriedRecordFloor = image.recordFloor;
    const carriesEntries = COLLECTIONS.some(
      (collection) => image.entries[collection].size > 0,
    );
    try {
      const readPage = (id: string, entry?: (typeof root.pages)[number]) => {
        const staged = options.pages?.get(id);
        if (staged !== undefined) return staged;
        const verified = verifiedPageBody(verifiedPages, id);
        if (verified !== undefined) return verified;
        const backing = options.backing;
        if (
          backing !== undefined &&
          entry !== undefined &&
          backing.pins.get(id) === entry.hash
        ) {
          const body = backing.pages.get(id);
          requireCheckpoint(body !== undefined);
          return body;
        }
        let row: { body?: unknown } | undefined;
        try {
          row = db.get(
            `SELECT CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${PAGES} WHERE id=?`,
            [id],
          );
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !/no such table/i.test(error.message)
          )
            throw error;
        }
        const body = row?.body;
        requireCheckpoint(typeof body === "string");
        return body;
      };
      const byId = new Map(root.pages.map((entry) => [entry.id, entry]));
      const directories = root.pages.filter(({ kind }) => kind === "directory");
      const snapshots = root.pages.filter(({ kind }) => kind === "snapshot");
      const transcriptEntries = root.pages.filter(
        ({ kind }) => kind === "transcript",
      );
      requireCheckpoint(
        directories.length > 0 &&
          snapshots.length ===
            (root.generation === 0 ? 0 : directories.length) &&
          transcriptEntries.length > 0 &&
          root.pages.length ===
            directories.length + snapshots.length + transcriptEntries.length,
      );
      const verifyBody = (entry: (typeof root.pages)[number], body: string) => {
        requireCheckpoint(
          Buffer.byteLength(body) === entry.bytes &&
            digestBytes(body) === entry.hash,
        );
      };
      let position = 0;
      const boundary = current
        ? root.coveredHead + 1
        : transcriptActivationBoundary(
            transcriptEntries,
            root.coveredHead,
            (id) => readPage(id, byId.get(id)),
          );
      const hashes: string[] = [];
      const inspect = (body: string, frames: readonly unknown[]) => {
        const entry = transcriptEntries[hashes.length]!;
        verifyBody(entry, body);
        requireCheckpoint(frames.length === entry.count);
        position += frames.length;
        hashes.push(entry.hash);
      };
      const stream = function* () {
        for (const entry of transcriptEntries) yield readPage(entry.id, entry);
      };
      const folded = foldTranscriptPages(
        db,
        stream(),
        "archived",
        admit,
        {
          root,
          boundary,
        },
        inspect,
        bucketCountOf(root),
        (id) => readPage(id, byId.get(id)),
      );
      requireCheckpoint(position === root.coveredHead);
      const transcriptDigest =
        hashes.length === 1 ? hashes[0] : digestValue(hashes);
      requireCheckpoint(transcriptDigest === root.transcriptDigest);
      folded.values.clear();
      folded.valueCacheBytes = 0;
      let projectionRecordFloor = 0;
      if (root.generation === 0) {
        const buckets = bucketCountOf(root);
        for (const entry of directories) {
          const body = readPage(entry.id, entry);
          verifyBody(entry, body);
          const list: unknown = JSON.parse(body);
          requireCheckpoint(Array.isArray(list));
          const entries = list.map((item) => directoryEntry(item, byId));
          const ends = [entries[0], entries.at(-1)].map((item) =>
            item === undefined ? null : [item.collection, item.key],
          );
          requireCheckpoint(
            matchesCanonicalJson(entries, body) &&
              entries.length === entry.count &&
              canonicalJson(ends) === canonicalJson([entry.first, entry.last]),
          );
          let prior: readonly [string, string] = ["", ""];
          for (const item of entries) {
            requireCheckpoint(
              item.collection >= prior[0] &&
                (item.collection !== prior[0] || item.key > prior[1]) &&
                bucketOf(item.collection, item.key, buckets) === entry.ordinal,
            );
            prior = [item.collection, item.key];
          }
        }
        countWork(folded, "passes.inventory");
        for (const collection of COLLECTIONS)
          for (const _key of folded.entries[collection].keys())
            countWork(folded, "visits.inventory");
      } else {
        projectionRecordFloor = reconcileImage(
          folded,
          directories.length,
          (ordinal) => {
            const entry = byId.get(`snapshot:${ordinal}`);
            requireCheckpoint(entry !== undefined);
            const body = readPage(entry.id, entry);
            verifyBody(entry, body);
            return body;
          },
          (ordinal, entries) => {
            const entry = byId.get(`directory:${ordinal}`);
            requireCheckpoint(entry !== undefined);
            const end = (value: unknown) =>
              isObject(value) &&
              typeof value.collection === "string" &&
              typeof value.key === "string"
                ? [value.collection, value.key]
                : null;
            requireCheckpoint(
              entries.length === entry.count &&
                canonicalJson([end(entries[0]), end(entries.at(-1))]) ===
                  canonicalJson([entry.first, entry.last]),
            );
            const alreadyVerified = hasVerifiedPage(verifiedPages, entry.id);
            if (alreadyVerified && options.pages?.get(entry.id) === undefined) {
              const actual = canonicalJsonStats(entries);
              requireCheckpoint(
                actual.bytes === entry.bytes && actual.digest === entry.hash,
              );
              return;
            }
            const body = readPage(entry.id, entry);
            verifyBody(entry, body);
            requireCheckpoint(matchesCanonicalJson(entries, body));
          },
          true,
          true,
        ).recordFloor;
      }
      requireCheckpoint(
        digestImageProjection(folded) === root.publicDigest &&
          folded.head === root.coveredHead &&
          folded.eventWatermark === root.eventWatermark &&
          folded.recordFloor === projectionRecordFloor &&
          carriedRecordFloor === (carriesEntries ? projectionRecordFloor : 0),
      );
      adoptFoldedImage(image, folded);
      releaseV3ImageMemory(folded);
    } catch {
      throw failure();
    }
  };
  return {
    admit,
    hydrates: true,
    sealed,
    transcriptPages: options.transcriptPages,
    bucketFillBytes: options.bucketFillBytes,
    backing: options.backing,
  };
}

function discardStage(db: SqlDatabase) {
  db.exec(`DROP TABLE IF EXISTS ${STAGED}`);
  db.exec(`DROP TABLE IF EXISTS ${STAGE}`);
}

function collect(db: SqlDatabase, cut: number) {
  db.transaction(() => {
    db.run(`DELETE FROM ${COMMITS} WHERE sequence<=?`, [cut]);
    db.exec(`DROP TABLE IF EXISTS ${RETIRED}`);
    discardStage(db);
  });
}

function commitHead(db: SqlDatabase, coveredHead: number) {
  const last = db.get(
    `SELECT sequence FROM ${COMMITS} ORDER BY sequence DESC LIMIT 1`,
  );
  return Math.max(coveredHead, Number(last?.sequence ?? 0));
}

type ReplaceWarm = (image: V3Image | undefined) => void;

export async function checkpointV3(
  db: SqlDatabase,
  commitSeal: Seal,
  storage: DurableStorage,
  warm: V3Image | undefined,
  replaceWarm: ReplaceWarm,
  admit: AdmitLeaseRequest,
  transcriptPages = warm?.transcriptPages ?? TRANSCRIPT_PAGES,
  bucketFillBytes = warm?.bucketFillBytes ?? BUCKET_FILL_BYTES,
  backing?: PortableBackingPages,
  checkpointBucketsMax = MINIMUM_SNAPSHOT_BUCKETS,
  minimumBuckets?: number,
) {
  requireCheckpoint(!activeStages.has(storage));
  activeStages.add(storage);
  try {
    return await checkpoint(
      db,
      commitSeal,
      storage,
      warm,
      replaceWarm,
      admit,
      transcriptPages,
      bucketFillBytes,
      backing,
      checkpointBucketsMax,
      minimumBuckets,
    );
  } finally {
    activeStages.delete(storage);
  }
}

async function checkpoint(
  db: SqlDatabase,
  commitSeal: Seal,
  storage: DurableStorage,
  warm: V3Image | undefined,
  replaceWarm: ReplaceWarm,
  admit: AdmitLeaseRequest,
  transcriptPages: number,
  bucketFillBytes: number,
  backing: PortableBackingPages | undefined,
  checkpointBucketsMax: number,
  minimumBuckets: number | undefined,
) {
  const { root, envelope } = readSealedRoot(db, commitSeal);
  requireCheckpoint(root.activationDigest === undefined);
  if (db.get(TABLE_PROBE, [RETIRED])) collect(db, root.coveredHead);
  const source = canonicalJson(root);
  const seal = digestBytes(source);
  const tail = commitHead(db, root.coveredHead) - root.coveredHead;
  requireCheckpoint(tail >= 0 && tail <= TAIL_ROWS);
  const candidateCount = Math.min(tail, TURN_TAIL_ROWS);
  const candidates = db.all(
    `SELECT sequence, ${BOUNDED_MAC}, length(CAST(body AS BLOB)) AS bytes, CASE WHEN sum(length(CAST(body AS BLOB))) OVER (ORDER BY sequence)<=${TURN_TAIL_BYTES} THEN body END AS body FROM ${COMMITS} WHERE sequence>? AND sequence<=? ORDER BY sequence`,
    [root.coveredHead, root.coveredHead + candidateCount],
  );
  requireCheckpoint(candidates.length === candidateCount);
  const count = checkpointPrefixLength(
    candidates.map(({ bytes }) => Number(bytes)),
  );
  requireCheckpoint(tail === 0 || count > 0);
  const cut = root.coveredHead + count;
  const frames = candidates.slice(0, count);
  requireCheckpoint(
    frames.every(({ sequence, body, mac }) =>
      verifyRow(commitSeal, root.incarnation, sequence, body, mac),
    ),
  );
  const transcriptEntries = root.pages.filter(
    ({ kind }) => kind === "transcript",
  );
  requireCheckpoint(transcriptEntries.length > 0);
  const openEntry = transcriptEntries.at(-1)!;
  const readCurrentPage = (entry: (typeof root.pages)[number]) => {
    if (backing?.pins.get(entry.id) === entry.hash) {
      const body = backing.pages.get(entry.id);
      requireCheckpoint(body !== undefined);
      return body;
    }
    const row = db.get(
      `SELECT CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${PAGES} WHERE id=?`,
      [entry.id],
    );
    requireCheckpoint(typeof row?.body === "string");
    return row.body;
  };
  const openBody = readCurrentPage(openEntry);
  requireCheckpoint(
    Buffer.byteLength(openBody) === openEntry.bytes &&
      digestBytes(openBody) === openEntry.hash,
  );
  const openFrames = transcriptPageFrames(openBody);
  requireCheckpoint(openFrames.length === openEntry.count);
  const snapshotEntries = new Map(
    root.pages
      .filter(({ kind }) => kind === "snapshot")
      .map((entry) => [entry.id, entry]),
  );
  for (const entry of snapshotEntries.values()) {
    const body = readCurrentPage(entry);
    requireCheckpoint(
      Buffer.byteLength(body) === entry.bytes &&
        digestBytes(body) === entry.hash,
    );
  }
  const previous = createBoundedBufferLookup((id) => {
    const entry = snapshotEntries.get(id);
    if (entry === undefined) return undefined;
    const body = readCurrentPage(entry);
    requireCheckpoint(
      Buffer.byteLength(body) === entry.bytes &&
        digestBytes(body) === entry.hash,
    );
    return Buffer.from(body);
  });
  const verification = archivedCheck(db, {
    admit,
    failure: unverified,
    transcriptPages,
    bucketFillBytes,
    backing,
  });
  const image = recoverV3(
    db,
    commitSeal,
    { ...verification, pages: previous },
    { through: cut },
  );
  requireCheckpoint(image.head === cut);
  const expected = inventory(image, previous);
  const current =
    warm && !warm.stale && warm.head === cut
      ? inventory(warm, previous)
      : expected;
  const cutoff = Math.max(Number(image.root.receiptCutoff), Date.now());
  const currentBuckets = bucketCountOf(root);
  const growthCap = Math.max(MINIMUM_SNAPSHOT_BUCKETS, checkpointBucketsMax);
  let buckets = currentBuckets;
  let projectionPages = pack(current, buckets);
  if (
    buckets < growthCap &&
    ((minimumBuckets !== undefined && buckets < minimumBuckets) ||
      !sufficientBuckets(
        current,
        projectionPages,
        buckets,
        bucketFillBytes,
        image.usage,
        admissionReserve(db, image, cutoff, buckets),
      ))
  ) {
    buckets *= 2;
    projectionPages = pack(current, buckets);
  }
  const rewrite = root.generation === 0 || buckets !== currentBuckets;
  const ordinalsToWrite = rewrite
    ? Array.from({ length: buckets }, (_value, ordinal) => ordinal)
    : [...image.touchedBuckets].filter((ordinal) => ordinal < buckets);
  const packed = new Map<string, string>();
  for (const ordinal of ordinalsToWrite) {
    for (const kind of ["directory", "snapshot"]) {
      const id = `${kind}:${ordinal}`;
      packed.set(id, projectionPages.get(id)!);
    }
  }
  reconcile(projectionPages, expected);
  const eventWatermark = image.eventWatermark;
  releaseV3ImageMemory(image);
  let ordinal = openEntry.ordinal;
  let currentFrames = [...openFrames];
  const planned = transcriptEntries.slice(0, -1).map((entry) => ({
    id: entry.id,
    ordinal: entry.ordinal,
    count: entry.count,
    bytes: entry.bytes,
    hash: entry.hash,
  }));
  const changedTranscript = new Map<string, string>();
  const finish = () => {
    const id = `transcript:${ordinal}`;
    const body = canonicalJson(currentFrames);
    requireCheckpoint(Buffer.byteLength(body) <= PAGE_BYTES);
    const meta = {
      id,
      ordinal,
      count: currentFrames.length,
      bytes: Buffer.byteLength(body),
      hash: digestBytes(body),
    };
    const existing = planned.findIndex((entry) => entry.ordinal === ordinal);
    if (existing === -1) planned.push(meta);
    else planned[existing] = meta;
    if (id !== openEntry.id || body !== openBody)
      changedTranscript.set(id, body);
  };
  for (const { body } of frames) {
    const frame = archive(String(body));
    currentFrames.push(frame);
    if (Buffer.byteLength(canonicalJson(currentFrames)) > PAGE_BYTES) {
      currentFrames.pop();
      finish();
      ordinal++;
      currentFrames = [frame];
      requireCheckpoint(
        Buffer.byteLength(canonicalJson(currentFrames)) <= PAGE_BYTES,
      );
    }
  }
  finish();
  for (const [id, body] of changedTranscript) packed.set(id, body);
  const proposal = canonicalJson(
    roster(projectionPages, current, cut, planned, transcriptPages),
  );
  requireCheckpoint(Buffer.byteLength(proposal) <= MANIFEST_BYTES);
  db.transaction(() => {
    discardStage(db);
    db.exec(
      `CREATE TABLE ${STAGE} (source TEXT NOT NULL, cut INTEGER NOT NULL, cutoff INTEGER NOT NULL, proposal TEXT NOT NULL)`,
    );
    db.exec(`CREATE TABLE ${STAGED} ${PAGE_SCHEMA}`);
    db.run(`INSERT INTO ${STAGE} VALUES (?, ?, ?, ?)`, [
      seal,
      cut,
      cutoff,
      proposal,
    ]);
    for (const [id, body] of packed)
      db.run(`INSERT INTO ${STAGED} VALUES (?, ?)`, [id, body]);
  });

  let published = false;
  try {
    await storage.sync?.();
    const staged = db.get(
      `SELECT source, cut, cutoff, CASE WHEN length(CAST(proposal AS BLOB))<=${MANIFEST_BYTES} THEN proposal END AS proposal FROM ${STAGE} LIMIT 1`,
    );
    requireCheckpoint(
      staged?.source === seal && staged.cut === cut && staged.cutoff === cutoff,
    );
    const readback = storedPages(db, STAGED);
    requireCheckpoint(
      readback.size === packed.size &&
        [...packed].every(([id, body]) => readback.get(id) === body),
    );
    const readbackTranscripts = planned.map((meta) => {
      const body = changedTranscript.has(meta.id)
        ? readback.get(meta.id)
        : undefined;
      if (body === undefined) return meta;
      const actual = transcriptMeta(body, meta.ordinal);
      requireCheckpoint(
        actual.count === meta.count &&
          actual.bytes === meta.bytes &&
          actual.hash === meta.hash,
      );
      return actual;
    });
    const verified = roster(
      projectionPages,
      expected,
      cut,
      readbackTranscripts,
      transcriptPages,
    );
    requireCheckpoint(canonicalJson(verified) === staged.proposal);
    const projectionDigest = digestProjection(expected);
    expected.length = 0;
    packed.clear();
    projectionPages.clear();
    const transcriptDigest =
      planned.length === 1
        ? planned[0]!.hash
        : digestValue(planned.map(({ hash }) => hash));
    const manifest = canonicalJson({
      ...root,
      ...verified,
      generation: root.generation + 1,
      parentDigest: seal,
      coveredHead: cut,
      eventWatermark,
      transcriptDigest,
      publicDigest: projectionDigest,
      privateDigest: digestValue([]),
    });
    requireCheckpoint(Buffer.byteLength(manifest) <= MANIFEST_BYTES);
    const publishCheck = archivedCheck(db, {
      admit,
      failure: unverified,
      pages: readback,
      transcriptPages,
      bucketFillBytes,
      backing,
    });
    const publishPages = createBoundedBufferLookup((id) => {
      const row = db.get(
        `SELECT CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${PAGES} WHERE id=?`,
        [id],
      );
      if (typeof row?.body === "string") return Buffer.from(row.body);
      return previous.get(id);
    });
    const next = db.transaction(() => {
      const pinned = db.get(
        `SELECT 1 FROM ${ROOT} WHERE id=1 AND seal=? AND body=?`,
        [envelope, source],
      );
      requireCheckpoint(pinned);
      const head = commitHead(db, root.coveredHead);
      requireCheckpoint(head >= cut);
      replaceWarm(undefined);
      db.exec(`CREATE TABLE IF NOT EXISTS ${PAGES} ${PAGE_SCHEMA}`);
      for (const [id, body] of readback) {
        if (backing?.pins.get(id) === digestBytes(body))
          db.run(`DELETE FROM ${PAGES} WHERE id=?`, [id]);
        else
          db.run(`INSERT OR REPLACE INTO ${PAGES} VALUES (?, ?)`, [id, body]);
      }
      db.run(`DELETE FROM ${COMMITS} WHERE sequence<=?`, [cut]);
      db.run(`UPDATE ${ROOT} SET body=?, seal=? WHERE id=1`, [
        manifest,
        signRoot(commitSeal, manifest),
      ]);
      advancePortableBacking(db, manifest);
      const verifiedRoot = recoverV3(
        db,
        commitSeal,
        { ...publishCheck, pages: publishPages },
        { through: cut },
      );
      return head === cut ? verifiedRoot : undefined;
    });
    published = true;
    try {
      await storage.sync?.();
    } catch (error) {
      replaceWarm(undefined);
      throw error;
    }
    if (next) replaceWarm(next);
    collect(db, cut);
    await storage.sync?.();
    return {
      coveredHead: cut,
      more: commitHead(db, cut) > cut,
      rosterDigest: digestValue(verified.pages),
      projectionDigest,
    };
  } finally {
    if (!published) db.transaction(() => discardStage(db));
  }
}
