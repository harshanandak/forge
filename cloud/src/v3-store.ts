import {
  storedControl,
  activationStop,
  replayResume,
} from "./v3-control-record.ts";
import type {
  LaneControlGlobal,
  LaneControlIssue,
} from "../../src/hosted/families.ts";
import { hosted } from "./hosted-registration.ts";
import { HOSTED_ROUTING_TABLE } from "./hosted-routing-schema.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { dropV3ReadCaches } from "./v3-read-cache.ts";
import {
  isPublisherGrant,
  type TrustedPublisherGrant,
} from "./v3-publisher.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { decideLease } from "../../src/contract/lease.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import {
  checkLeaseRecord,
  checkLeaseSubject,
  leaseExpiry,
} from "../../src/core/state/index.ts";
import type { LeaseRecord } from "../../src/generated/types.ts";
import * as validators from "../../src/generated/validators.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  hasActiveDbRowCipher,
  openBody,
  openBodyRows,
  PLAINTEXT_BODY_BYTES,
  sealBody,
} from "./v3-rows.ts";
import { checkedValue, configured, holds, shownId } from "./issue-read.ts";
import { expiredReplay, RETENTION_MS } from "./issue-receipts.ts";
import {
  type ReceiptScope,
  receiptScope,
  scopeRequestId,
  versioned,
} from "./issue-request-id.ts";
import {
  type AdmitLeaseRequest,
  type LeaseCommand,
  leaseFingerprint,
  NAMESPACE,
  recordable,
  replayLease,
  requestConflict,
} from "./lease-command.ts";
import { checkTtl } from "./lease-ttl.ts";
import {
  authorityFault,
  isDigest,
  isNat,
  keysOf,
  promoteOutcome,
  RESUME_OPERATION,
  resumeOutcome,
  sealedAuthorityValid,
} from "./v3-authority.ts";
import type { roster as checkpointRoster } from "./v3-checkpoint.ts";
import { decodeEvidence } from "./v3-evidence.ts";
import {
  commentEffect,
  createdResult,
  linkEffect,
  noteTouch,
  recordNumber,
  resultMatches,
  type Touch,
  verifyRecordFrame,
} from "./v3-record-transitions.ts";
import { recordAlias, refusalOf } from "./v3-refusals.ts";
import type { MemorySlot, MemoryWrite } from "../../src/hosted/families.ts";
import type { BlockSlot, BlockWrite } from "../../src/hosted/families.ts";
import type { HeadSlot, HeadWrite } from "./v3-issue-head.ts";
import { isV3Held } from "./v3-hold.ts";
import { bindProjectIdentity } from "./v3-project-identity.ts";
import { inheritRowStore, TABLE_PROBE } from "./store.ts";
import {
  BOUNDED_MAC,
  bounded,
  isVerifiedManifest,
  type Seal,
  signRoot,
  signRow,
  type TokenFields,
  verifyRoot,
  verifyRow,
  type VerifiedManifest,
} from "./v3-seal.ts";

export { unavailable, withinDepth };
export const ROOT = "cloud_v3_root";
export const PAGES = "cloud_v3_pages";
export const BACKING = "cloud_v3_backing";
export const PAGE_BYTES = 256 * 1024;
export const PAGE_SCHEMA =
  "(id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID";
export const COMMITS = "cloud_v3_commits";
export const COMMIT_FORMAT = "forge-cloud-commit/3";
const MiB = 1024 * 1024;
export const MANIFEST_BYTES = 512 * 1024;
export const ROSTER_PAGES = 1600;
export const DIRECTORY_PAGES = 512;
export const TRANSCRIPT_PAGES = 576;
export const BUCKET_FILL_BYTES = PAGE_BYTES / 2;
export const SNAPSHOT_BUCKETS = 512;
export const MINIMUM_SNAPSHOT_BUCKETS = 32;
export const MAX_CHECKPOINT_BUCKETS = 512;
export const VALUE_CACHE_BYTES_MAX = 8 * MiB;
export const RELEASE_BUCKET_HEADROOM = 16 * 1024;

export function transcriptAdmissionBytes(
  transcriptPages = TRANSCRIPT_PAGES,
): number {
  return Math.max(1, Math.floor(transcriptPages / 2)) * PAGE_BYTES;
}

export function bucketAdmissionBytes(
  fillBytes = BUCKET_FILL_BYTES,
  buckets = SNAPSHOT_BUCKETS,
): number {
  return buckets * fillBytes;
}

function groupedBytes(bytes: number): string {
  return String(bytes).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function bucketFillBytesFrom(env: unknown): number {
  const value = (env ?? {}) as Record<string, unknown>;
  const raw = value.FORGE_CLOUD_V3_BUCKET_FILL_BYTES;
  if (raw === undefined) return BUCKET_FILL_BYTES;
  const bytes =
    typeof raw === "string" && /^[0-9]+$/.test(raw)
      ? Number(raw)
      : typeof raw === "number"
        ? raw
        : NaN;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > BUCKET_FILL_BYTES)
    throw fail(
      "UNAVAILABLE",
      "FORGE_CLOUD_V3_BUCKET_FILL_BYTES must be a positive integer no larger than " +
        String(BUCKET_FILL_BYTES),
    );
  return bytes;
}

export function checkpointBucketsMaxFrom(env: unknown): number {
  const value = (env ?? {}) as Record<string, unknown>;
  const raw = value.FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX;
  if (raw === undefined) return MINIMUM_SNAPSHOT_BUCKETS;
  const buckets =
    typeof raw === "string" && /^[0-9]+$/.test(raw)
      ? Number(raw)
      : typeof raw === "number"
        ? raw
        : NaN;
  if (
    !Number.isSafeInteger(buckets) ||
    buckets < MINIMUM_SNAPSHOT_BUCKETS ||
    buckets > MAX_CHECKPOINT_BUCKETS ||
    (buckets & (buckets - 1)) !== 0
  )
    throw fail(
      "UNAVAILABLE",
      "FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX must be a power of two between " +
        String(MINIMUM_SNAPSHOT_BUCKETS) +
        " and " +
        String(MAX_CHECKPOINT_BUCKETS),
    );
  return buckets;
}

export function transcriptPagesFrom(env: unknown): number {
  const value = (env ?? {}) as Record<string, unknown>;
  const raw = value.FORGE_CLOUD_V3_TRANSCRIPT_PAGES;
  if (raw === undefined) return TRANSCRIPT_PAGES;
  const pages =
    typeof raw === "string" && /^[0-9]+$/.test(raw)
      ? Number(raw)
      : typeof raw === "number"
        ? raw
        : NaN;
  if (!Number.isSafeInteger(pages) || pages < 1 || pages > TRANSCRIPT_PAGES)
    throw fail(
      "UNAVAILABLE",
      "FORGE_CLOUD_V3_TRANSCRIPT_PAGES must be a positive integer no larger than " +
        String(TRANSCRIPT_PAGES),
    );
  return pages;
}
export interface PortableObjectStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
}

export interface PortableBackingPages {
  readonly r2Key: string;
  readonly manifestHash: string;
  readonly pages: ReadonlyMap<string, string>;
  readonly pins: ReadonlyMap<string, string>;
}

interface StoredPortableBacking {
  readonly source: "r2" | "sql";
  readonly r2Key: string;
  readonly manifestHash: string;
  readonly rootHash: string;
  readonly rosterPinsBlob: string;
  readonly version: number;
}

export const DIRECTORY_BYTES = 32 * MiB;
export function directoryAdmissionBytes(buckets = SNAPSHOT_BUCKETS): number {
  return Math.min(
    DIRECTORY_BYTES,
    Math.max(MINIMUM_SNAPSHOT_BUCKETS, buckets) * BUCKET_FILL_BYTES,
  );
}
export const TAIL_ROWS = 1024;
const TAIL_BYTES = 16 * MiB;
const RAW_TAIL_BYTES = MiB;
const MAX_JSON_DEPTH = 64;
const RESTORE_LEASES = 64;
const ACTIVATION_BYTES = 2048;
const ROOT_FORMAT = "forge-cloud-root/4";
const KINDS = ["directory", "snapshot", "transcript"];
export const COLLECTIONS = [
  "block",
  "comment",
  "control",
  "evidence",
  "issuehead",
  "lease",
  "link",
  "memory",
  "outcome",
  "record",
  "witness",
] as const;
const SYNTHETIC_KEYS = ["changes", "events", "operation", "time"];
const FRAME_KEYS =
  "basis,changes,events,evidence,format,lease,operation,outcome,sequence,time,witness".split(
    ",",
  );
const empty = "[]";
const emptyBytes = Buffer.byteLength(empty);
const emptyDigest = digestBytes(empty);
const roster = ["directory", "transcript"].map((kind) => ({
  id: `${kind}:0`,
  kind,
  ordinal: 0,
  first: null,
  last: null,
  count: 0,
  bytes: emptyBytes,
  hash: emptyDigest,
}));
const pages = roster.map(({ id }) => ({ id, body: empty }));
const schema = {
  [ROOT]:
    "(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, seal TEXT NOT NULL)",
  [PAGES]: PAGE_SCHEMA,
  [COMMITS]:
    "(sequence INTEGER PRIMARY KEY CHECK(sequence>0), body TEXT NOT NULL, mac TEXT NOT NULL)",
};
const tables = Object.keys(schema);
const oldCommits = `SELECT 1 FROM (SELECT count(*) AS n, sum(name='mac') AS m FROM pragma_table_info('${COMMITS}')) WHERE n>0 AND m=0`;
const legacyTables =
  "SELECT 1 FROM sqlite_schema WHERE type='table' AND (name GLOB 'state_*' OR (name GLOB 'domain_cloud_*' AND name NOT IN ('domain_cloud_login', 'domain_cloud_browser_attempts', 'domain_cloud_invites', 'domain_cloud_members', 'domain_cloud_orgs', 'domain_cloud_org_members', 'domain_cloud_org_projects', 'domain_cloud_pragma'))) LIMIT 1";
export const PROVISIONED = "provisioned";
export const STAGED = "restore:next";

export const hasV2Data = (
  db: SqlDatabase,
  provisioned: unknown,
  staged: unknown,
): boolean =>
  provisioned !== undefined ||
  staged !== undefined ||
  db.get(legacyTables) !== undefined;

const hasTable = (db: SqlDatabase, name: string): boolean =>
  db.get(TABLE_PROBE, [name]) !== undefined;

export const V3_DATA_PROBE = `SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('${ROOT}','cloud_v3_restore','${BACKING}','cloud_v3_dek')`;

export const hasV3Root = (db: SqlDatabase): boolean => hasTable(db, ROOT);

export const V3_TOKENS = "cloud_v3_tokens";
export const V3_APPROVALS = "cloud_v3_approvals";
export const V3_APPROVAL_BROWSER = "cloud_v3_approval_browser";
export { HOSTED_ROUTING_TABLE };
const priorV3Tables = [
  "stream_home",
  "cloud_v3_publisher",
  ...tables,
  V3_TOKENS,
  V3_APPROVALS,
  V3_APPROVAL_BROWSER,
  BACKING,
  HOSTED_ROUTING_TABLE,
];

export const hasPriorV3RestoreState = (db: SqlDatabase): boolean =>
  db.get(legacyTables) !== undefined ||
  priorV3Tables.some((table) => hasTable(db, table));

const backingBody = (backing: StoredPortableBacking) => canonicalJson(backing);

export function portableRosterPins(root: V3Image["root"]): string {
  return canonicalJson(root.pages.map(({ id, hash }) => [id, hash]));
}

function parseBackingPins(
  backing: StoredPortableBacking,
): ReadonlyMap<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(backing.rosterPinsBlob);
  } catch {
    throw unavailable();
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        isDigest(entry[1]),
    )
  )
    throw unavailable();
  return new Map(parsed as [string, string][]);
}

export function readPortableBacking(
  db: SqlDatabase,
):
  | (StoredPortableBacking & { readonly pins: ReadonlyMap<string, string> })
  | undefined {
  if (!hasTable(db, BACKING)) return undefined;
  const row = db.get(`SELECT body, version FROM ${BACKING} WHERE id=1`);
  if (typeof row?.body !== "string" || !isNat(row.version)) throw unavailable();
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.body);
  } catch {
    throw unavailable();
  }
  if (!isObject(parsed)) throw unavailable();
  const backing = parsed as unknown as StoredPortableBacking;
  if (
    (backing.source !== "r2" && backing.source !== "sql") ||
    typeof backing.r2Key !== "string" ||
    !isDigest(backing.manifestHash) ||
    !isDigest(backing.rootHash) ||
    typeof backing.rosterPinsBlob !== "string" ||
    backing.version !== row.version ||
    !isNat(backing.version) ||
    canonicalJson(backing) !== row.body
  )
    throw unavailable();
  return { ...backing, pins: parseBackingPins(backing) };
}

function writePortableBacking(
  db: SqlDatabase,
  backing: StoredPortableBacking,
  expectedVersion?: number,
): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${BACKING} (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, version INTEGER NOT NULL)`,
  );
  const body = backingBody(backing);
  if (expectedVersion === undefined) {
    db.run(`INSERT INTO ${BACKING} VALUES (1, ?, ?)`, [body, backing.version]);
    return;
  }
  const { changes } = db.run(
    `UPDATE ${BACKING} SET body=?, version=? WHERE id=1 AND version=?`,
    [body, backing.version, expectedVersion],
  );
  if (changes !== 1) throw unavailable();
}

export function publishPortableBacking(
  db: SqlDatabase,
  rootBody: string,
  r2Key: string,
  manifestHash: string,
  rosterPinsBlob: string,
): void {
  writePortableBacking(db, {
    source: "r2",
    r2Key,
    manifestHash,
    rootHash: digestBytes(rootBody),
    rosterPinsBlob,
    version: 1,
  });
}

export function advancePortableBacking(
  db: SqlDatabase,
  rootBody: string,
): void {
  const backing = readPortableBacking(db);
  if (backing === undefined) return;
  const { pins: _pins, ...stored } = backing;
  writePortableBacking(
    db,
    {
      ...stored,
      rootHash: digestBytes(rootBody),
      version: backing.version + 1,
    },
    backing.version,
  );
}

function genesis(incarnation: string, restoreEpoch: string) {
  return {
    format: ROOT_FORMAT,
    incarnation,
    restoreEpoch,
    generation: 0,
    parentDigest: null,
    coveredHead: 0,
    eventWatermark: 0,
    namespaceWatermarks: {},
    activeDays: 0,
    lastActiveDay: null,
    receiptCutoff: 0,
    counts: { directory: 0, transcript: 0 },
    bytes: { directory: emptyBytes, transcript: emptyBytes },
    transcriptDigest: emptyDigest,
    publicDigest: emptyDigest,
    privateDigest: emptyDigest,
    pages: roster,
  };
}

function generationTwoProof(root: V3Image["root"], activationDigest: string) {
  const base = genesis(root.incarnation as string, root.restoreEpoch as string);
  const parent = {
    ...root,
    generation: 1,
    parentDigest: digestValue(base),
    activationDigest,
  };
  return digestValue(parent) === root.parentDigest;
}

type Collection = (typeof COLLECTIONS)[number];
interface Page {
  readonly id: string;
  readonly ordinal: number;
  readonly kind: string;
  readonly first: unknown;
  readonly last: unknown;
  readonly count: number;
  readonly bytes: number;
  readonly hash: string;
}
interface Pointer {
  readonly page: string;
  readonly offset: number;
  readonly length: number;
  readonly digest: string;
}
export interface DigestPointer {
  readonly digest: string;
  readonly length: number;
  readonly transcriptPage?: number;
  readonly sequence?: number;
  readonly retryUntil?: number;
}
type Slot = (
  | { readonly value: unknown }
  | Pointer
  | DigestPointer
  | { readonly deleted: true }
) & { readonly revision?: number; readonly updatedAt?: string };
export type Usage = { transcript: number; snapshot: number; directory: number };
export type BucketUsage = { snapshot: number; directory: number };
type Measure = Usage & { rows: number; raw: number; leases: number };
type LeaseBudget = { lease: LeaseRecord; cost: Measure };
type SlotWrite = [collection: Collection, key: string, slot: Slot | undefined];

interface Values {
  readonly control: LaneControlGlobal | LaneControlIssue;
  readonly evidence: unknown;
  readonly comment:
    | {
        readonly id: string;
        readonly body: string;
        readonly updatedAt: string;
        readonly updatedBy?: unknown;
      }
    | { readonly floor: number };
  readonly link:
    | {
        readonly id: string;
        readonly relation: string;
        readonly url: string;
        readonly updatedAt: string;
        readonly updatedBy?: unknown;
      }
    | { readonly floor: number };
  readonly lease: LeaseRecord;
  readonly outcome: {
    readonly time: number;
    readonly outcome: NonNullable<Frame["outcome"]>;
    readonly lease?: LeaseRecord;
  };
  readonly witness: {
    readonly witness: NonNullable<Frame["witness"]>;
    readonly lease: LeaseRecord;
  };
  readonly record: unknown;
  readonly memory: MemorySlot;
  readonly block: BlockSlot;
  readonly issuehead: HeadSlot;
}
export interface V3Image {
  readonly root: Readonly<Record<string, unknown>> & {
    readonly activationDigest?: string;
    readonly bytes: Readonly<Record<string, number>>;
    readonly coveredHead: number;
    readonly pages: readonly Page[];
  };
  readonly entries: Readonly<Record<Collection, Map<string, Slot>>>;
  readonly values: Map<string, { slot: Slot; value: unknown }>;
  valueCacheBytes?: number;
  valueCacheMaxBytes?: number;
  aliases?: Map<string, number>;
  aliasByKey?: Map<string, string>;
  touched?: Map<string, Touch>;
  readonly usage: Usage;
  readonly bucketUsage: readonly BucketUsage[];
  readonly transcriptPages: number;
  readonly bucketFillBytes: number;
  readonly touchedBuckets: Set<number>;
  fold?: {
    context: "portable" | "rooted";
    segmentIncarnation?: string;
    segmentEpoch?: string;
    incarnations: Set<string>;
    restoreEpochs: Set<string>;
    approvalIds: Set<string>;
    pending?: { sequence: number; time: number; digest: string };
  };
  recordFloor: number;
  head: number;
  eventWatermark: number;
  tailBytes: number;
  stale: boolean;
  readonly staged: [sequence: number, body: string][];
  readonly changed: Set<string>;
  readonly load: (collection: Collection, key: string) => unknown;
}

export const fail = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });
export interface StorageRefusalDetails {
  readonly dimension: string;
  readonly usedBytes: number;
  readonly limitBytes: number;
  readonly buckets: number;
  readonly fillBytes: number;
}
const failStorage = (message: string, observed: StorageRefusalDetails) =>
  new ForgeFailure({
    code: "STORAGE_LIMIT_EXCEEDED",
    message,
    retry: observed.dimension === "leases" ? "reconcile_first" : "never",
    observed,
  });
const unavailable = () => fail("UNAVAILABLE", "Cloud v3 root is unavailable");
const stopped = () => fail("INPUT_CONFLICT", "The restored project is stopped");
const nat = (value: unknown): number => {
  if (!isNat(value)) throw unavailable();
  return value;
};
function withinDepth(value: unknown, remaining = MAX_JSON_DEPTH): boolean {
  if (value === null || typeof value !== "object") return true;
  if (remaining === 0) return false;
  const children: readonly unknown[] = Array.isArray(value)
    ? value
    : Object.values(value);
  return children.every((child) => withinDepth(child, remaining - 1));
}

function readStored<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw unavailable();
  }
}

const parse = (text: string, depth = MAX_JSON_DEPTH): unknown =>
  readStored(() => {
    const value: unknown = JSON.parse(text);
    if (!withinDepth(value, depth)) throw unavailable();
    return value;
  });

const storedCanonical = (value: unknown) =>
  readStored(() => canonicalJson(value));

const openRow = (
  db: SqlDatabase,
  kind: "commit" | "page",
  id: string,
  stored: unknown,
) =>
  stored === null || stored === undefined
    ? stored
    : openBody(db, kind, id, stored as string | Uint8Array);

const utcDay = (value: unknown) => {
  const time =
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? Date.parse(`${value}T00:00:00.000Z`)
      : Number.NaN;
  return (
    Number.isFinite(time) &&
    new Date(time).toISOString().startsWith(String(value))
  );
};

function sealedFields(root: Record<string, unknown>) {
  const { namespaceWatermarks: marks, activeDays, lastActiveDay } = root;
  return (
    root.format === ROOT_FORMAT &&
    [
      root.parentDigest,
      root.transcriptDigest,
      root.publicDigest,
      root.privateDigest,
    ].every(isDigest) &&
    isObject(marks) &&
    Object.entries(marks).every(([name, mark]) => name !== "" && isNat(mark)) &&
    isNat(root.receiptCutoff) &&
    isNat(activeDays) &&
    (activeDays === 0 ? lastActiveDay === null : utcDay(lastActiveDay))
  );
}

export function rejectOldCommits(db: SqlDatabase): void {
  if (db.get(oldCommits)) throw unavailable();
}

type StoredRoot = V3Image["root"] & {
  generation: number;
  eventWatermark: number;
};

export const readV3Root = (db: SqlDatabase, seal: Seal): StoredRoot =>
  readSealedRoot(db, seal).root;

export function readSealedRoot(
  db: SqlDatabase,
  seal: Seal,
): { root: StoredRoot; envelope: string } {
  if (!(
    hasTable(db, ROOT) &&
    hasTable(db, COMMITS) &&
    (hasTable(db, PAGES) || hasTable(db, BACKING))
  ))
    throw unavailable();
  rejectOldCommits(db);
  const row = db.get(
    `SELECT body, ${bounded("seal")} FROM ${ROOT} WHERE id=1 AND length(CAST(body AS BLOB))<=${MANIFEST_BYTES}`,
  );
  if (
    typeof row?.body !== "string" ||
    typeof row.seal !== "string" ||
    !verifyRoot(seal, row.body, row.seal)
  )
    throw unavailable();
  const root = parse(row.body);
  if (
    !isObject(root) ||
    typeof root.incarnation !== "string" ||
    root.incarnation.length === 0 ||
    typeof root.restoreEpoch !== "string" ||
    root.restoreEpoch.length === 0 ||
    !Array.isArray(root.pages) ||
    root.pages.length > ROSTER_PAGES
  )
    throw unavailable();
  const base = genesis(root.incarnation, root.restoreEpoch);
  const counts: Record<string, number> = {};
  const bytes: Record<string, number> = {};
  let rank = 0;
  let next = 0;
  let sequence = 0;
  const listed = root.pages.map((page): Page & { ordinal: number } => {
    const kind =
      isObject(page) && typeof page.kind === "string"
        ? KINDS.indexOf(page.kind)
        : -1;
    if (!isObject(page) || kind < rank || !isDigest(page.hash))
      throw unavailable();
    if (kind > rank) [rank, next] = [kind, 0];
    const ordinal = nat(page.ordinal);
    if (ordinal !== next++) throw unavailable();
    const name = KINDS[kind]!;
    const count = nat(page.count);
    const ends =
      name === "transcript" && count > 0
        ? [sequence + 1, (sequence += count)]
        : [null, null];
    if (
      name !== "directory" &&
      (page.first !== ends[0] || page.last !== ends[1])
    )
      throw unavailable();
    counts[name] = (counts[name] ?? 0) + nat(page.count);
    bytes[name] = (bytes[name] ?? 0) + nat(page.bytes);
    return {
      id: `${name}:${ordinal}`,
      kind: name,
      ordinal,
      first: page.first,
      last: page.last,
      count: nat(page.count),
      bytes: nat(page.bytes),
      hash: page.hash,
    };
  });
  const [generation, coveredHead, eventWatermark] = [
    root.generation,
    root.coveredHead,
    root.eventWatermark,
  ].map(nat) as [number, number, number];
  const { activationDigest, ...ordinary } = root;
  if (
    activationDigest !== undefined &&
    (!isDigest(activationDigest) ||
      generation !== 1 ||
      root.parentDigest !== digestValue(base))
  )
    throw unavailable();
  const manifest = { ...root, counts, bytes, pages: listed };
  const directoryCount = listed.filter(
    ({ kind }) => kind === "directory",
  ).length;
  if (
    Object.keys(ordinary).length !== Object.keys(base).length ||
    !Object.keys(base).every((key) => Object.hasOwn(ordinary, key)) ||
    storedCanonical(manifest) !== row.body ||
    (generation === 0 && row.body !== storedCanonical(base)) ||
    (generation > 0 && !sealedFields(root)) ||
    coveredHead !== (counts.transcript ?? 0) ||
    directoryCount > DIRECTORY_PAGES ||
    (bytes.directory ?? 0) > directoryAdmissionBytes(directoryCount) ||
    (() => {
      const directories = directoryCount;
      const snapshots = listed.filter(({ kind }) => kind === "snapshot").length;
      return (
        directories === 0 ||
        (directories & (directories - 1)) !== 0 ||
        (snapshots !== 0 && snapshots !== directories) ||
        (generation > 0 && snapshots !== directories)
      );
    })()
  )
    throw unavailable();
  return {
    root: { ...manifest, generation, coveredHead, eventWatermark },
    envelope: row.seal,
  };
}

function directoryEntry(entry: unknown, byId: ReadonlyMap<string, Page>) {
  const collection = isObject(entry)
    ? COLLECTIONS.find((name) => name === entry.collection)
    : undefined;
  if (
    !isObject(entry) ||
    collection === undefined ||
    typeof entry.key !== "string" ||
    entry.key.length === 0
  )
    throw unavailable();
  const { key } = entry;
  const revision = collection === "record" ? nat(entry.revision) : undefined;
  if (revision !== undefined && (!revision || !recordNumber(key)))
    throw unavailable();
  const updatedAt = entry.updatedAt;
  if (
    updatedAt !== undefined &&
    (collection !== "record" || typeof updatedAt !== "string")
  )
    throw unavailable();
  const metadata = {
    ...(revision === undefined ? {} : { revision }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
  if (collection === "record" && entry.deleted === true) {
    if (updatedAt !== undefined) throw unavailable();
    return { collection, key, ...metadata, deleted: true as const };
  }
  const target =
    typeof entry.page === "string" ? byId.get(entry.page) : undefined;
  const offset = nat(entry.offset);
  const length = nat(entry.length);
  if (
    target === undefined ||
    target.kind !== "snapshot" ||
    length === 0 ||
    offset + length > target.bytes ||
    !isDigest(entry.digest)
  )
    throw unavailable();
  return {
    collection,
    key,
    ...metadata,
    page: target.id,
    offset,
    length,
    digest: entry.digest,
  };
}

export type Discovery = { current: boolean };

export interface PageBufferLookup {
  get(id: string): Buffer | undefined;
}
export const SNAPSHOT_BUFFER_CACHE_PAGES = 4;

export function createBoundedBufferLookup(
  load: (id: string) => Buffer | undefined,
  maxPages = SNAPSHOT_BUFFER_CACHE_PAGES,
): PageBufferLookup {
  return { get: createLruCache(maxPages, load) };
}

export function releaseV3ImageMemory(image: V3Image): void {
  image.values.clear();
  image.valueCacheBytes = 0;
  for (const collection of COLLECTIONS) image.entries[collection].clear();
  dropV3ReadCaches(image);
}

export type VerifiedDirectories =
  ReadonlyMap<string, string> | ReadonlySet<string>;

interface Verification {
  admit: AdmitLeaseRequest;
  transcriptPages?: number | undefined;
  bucketFillBytes?: number | undefined;
  pages?: PageBufferLookup;
  backing?: PortableBackingPages | undefined;
  sealed: (
    image: V3Image,
    discovery: Discovery,
    verifiedPages?: VerifiedDirectories,
  ) => void;
}

type WorkCounts = Record<string, number>;
type TranscriptMode = "archived" | "portable";
type LeaseReadPhase = "activation" | "admission";
const observedWork = new WeakMap<object, WorkCounts>();
const imageBuffers = new WeakMap<V3Image, PageBufferLookup>();
const openedPages = new WeakMap<V3Image, (id: string) => Buffer | undefined>();
const transcriptModes = new WeakMap<V3Image, TranscriptMode>();
const leaseReadPhases = new WeakMap<V3Image, LeaseReadPhase>();
const digestLoaders = new WeakMap<
  V3Image,
  (collection: Collection, key: string, slot: DigestPointer) => unknown
>();

export function forgetOpenedPages(image: V3Image): void {
  openedPages.delete(image);
}

export function observeV3Work(db: SqlDatabase) {
  const counts = Object.create(null) as WorkCounts;
  observedWork.set(db, counts);
  return {
    snapshot: () => ({ ...counts }),
    reset() {
      for (const kind of Object.keys(counts)) delete counts[kind];
    },
  };
}

export function inheritV3Work(target: object, source: object): void {
  const counts = observedWork.get(source);
  if (counts) observedWork.set(target, counts);
  inheritRowStore(target, source);
}

function incrementWork(counts: WorkCounts, kind: string, amount = 1) {
  return (counts[kind] = (counts[kind] ?? 0) + amount);
}

export function countWork(target: object, kind: string, amount = 1): void {
  const counts = observedWork.get(target);
  if (counts) incrementWork(counts, kind, amount);
}

export function bucketCountOf(root: V3Image["root"]): number {
  return Math.max(
    1,
    root.pages.filter(({ kind }) => kind === "directory").length,
  );
}

export function bucketOf(
  collection: Collection,
  key: string,
  buckets: number,
): number {
  const digest = digestValue([collection, key]).slice(7, 15);
  return (Number.parseInt(digest, 16) & (buckets - 1)) >>> 0;
}

function withLeaseReadPhase<T>(
  image: V3Image,
  phase: LeaseReadPhase,
  read: () => T,
): T {
  if (!observedWork.has(image)) return read();
  const previous = leaseReadPhases.get(image);
  leaseReadPhases.set(image, phase);
  try {
    return read();
  } finally {
    if (previous === undefined) leaseReadPhases.delete(image);
    else leaseReadPhases.set(image, previous);
  }
}

function beginWorkPass(
  image: V3Image,
  phase: TranscriptMode | "tail" | "append" | "publish",
) {
  const counts = observedWork.get(image);
  if (!counts) return undefined;
  const ordinal = incrementWork(counts, `passes.${phase}`);
  incrementWork(counts, "records.start", image.entries.record.size);
  return { counts, frameKey: `frames.${phase}.${ordinal}` };
}

function recoveryImage(
  db: SqlDatabase,
  root: V3Image["root"],
  eventWatermark: number,
  pages?: Verification["pages"],
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
  bucketCount?: number,
): V3Image {
  const buckets = bucketCount ?? bucketCountOf(root);
  const image: V3Image = {
    root,
    entries: {
      block: new Map(),
      control: new Map(),
      comment: new Map(),
      evidence: new Map(),
      issuehead: new Map(),
      lease: new Map(),
      link: new Map(),
      memory: new Map(),
      outcome: new Map(),
      record: new Map(),
      witness: new Map(),
    },
    values: new Map(),
    valueCacheBytes: 0,
    usage: {
      transcript: root.bytes.transcript ?? emptyBytes,
      snapshot: 0,
      directory: emptyBytes * buckets,
    },
    bucketUsage: Array.from({ length: buckets }, () => ({
      snapshot: 0,
      directory: emptyBytes,
    })),
    transcriptPages,
    bucketFillBytes,
    touchedBuckets: new Set(),
    fold: {
      context: "portable",
      incarnations: new Set(),
      restoreEpochs: new Set(),
      approvalIds: new Set(),
    },
    recordFloor: 0,
    head: root.coveredHead,
    eventWatermark,
    tailBytes: 0,
    stale: false,
    staged: [],
    changed: new Set(),
    load: (collection, key) => readV3Value(db, image, collection, key, pages),
  };
  if (pages !== undefined) imageBuffers.set(image, pages);
  inheritV3Work(image, db);
  return image;
}

function activationBytes(
  incarnation: string,
  restoreEpoch: string,
  coveredHead: number,
  time: number,
) {
  const now = new Date(time).toJSON();
  const control = activationStop(incarnation, now);
  if (!control) throw unavailable();
  return canonicalJson({
    format: COMMIT_FORMAT,
    operation: "restore.activate",
    restoreEpoch,
    sequence: coveredHead + 1,
    time,
    control,
    events: [{ type: "lane.stop", actor: "restore", scope: "all", at: now }],
  });
}

function applyActivation(db: SqlDatabase, seal: Seal, image: V3Image) {
  const { root } = image;
  const [row, extra] = openBodyRows(
    db,
    "commit",
    db.all(
      `SELECT sequence, ${BOUNDED_MAC}, CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN body END AS body FROM ${COMMITS} ORDER BY sequence LIMIT 2`,
    ),
    (row) => String(row.sequence),
  );
  if (
    extra ||
    row?.sequence !== image.head + 1 ||
    typeof row.body !== "string" ||
    digestBytes(row.body) !== root.activationDigest ||
    !verifyRow(seal, root.incarnation, row.sequence, row.body, row.mac)
  )
    throw unavailable();
  const identity = foldActivation(db, image, row.body);
  image.tailBytes = Buffer.byteLength(row.body);
  return identity;
}

function activationWrites(
  db: SqlDatabase,
  image: V3Image,
  control: unknown,
  time: number,
  meter: boolean,
): { writes: SlotWrite[]; live: number } {
  const leases = withLeaseReadPhase(image, "activation", () =>
    [...image.entries.lease.keys()].map((subject) => {
      if (meter) countWork(image, "leases.activation");
      const lease = readV3Value(db, image, "lease", subject);
      if (!lease) throw unavailable();
      return [subject, lease] as const;
    }),
  );
  const writes: SlotWrite[] = [];
  let live = 0;
  for (const [subject, lease] of leases) {
    if (lease.releasedAt === undefined && Date.parse(lease.expiresAt) > time) {
      live++;
      writes.push([
        "lease",
        subject,
        {
          value: { ...lease, releasedAt: new Date(time).toISOString() },
        },
      ]);
    }
  }
  for (const key of image.entries.control.keys())
    if (key !== "global") writes.push(["control", key, undefined]);
  writes.push(["control", "global", { value: control }]);
  return { writes, live };
}

function activationWritePlan(db: SqlDatabase, image: V3Image) {
  const activation = activationBytes(
    crypto.randomUUID(),
    crypto.randomUUID(),
    image.head,
    Date.now(),
  );
  const frame = parse(activation);
  if (!isObject(frame) || !isNat(frame.time)) throw unavailable();
  const counted = observedWork.get(image);
  if (counted) observedWork.delete(image);
  try {
    return {
      activation,
      writes: activationWrites(db, image, frame.control, frame.time, false)
        .writes,
    };
  } finally {
    if (counted) observedWork.set(image, counted);
  }
}

export function activationWriteBytes(
  db: SqlDatabase,
  image: V3Image,
  transcriptBytes = image.usage.transcript,
): Usage {
  const { activation, writes } = activationWritePlan(db, image);
  const usage = { ...image.usage, transcript: transcriptBytes };
  const before = usage.transcript;
  countFrame(usage, activation, writes, (collection, key) =>
    image.entries[collection].get(key),
  );
  return {
    transcript: usage.transcript - before,
    snapshot: usage.snapshot - image.usage.snapshot,
    directory: usage.directory - image.usage.directory,
  };
}

export function bucketUsageOf(image: V3Image, buckets: number): BucketUsage[] {
  const usage: Usage = { transcript: 0, snapshot: 0, directory: 0 };
  const bucketed = Array.from({ length: buckets }, () => ({
    snapshot: 0,
    directory: emptyBytes,
  }));
  for (const collection of COLLECTIONS)
    for (const [key, slot] of image.entries[collection])
      countSlot(
        usage,
        collection,
        key,
        slot,
        1,
        bucketOf(collection, key, buckets),
        bucketed,
      );
  return bucketed;
}

export function activationBucketUsage(
  db: SqlDatabase,
  image: V3Image,
  bucketUsage: readonly BucketUsage[],
): BucketUsage[] {
  const { activation, writes } = activationWritePlan(db, image);
  const usage = { ...image.usage };
  const buckets = bucketUsage.map((bucket) => ({ ...bucket }));
  countFrame(
    usage,
    activation,
    writes,
    (collection, key) => image.entries[collection].get(key),
    buckets,
  );
  return buckets;
}

function foldActivation(db: SqlDatabase, image: V3Image, body: string) {
  countWork(image, "frames.activation");
  if (Buffer.byteLength(body) > ACTIVATION_BYTES) throw unavailable();
  const frame = parse(body);
  if (!isObject(frame) || !isObject(frame.control)) throw unavailable();
  const { control, events, operation, restoreEpoch } = frame;
  const { incarnation } = control;
  const sequence = nat(frame.sequence);
  const time = nat(frame.time);
  const fold = image.fold!;
  if (
    frame.format !== COMMIT_FORMAT ||
    operation !== "restore.activate" ||
    sequence === 0 ||
    sequence !== image.head + 1 ||
    typeof incarnation !== "string" ||
    typeof restoreEpoch !== "string" ||
    !storedControl({ ...control, incarnation: restoreEpoch }) ||
    !Array.isArray(events) ||
    activationBytes(incarnation, restoreEpoch, sequence - 1, time) !== body ||
    !sealedAuthorityValid("control", "global", control) ||
    fold.incarnations.has(incarnation) ||
    fold.restoreEpochs.has(restoreEpoch)
  )
    throw unavailable();
  const { writes, live } = activationWrites(db, image, control, time, true);
  if (live > RESTORE_LEASES) throw unavailable();
  countFrame(
    image.usage,
    body,
    writes,
    (collection, key) => image.entries[collection].get(key),
    image.bucketUsage,
  );
  fold.incarnations.add(incarnation);
  fold.restoreEpochs.add(restoreEpoch);
  fold.segmentIncarnation = incarnation;
  fold.segmentEpoch = restoreEpoch;
  fold.pending = { sequence, time, digest: digestBytes(body) };
  apply(image, { events }, sequence, writes);
  return { incarnation, restoreEpoch };
}

function restoreTime(value: unknown): value is number {
  return isNat(value) && /^\d{4}-/.test(new Date(value).toJSON() ?? "");
}

function foldPromote(
  image: V3Image,
  body: string,
  frame: Record<string, unknown>,
  mode: FoldMode,
) {
  countWork(image, "frames.promotion");
  const fold = image.fold!;
  const { pending } = fold;
  const { activationDigest, approval, operation, sequence, time } = frame;
  if (
    !pending ||
    sequence !== pending.sequence + 1 ||
    Buffer.byteLength(body) > 4096 ||
    keysOf(frame) !==
      "activationDigest,approval,events,format,operation,outcome,sequence,time" ||
    activationDigest !== pending.digest ||
    !restoreTime(time) ||
    !isObject(approval) ||
    keysOf(approval) !== "approvedAt,approver,expiresAt,id,operationDigest"
  )
    throw unavailable();
  const { id, operationDigest, approver, approvedAt, expiresAt } = approval;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      id,
    ) ||
    operationDigest !== digestValue([operation, activationDigest]) ||
    !isDigest(approver) ||
    !restoreTime(approvedAt) ||
    !restoreTime(expiresAt) ||
    approvedAt < pending.time ||
    approvedAt > time ||
    time >= expiresAt ||
    expiresAt - approvedAt > 600_000 ||
    fold.approvalIds.has(id)
  )
    throw unavailable();
  const events = [
    { type: operation, actor: "owner", at: new Date(time).toISOString() },
  ];
  const archived = mode !== "live";
  const outcome = promoteOutcome(frame.outcome, time, sequence, archived);
  if (
    !outcome ||
    image.entries.outcome.has(outcome.id) ||
    storedCanonical(frame.events) !== canonicalJson(events)
  )
    throw unavailable();
  const writes: SlotWrite[] = [
    ["outcome", outcome.id, { value: { outcome, time } }],
  ];
  const transcript = archived ? body : canonicalJson(archive(body));
  countFrame(
    image.usage,
    transcript,
    writes,
    () => undefined,
    image.bucketUsage,
  );
  fold.approvalIds.add(id);
  delete fold.pending;
  apply(image, { events }, sequence, writes);
}

function foldResume(
  image: V3Image,
  body: string,
  frame: Record<string, unknown>,
  mode: FoldMode,
) {
  countWork(image, "frames.resume");
  const fold = image.fold!;
  const { approval, controlEpoch, operation, sequence, time } = frame;
  if (
    fold.pending ||
    sequence !== image.head + 1 ||
    Buffer.byteLength(body) > 4096 ||
    keysOf(frame) !==
      "approval,controlEpoch,events,format,operation,outcome,sequence,time" ||
    operation !== RESUME_OPERATION ||
    !isNat(controlEpoch) ||
    !restoreTime(time) ||
    !isObject(approval) ||
    keysOf(approval) !== "approvedAt,approver,expiresAt,id,operationDigest"
  )
    throw unavailable();
  const raw = image.load("control", "global");
  const stopped =
    raw === undefined || !storedControl(raw)
      ? undefined
      : (raw as LaneControlGlobal);
  if (
    stopped === undefined ||
    !sealedAuthorityValid("control", "global", stopped) ||
    stopped.stopAll === null ||
    stopped.epoch !== controlEpoch
  )
    throw unavailable();
  const at = new Date(time).toISOString();
  const { id, operationDigest, approver, approvedAt, expiresAt } = approval;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      id,
    ) ||
    operationDigest !== digestValue([RESUME_OPERATION, digestValue(stopped)]) ||
    !isDigest(approver) ||
    !restoreTime(approvedAt) ||
    !restoreTime(expiresAt) ||
    approvedAt < Date.parse(stopped.stopAll) ||
    approvedAt > time ||
    time >= expiresAt ||
    expiresAt - approvedAt > 600_000 ||
    fold.approvalIds.has(id)
  )
    throw unavailable();
  const events = [{ type: RESUME_OPERATION, actor: "owner", at }];
  const outcome = resumeOutcome(frame.outcome, time, sequence, mode !== "live");
  if (
    !outcome ||
    image.entries.outcome.has(outcome.id) ||
    storedCanonical(frame.events) !== canonicalJson(events)
  )
    throw unavailable();
  const transition =
    hosted.workRecords?.lanes === undefined
      ? undefined
      : hosted.records("work").lanes.transition(
          stopped,
          undefined,
          { action: "resume", scope: { all: true } },
          { project: stopped.incarnation, policyIdentity: approver, now: at },
          {
            status: "verified",
            project: stopped.incarnation,
            policyIdentity: approver,
            scope: { all: true },
            incarnation: stopped.incarnation,
            epoch: stopped.epoch,
            expiresAt: new Date(expiresAt).toISOString(),
          },
        );
  const resumed =
    transition === undefined
      ? replayResume(stopped, at, new Date(expiresAt).toISOString())
      : transition.ok
        ? transition.result.candidate.global
        : undefined;
  if (!resumed) throw unavailable();
  if (!sealedAuthorityValid("control", "global", resumed)) throw unavailable();
  const writes: SlotWrite[] = [
    ["control", "global", { value: resumed }],
    ["outcome", outcome.id, { value: { outcome, time } }],
  ];
  const transcript = mode !== "live" ? body : canonicalJson(archive(body));
  countFrame(
    image.usage,
    transcript,
    writes,
    (collection, key) => image.entries[collection].get(key),
    image.bucketUsage,
  );
  fold.approvalIds.add(id);
  apply(image, { events }, sequence, writes);
}

export function recoverV3(
  db: SqlDatabase,
  seal: Seal,
  verification: PortableVerification,
): V3Image;
export function recoverV3(
  db: SqlDatabase,
  seal: Seal,
  verification: Verification & { readonly portableTranscript?: never },
  options?: { through: number },
): V3Image;
export function recoverV3(
  db: SqlDatabase,
  seal: Seal,
  verification: Verification | PortableVerification,
  { through }: { through?: number } = {},
): V3Image {
  if ("portableTranscript" in verification)
    return recoverPortableV3(db, verification);
  const root = readV3Root(db, seal);
  const byId = new Map(root.pages.map((page) => [page.id, page]));
  const backing = verification.backing;
  const backed = (page: Page) => backing?.pins.get(page.id) === page.hash;
  let headerRows: ReturnType<SqlDatabase["all"]>;
  try {
    headerRows = db.all(
      `SELECT id, ${PLAINTEXT_BODY_BYTES} AS bytes FROM ${PAGES} LIMIT ${ROSTER_PAGES + 1}`,
    );
  } catch (error) {
    if (
      backing === undefined ||
      !(error instanceof Error) ||
      !/no such table/i.test(error.message)
    )
      throw error;
    headerRows = [];
  }
  const headers = new Map(
    headerRows.map(({ id, bytes }) => [String(id), Number(bytes)]),
  );
  for (const page of root.pages) {
    if (backed(page)) {
      const body = backing!.pages.get(page.id);
      if (body === undefined || Buffer.byteLength(body) !== page.bytes)
        throw unavailable();
      const sqlBytes = headers.get(page.id);
      if (sqlBytes !== undefined && sqlBytes !== page.bytes)
        throw unavailable();
    } else if (headers.get(page.id) !== page.bytes) throw unavailable();
  }
  for (const id of headers.keys()) if (!byId.has(id)) throw unavailable();
  const snapshotIds = new Map(
    root.pages
      .filter((page) => page.kind === "snapshot")
      .map((page) => [page.id, page]),
  );
  const pageBuffers =
    backing === undefined && verification.pages === undefined
      ? undefined
      : createBoundedBufferLookup((id) => {
          const direct = verification.pages?.get(id);
          if (direct !== undefined) return direct;
          const page = snapshotIds.get(id);
          if (!page || backing === undefined || !backed(page)) return undefined;
          const body = backing.pages.get(id);
          return typeof body === "string" ? Buffer.from(body) : undefined;
        });
  const image = recoveryImage(
    db,
    root,
    root.eventWatermark,
    pageBuffers,
    verification.transcriptPages,
    verification.bucketFillBytes,
  );
  image.fold!.context = "rooted";
  const readDirectoryBody = (id: string) => {
    try {
      const row = db.get(
        `SELECT CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN body END AS body FROM ${PAGES} WHERE id=?`,
        [id],
      );
      return openRow(db, "page", id, row?.body);
    } catch (error) {
      if (
        backing === undefined ||
        !(error instanceof Error) ||
        !/no such table/i.test(error.message)
      )
        throw error;
      return undefined;
    }
  };
  const buckets = bucketCountOf(root);
  const verifiedPages = new Set<string>();
  for (const page of root.pages) {
    if (page.kind !== "directory") continue;
    let prior = ["", ""] as [string, string];
    const body =
      backing !== undefined && backed(page)
        ? backing.pages.get(page.id)
        : readDirectoryBody(page.id);
    if (typeof body !== "string" || digestBytes(body) !== page.hash)
      throw unavailable();
    verifiedPages.add(page.id);
    const list = parse(body);
    if (!Array.isArray(list)) throw unavailable();
    const entries = list.map((entry) => directoryEntry(entry, byId));
    const ends = [entries[0], entries.at(-1)].map((entry) =>
      entry === undefined ? null : [entry.collection, entry.key],
    );
    if (
      storedCanonical(entries) !== body ||
      entries.length !== page.count ||
      storedCanonical(ends) !== storedCanonical([page.first, page.last])
    )
      throw unavailable();
    for (const { collection, key, ...slot } of entries) {
      if (
        collection < prior[0] ||
        (collection === prior[0] && key <= prior[1]) ||
        bucketOf(collection, key, buckets) !== page.ordinal
      )
        throw unavailable();
      prior = [collection, key];
      image.entries[collection].set(key, slot);
      countSlot(
        image.usage,
        collection,
        key,
        slot,
        1,
        page.ordinal,
        image.bucketUsage,
      );
      if (collection === "record")
        image.recordFloor = Math.max(image.recordFloor, recordNumber(key));
    }
  }
  if (root.activationDigest !== undefined) {
    if (through !== undefined) throw unavailable();
    verification.sealed(image, { current: true }, verifiedPages);
    const { incarnation, restoreEpoch } = applyActivation(db, seal, image);
    if (incarnation !== root.incarnation || restoreEpoch !== root.restoreEpoch)
      throw unavailable();
    image.changed.clear();
    return image;
  }
  const upper = through === undefined ? "" : " AND sequence<=?";
  const rows = openBodyRows(
    db,
    "commit",
    db.all(
      `SELECT sequence, ${BOUNDED_MAC}, CASE WHEN sum(${PLAINTEXT_BODY_BYTES}) OVER (ORDER BY sequence)<=${TAIL_BYTES} THEN body END AS body FROM (SELECT sequence, body, mac FROM ${COMMITS} WHERE sequence>?${upper} ORDER BY sequence LIMIT ${TAIL_ROWS + 1}) ORDER BY sequence`,
      through === undefined ? [root.coveredHead] : [root.coveredHead, through],
    ),
    (row) => String(row.sequence),
  );
  if (rows.length > TAIL_ROWS) throw unavailable();
  for (const { sequence, body, mac } of rows)
    if (!verifyRow(seal, root.incarnation, sequence, body, mac))
      throw unavailable();
  const first =
    root.generation === 2 && rows[0] ? parse(String(rows[0].body)) : undefined;
  verification.sealed(
    image,
    {
      current: isObject(first) && first.operation === "restore.activate",
    },
    verifiedPages,
  );
  const verify = (row: Frame) => verifyLeaseFrame(db, image, row, verification);
  const pass = beginWorkPass(image, "tail");
  for (const { sequence, body } of rows) {
    if (pass) incrementWork(pass.counts, pass.frameKey);
    foldRow(image, sequence, body, verify, db);
  }
  const { pending, segmentIncarnation, segmentEpoch } = image.fold!;
  if (
    pending ||
    (segmentEpoch !== undefined &&
      (segmentIncarnation !== root.incarnation ||
        segmentEpoch !== root.restoreEpoch))
  )
    throw unavailable();
  image.changed.clear();
  return image;
}

interface PortableVerification {
  admit: AdmitLeaseRequest;
  manifest: VerifiedManifest;
  portableTranscript: string | Iterable<string>;
  loadPage?: (id: string) => string | undefined;
  inspectTranscript?: (body: string, frames: readonly unknown[]) => void;
}

export function recoverPortableTranscript(
  db: SqlDatabase,
  portableTranscript: string | Iterable<string>,
  admit: AdmitLeaseRequest,
  loadPage?: (id: string) => string | undefined,
  inspectTranscript?: (body: string, frames: readonly unknown[]) => void,
): V3Image {
  const bodies =
    typeof portableTranscript === "string"
      ? [portableTranscript]
      : portableTranscript;
  return foldTranscriptPages(
    db,
    bodies,
    "portable",
    admit,
    undefined,
    inspectTranscript,
    undefined,
    loadPage,
  );
}

function recoverPortableV3(
  db: SqlDatabase,
  {
    admit,
    manifest,
    portableTranscript,
    loadPage,
    inspectTranscript,
  }: PortableVerification,
): V3Image {
  if (!isVerifiedManifest(manifest)) throw unavailable();
  let count = 0;
  const checked = function* () {
    const iterable =
      typeof portableTranscript === "string"
        ? [portableTranscript]
        : portableTranscript;
    for (const body of iterable) {
      const member = manifest.transcripts[count];
      if (
        !member ||
        Buffer.byteLength(body) !== member.bytes ||
        digestBytes(body) !== member.hash
      )
        throw unavailable();
      count++;
      yield body;
    }
    if (count !== manifest.transcripts.length) throw unavailable();
  };
  return foldTranscriptPages(
    db,
    checked(),
    "portable",
    admit,
    undefined,
    inspectTranscript,
    manifest.members.filter(({ id }) => id.startsWith("directory:")).length,
    loadPage,
  );
}

type FoldMode = "live" | "archived" | "portable";

function createLruCache<K, V>(
  maxEntries: number,
  load: (key: K) => V | undefined,
) {
  const cache = new Map<K, V>();
  return (key: K): V | undefined => {
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const loaded = load(key);
    if (loaded === undefined) return undefined;
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, loaded);
    return loaded;
  };
}

function extractFrameValue(
  frame: Record<string, unknown>,
  collection: Collection,
  key: string,
): unknown {
  if (collection === "record" && Array.isArray(frame.changes)) {
    const found = frame.changes.find(
      (change): change is { key: string; value: { value?: unknown } } =>
        isObject(change) &&
        change.key === key &&
        isObject(change.value) &&
        "value" in change.value,
    );
    return found?.value.value;
  }
  if (
    collection === "lease" &&
    isObject(frame.lease) &&
    frame.lease.subject === key
  )
    return frame.lease;
  if (collection === "witness" && isObject(frame.witness))
    return { lease: frame.lease, witness: frame.witness };
  if (collection === "evidence" && frame.evidence !== undefined)
    return decodeEvidence(canonicalJson(frame.evidence));
  if (
    collection === "outcome" &&
    isObject(frame.outcome) &&
    frame.outcome.id === key &&
    isNat(frame.time)
  ) {
    const rawOutcome = frame.outcome;
    if ("result" in rawOutcome || !("resultDigest" in rawOutcome))
      return {
        ...(frame.lease ? { lease: frame.lease } : {}),
        outcome: rawOutcome,
        time: frame.time,
      };
    const { resultDigest: _digest, ...receipt } = rawOutcome;
    let result: unknown;
    if (
      (frame.operation === "issue.comment" ||
        frame.operation === "issue.link") &&
      Array.isArray(frame.events) &&
      isObject(frame.events[0])
    ) {
      const ev = frame.events[0];
      const checkedActor = validators.validateActor(ev.actor);
      const match =
        typeof ev.key === "string"
          ? /^(?:comment|link):(work-\d+):(\d+)$/.exec(ev.key)
          : null;
      if (checkedActor.ok && match && typeof ev.prefix === "string") {
        const floor = Number(match[2]) - 1;
        if (frame.operation === "issue.comment" && typeof ev.body === "string")
          result = commentEffect({
            generation:
              typeof ev.generation === "number" ? ev.generation : undefined,
            id: match[1]!,
            body: ev.body,
            actor: checkedActor.value,
            floor,
            time: frame.time,
            prefix: ev.prefix,
          }).result;
        else if (
          frame.operation === "issue.link" &&
          typeof ev.relation === "string" &&
          typeof ev.url === "string"
        )
          result = linkEffect({
            id: match[1]!,
            relation: ev.relation,
            url: ev.url,
            actor: checkedActor.value,
            floor,
            time: frame.time,
            prefix: ev.prefix,
          }).result;
      }
    } else if (
      frame.operation === "issue.create" &&
      Array.isArray(frame.events) &&
      isObject(frame.events[0]) &&
      isObject(frame.events[0].value)
    ) {
      const val = frame.events[0].value;
      const number = Number(String(frame.events[0].key).slice(1));
      if (isNat(number))
        result = createdResult(frame as unknown as Frame, number, val);
    }
    if (result !== undefined)
      return {
        ...(frame.lease ? { lease: frame.lease } : {}),
        outcome: { ...receipt, result },
        time: frame.time,
      };
  }
  if (
    (collection === "comment" || collection === "link") &&
    Array.isArray(frame.events) &&
    isObject(frame.events[0])
  ) {
    const ev = frame.events[0];
    if (/^[cl]\d+$/.test(key) && typeof ev.key === "string") {
      const floor = Number(ev.key.split(":")[2]);
      return Number.isSafeInteger(floor) ? { floor } : undefined;
    }
    const match = /^[cl](\d+)\.(\d+)$/.exec(key);
    if (match && isNat(frame.time) && typeof ev.prefix === "string") {
      const id = `work-${match[1]}`;
      const checkedActor = validators.validateActor(ev.actor);
      if (!checkedActor.ok) return undefined;
      const floor = Number(match[2]) - 1;
      if (collection === "comment" && typeof ev.body === "string")
        return commentEffect({
          id,
          body: ev.body,
          actor: checkedActor.value,
          floor,
          time: frame.time,
          prefix: ev.prefix,
        }).writes[0]?.value;
      if (
        collection === "link" &&
        typeof ev.relation === "string" &&
        typeof ev.url === "string"
      )
        return linkEffect({
          id,
          relation: ev.relation,
          url: ev.url,
          actor: checkedActor.value,
          floor,
          time: frame.time,
          prefix: ev.prefix,
        }).writes[0]?.value;
    }
  }
  return undefined;
}

function createDigestLoader(
  loadPage: (id: string) => string | undefined,
  pageStarts: readonly number[],
  bucketCount: number,
) {
  const dirCache = createLruCache(2, (ordinal: number) => {
    const body = loadPage(`directory:${ordinal}`);
    if (typeof body !== "string") return undefined;
    const list = parse(body);
    if (!Array.isArray(list)) return undefined;
    const entries = new Map<string, Record<string, unknown>>();
    for (const item of list) {
      if (
        isObject(item) &&
        typeof item.collection === "string" &&
        typeof item.key === "string"
      )
        entries.set(`${item.collection}:${item.key}`, item);
    }
    return entries;
  });
  const snapshotCache = createLruCache(2, (ordinal: number) => {
    const body = loadPage(`snapshot:${ordinal}`);
    return typeof body === "string" ? Buffer.from(body) : undefined;
  });
  const transcriptCache = createLruCache(2, (ordinal: number) => {
    const body = loadPage(`transcript:${ordinal}`);
    return typeof body === "string" ? transcriptPageFrames(body) : undefined;
  });
  return (collection: Collection, key: string, slot: DigestPointer) => {
    const ordinal = bucketOf(collection, key, bucketCount);
    const entry = dirCache(ordinal)?.get(`${collection}:${key}`);
    if (
      entry &&
      entry.digest === slot.digest &&
      entry.length === slot.length &&
      isNat(entry.offset) &&
      isNat(entry.length)
    ) {
      const snap = snapshotCache(ordinal);
      const slice = snap?.subarray(entry.offset, entry.offset + entry.length);
      if (
        slice &&
        slice.byteLength === slot.length &&
        digestBytes(slice) === slot.digest
      ) {
        const text = readStored(() =>
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            slice,
          ),
        );
        const value = parse(text);
        if (storedCanonical(value) === text) return value;
      }
    }
    if (slot.transcriptPage !== undefined && slot.sequence !== undefined) {
      const frames = transcriptCache(slot.transcriptPage);
      const start = pageStarts[slot.transcriptPage];
      if (frames && start !== undefined) {
        const raw = frames[slot.sequence - start];
        if (isObject(raw)) {
          const value = extractFrameValue(raw, collection, key);
          if (value !== undefined) {
            const canonical = storedCanonical(value);
            if (digestBytes(canonical) === slot.digest) return parse(canonical);
          }
        }
      }
    }
    return undefined;
  };
}

function canonicalArraySlices(body: string): string[] {
  if (body.length <= 2) return [];
  const slices: string[] = [];
  let start = 1;
  let depth = 0;
  let inString = false;
  for (let i = 1; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (inString) {
      if (ch === 0x5c) i++;
      else if (ch === 0x22) inString = false;
      continue;
    }
    if (ch === 0x22) inString = true;
    else if (ch === 0x7b || ch === 0x5b) depth++;
    else if (ch === 0x7d || ch === 0x5d) {
      depth--;
      if (depth < 0) {
        slices.push(body.slice(start, i));
        break;
      }
    } else if (ch === 0x2c && depth === 0) {
      slices.push(body.slice(start, i));
      start = i + 1;
    }
  }
  return slices;
}

function foldTranscriptIterable(
  db: SqlDatabase,
  frames: Iterable<unknown>,
  mode: Exclude<FoldMode, "live">,
  admit: AdmitLeaseRequest,
  context?: { root: V3Image["root"]; boundary?: number },
  bucketCount = 1,
  paging?: {
    loader: (
      collection: Collection,
      key: string,
      slot: DigestPointer,
    ) => unknown;
    cursor: { page: number };
  },
  preEncoded?: { text: string | undefined },
): V3Image {
  const image = recoveryImage(
    db,
    genesis("portable", "portable"),
    0,
    undefined,
    undefined,
    undefined,
    bucketCount,
  );
  if (paging) digestLoaders.set(image, paging.loader);
  const pass = beginWorkPass(image, mode);
  if (pass) transcriptModes.set(image, mode);
  const fold = image.fold!;
  const boundary = context?.boundary ?? 0;
  if (context) {
    fold.context = "rooted";
    if (!boundary) {
      fold.segmentIncarnation = context.root.incarnation as string;
      fold.incarnations.add(fold.segmentIncarnation);
    }
  }
  const verification = { admit, pages: new Map<string, Buffer>() };
  const verify = (frame: Frame) =>
    verifyLeaseFrame(db, image, frame, verification);
  const marker = {
    format: COMMIT_FORMAT,
    operation: "fixture.note",
    time: 0,
    events: [],
  };
  let index = 0;
  for (const raw of frames) {
    index++;
    if (pass) incrementWork(pass.counts, pass.frameKey);
    const frame: unknown = raw;
    const rowMode = index < boundary ? "portable" : mode;
    const portable = rowMode === "portable";
    if (!isObject(frame) || (portable && frame.operation === marker.operation))
      throw unavailable();
    const placeholder = portable && Object.keys(frame).join() === "sequence";
    const body = placeholder ? { ...marker, ...frame } : frame;
    const text = placeholder
      ? storedCanonical(body)
      : (preEncoded?.text ?? storedCanonical(body));
    foldRow(
      image,
      index,
      text,
      verify,
      db,
      rowMode,
      paging?.cursor.page,
      preEncoded !== undefined &&
        isObject(body) &&
        withinDepth(body, MAX_JSON_DEPTH)
        ? body
        : undefined,
    );
  }
  if (fold.pending) throw unavailable();
  image.changed.clear();
  return image;
}

export function foldTranscript(
  db: SqlDatabase,
  frames: readonly unknown[],
  mode: Exclude<FoldMode, "live">,
  admit: AdmitLeaseRequest,
  context?: { root: V3Image["root"]; boundary?: number },
): V3Image {
  return foldTranscriptIterable(db, frames, mode, admit, context);
}

export function transcriptPageFrames(body: string): unknown[] {
  if (Buffer.byteLength(body) > PAGE_BYTES) throw unavailable();
  const frames = parse(body, MAX_JSON_DEPTH + 1);
  if (!Array.isArray(frames) || storedCanonical(frames) !== body)
    throw unavailable();
  return frames;
}

export function foldTranscriptPages(
  db: SqlDatabase,
  pages: Iterable<string>,
  mode: Exclude<FoldMode, "live">,
  admit: AdmitLeaseRequest,
  context?: { root: V3Image["root"]; boundary?: number },
  inspect?: (body: string, frames: readonly unknown[]) => void,
  bucketCount?: number,
  loadPage?: (id: string) => string | undefined,
): V3Image {
  const effectiveLoader =
    loadPage ??
    (Array.isArray(pages)
      ? (id: string) => {
          if (!id.startsWith("transcript:")) return undefined;
          const ord = Number(id.slice("transcript:".length));
          return Number.isSafeInteger(ord)
            ? (pages[ord] as string | undefined)
            : undefined;
        }
      : undefined);
  const pageStarts: number[] = [];
  const cursor = { page: 0 };
  const preEncoded = { text: undefined as string | undefined };
  const paging = effectiveLoader
    ? {
        loader: createDigestLoader(
          effectiveLoader,
          pageStarts,
          bucketCount ?? 1,
        ),
        cursor,
      }
    : undefined;
  const frames = function* () {
    let ordinal = 0;
    let seq = 0;
    for (const body of pages) {
      const page = transcriptPageFrames(body);
      inspect?.(body, page);
      const slices = canonicalArraySlices(body);
      pageStarts[ordinal] = seq + 1;
      cursor.page = ordinal;
      for (let i = 0; i < page.length; i++) {
        seq++;
        preEncoded.text = slices.length === page.length ? slices[i] : undefined;
        yield page[i]!;
      }
      ordinal++;
    }
  };
  return foldTranscriptIterable(
    db,
    frames(),
    mode,
    admit,
    context,
    bucketCount,
    paging,
    preEncoded,
  );
}

export function transcriptDigestOf(bodies: readonly string[]): string {
  if (bodies.length === 1) return digestBytes(bodies[0]!);
  return digestValue(bodies.map((body) => digestBytes(body)));
}

function foldRow(
  image: V3Image,
  sequence: unknown,
  body: unknown,
  verify?: (frame: Frame) => Frame,
  db?: SqlDatabase,
  mode: FoldMode = "live",
  transcriptPage?: number,
  preParsed?: Record<string, unknown>,
) {
  const frame =
    preParsed ?? (typeof body === "string" ? parse(body) : undefined);
  if (
    sequence !== image.head + 1 ||
    typeof body !== "string" ||
    !isObject(frame) ||
    (preParsed === undefined && storedCanonical(frame) !== body) ||
    frame.format !== COMMIT_FORMAT ||
    frame.sequence !== sequence
  )
    throw unavailable();
  if (image.fold?.pending || restoreFrame(frame)) {
    const { root } = image;
    if (!db) throw unavailable();
    if (frame.operation === "restore.promote")
      foldPromote(image, body, frame, mode);
    else if (
      !image.fold?.pending &&
      frame.operation === "restore.activate" &&
      (mode !== "live" ||
        (root.generation === 2 &&
          sequence === root.coveredHead + 1 &&
          generationTwoProof(root, digestBytes(body))))
    )
      foldActivation(db, image, body);
    else throw unavailable();
    image.tailBytes += Buffer.byteLength(body);
    return;
  }
  if (frame.operation === RESUME_OPERATION) {
    foldResume(image, body, frame, mode);
    image.tailBytes += Buffer.byteLength(body);
    return;
  }
  if (
    !validShape(frame) ||
    authorityFault(frame, mode !== "live") !== undefined
  )
    throw unavailable();
  countWork(image, "frames.ordinary");
  const { record } = image.entries;
  const read = (key: string) => record.get(key);
  const records = verifyRecordFrame(
    frame,
    image.recordFloor,
    read,
    unavailable,
    image.load,
  );
  let done: Frame = verify ? verify(frame) : frame;
  if (frame.basis !== undefined) {
    const error = refusalOf(
      image,
      frame,
      claimEffect,
      renewEffect,
      releaseEffect,
    );
    if (error === undefined) throw unavailable();
    const { resultDigest: _digest, ...receipt } = frame.outcome!;
    done = {
      ...done,
      outcome: parse(
        storedCanonical({ ...receipt, result: error }),
      ) as NonNullable<Frame["outcome"]>,
    };
  }
  if (
    records.result !== undefined &&
    done.outcome?.resultDigest !== undefined
  ) {
    const { resultDigest: _digest, ...receipt } = done.outcome;
    done = {
      ...done,
      outcome: parse(
        storedCanonical({ ...receipt, result: records.result }),
      ) as NonNullable<Frame["outcome"]>,
    };
  }
  const rawWrites = ordinaryWrites(
    done,
    records.changes,
    records.comments,
    records.links,
    records.evidence,
    records.memory,
    records.blocks,
    records.heads,
  );
  const discardValues = digestLoaders.has(image);
  const cachedEntries: [string, DigestPointer, unknown][] = [];
  const writes: SlotWrite[] = discardValues
    ? rawWrites.map(([collection, key, slot]) => {
        const entry =
          slot === undefined
            ? undefined
            : digestPointerFor(
                collection,
                key,
                slot,
                nat(sequence),
                transcriptPage,
                done.operation,
              );
        if (!entry) return [collection, key, slot];
        if (entry.cache)
          cachedEntries.push([
            `${collection}:${key}`,
            entry.pointer,
            entry.value,
          ]);
        return [collection, key, entry.pointer];
      })
    : rawWrites;
  let archived = String(body);
  if (mode === "live") archived = canonicalJson(archive(archived));
  else if (mode === "portable" && frame.operation === "fixture.note")
    archived = canonicalJson({ sequence });
  countFrame(
    image.usage,
    archived,
    writes,
    (collection, key) => image.entries[collection].get(key),
    image.bucketUsage,
  );
  apply(image, done, nat(sequence), writes, transcriptPage, cachedEntries);
  image.recordFloor = records.floor;
  image.tailBytes += Buffer.byteLength(String(body));
}

export function publishV3(image: V3Image) {
  const pass = beginWorkPass(image, "publish");
  for (const [sequence, body] of image.staged) {
    if (pass) incrementWork(pass.counts, pass.frameKey);
    foldRow(image, sequence, body);
  }
  image.staged.length = 0;
  image.stale = false;
}

export function provisionV3(
  db: SqlDatabase,
  seal: Seal,
  legacyMarker: boolean,
  verification: Verification & { readonly portableTranscript?: never },
  binding?: { readonly project: string; readonly identity: string },
) {
  return db.transaction(() => {
    if (legacyMarker || hasV2Data(db, undefined, undefined))
      throw fail("INPUT_CONFLICT", "Cloud v3 requires a fresh project");
    if (!priorV3Tables.some((table) => hasTable(db, table))) {
      for (const [table, definition] of Object.entries(schema))
        db.exec(`CREATE TABLE ${table} ${definition}`);
      for (const page of pages)
        db.run(`INSERT INTO ${PAGES} VALUES (?, ?)`, [
          page.id,
          sealBody(db, "page", page.id, page.body),
        ]);
      const body = canonicalJson(
        genesis(crypto.randomUUID(), crypto.randomUUID()),
      );
      db.run(`INSERT INTO ${ROOT} VALUES (1, ?, ?)`, [
        body,
        signRoot(seal, body),
      ]);
    }
    if (binding !== undefined)
      bindProjectIdentity(db, seal, binding.project, binding.identity);
    return recoverV3(db, seal, verification);
  });
}

export function activateV3(
  db: SqlDatabase,
  seal: Seal,
  imported: V3Image,
  projection: ReturnType<typeof checkpointRoster>,
  published: ReadonlyMap<string, string> | { readonly stageTable: string },
  publicDigest: string,
  validateBucketPages = false,
  portable?: {
    readonly r2Key: string;
    readonly manifestHash: string;
    readonly pins: ReadonlyMap<string, string>;
  },
) {
  const base = genesis(crypto.randomUUID(), crypto.randomUUID());
  const transcriptHashes = projection.pages
    .filter(({ kind }) => kind === "transcript")
    .map(({ hash }) => hash);
  const root = {
    ...base,
    ...projection,
    publicDigest,
    generation: 1,
    parentDigest: digestValue(base),
    coveredHead: imported.head,
    eventWatermark: imported.eventWatermark,
    transcriptDigest:
      transcriptHashes.length === 1
        ? transcriptHashes[0]!
        : digestValue(transcriptHashes),
  };
  const activation = activationBytes(
    root.incarnation,
    root.restoreEpoch,
    root.coveredHead,
    Date.now(),
  );
  const frame = parse(activation);
  if (!isObject(frame) || !isNat(frame.time)) throw unavailable();
  const counted = observedWork.get(imported);
  if (counted) observedWork.delete(imported);
  let activationResult: ReturnType<typeof activationWrites>;
  try {
    activationResult = activationWrites(
      db,
      imported,
      frame.control,
      frame.time,
      false,
    );
  } finally {
    if (counted) observedWork.set(imported, counted);
  }
  if (activationResult.live > RESTORE_LEASES)
    throw fail(
      "RESTORE_TOO_LARGE",
      `Too many live claims (limit ${RESTORE_LEASES}). Release finished claims on the source project and export again.`,
    );
  if (validateBucketPages) {
    const usage = { ...imported.usage };
    const bucketUsage = imported.bucketUsage.map((bucket) => ({ ...bucket }));
    countFrame(
      usage,
      activation,
      activationResult.writes,
      (collection, key) => imported.entries[collection].get(key),
      bucketUsage,
    );
    if (
      bucketUsage.some(
        (bucket) =>
          bucket.snapshot > PAGE_BYTES || bucket.directory > PAGE_BYTES,
      )
    )
      throw fail(
        "RESTORE_TOO_LARGE",
        "The restored history is too large to activate",
      );
  }
  const body = canonicalJson({
    ...root,
    activationDigest: digestBytes(activation),
  });
  for (const [table, definition] of Object.entries(schema))
    if (portable === undefined || table !== PAGES)
      db.exec(`CREATE TABLE ${table} ${definition}`);
  if (portable === undefined) {
    if ("stageTable" in published)
      db.run(
        `INSERT INTO ${PAGES} SELECT id, body FROM ${published.stageTable} WHERE id NOT LIKE 'stream:%'`,
      );
    else
      for (const [id, page] of published)
        db.run(`INSERT INTO ${PAGES} VALUES (?, ?)`, [
          id,
          sealBody(db, "page", id, page),
        ]);
  } else {
    publishPortableBacking(
      db,
      body,
      portable.r2Key,
      portable.manifestHash,
      canonicalJson(
        root.pages
          .filter((page) => portable.pins.get(page.id) === page.hash)
          .map(({ id, hash }) => [id, hash]),
      ),
    );
    const entries = "stageTable" in published ? [] : [...published];
    const overlay = entries.filter(
      ([id, page]) => portable.pins.get(id) !== digestBytes(page),
    );
    if (overlay.length > 0) db.exec(`CREATE TABLE ${PAGES} ${PAGE_SCHEMA}`);
    for (const [id, page] of overlay)
      db.run(`INSERT INTO ${PAGES} VALUES (?, ?)`, [
        id,
        sealBody(db, "page", id, page),
      ]);
  }
  db.run(`INSERT INTO ${ROOT} VALUES (1, ?, ?)`, [body, signRoot(seal, body)]);
  const sequence = imported.head + 1;
  db.run(`INSERT INTO ${COMMITS} VALUES (?, ?, ?)`, [
    sequence,
    sealBody(db, "commit", String(sequence), activation),
    signRow(seal, root.incarnation, sequence, activation),
  ]);
}

export const entryDigest = (
  digest: string | null,
  revision?: number,
  updatedAt?: string,
) =>
  revision === undefined
    ? digest
    : digestValue(
        updatedAt === undefined
          ? [revision, digest]
          : [revision, digest, updatedAt],
      );

export function viewV3(image: V3Image) {
  const digest = (slot: Slot) =>
    "deleted" in slot
      ? entryDigest(null, slot.revision)
      : entryDigest(
          "value" in slot ? digestValue(slot.value) : slot.digest,
          slot.revision,
          slot.updatedAt,
        );
  return {
    ...image.root,
    image: {
      head: image.head,
      eventWatermark: image.eventWatermark,
      ...Object.fromEntries(
        COLLECTIONS.map((name) => [
          name,
          Object.fromEntries(
            [...image.entries[name]].map(([key, slot]) => [key, digest(slot)]),
          ),
        ]),
      ),
    },
  };
}

function cacheValue(
  image: V3Image,
  cacheKey: string,
  slot: Slot,
  value: unknown,
  size: number,
) {
  const cap = image.valueCacheMaxBytes ?? VALUE_CACHE_BYTES_MAX;
  if (size > cap) return;
  let bytes = image.valueCacheBytes ?? 0;
  const prior = image.values.get(cacheKey);
  if (prior !== undefined) {
    bytes -= "length" in prior.slot ? prior.slot.length : 0;
    image.values.delete(cacheKey);
  }
  for (const [key, entry] of image.values) {
    if (bytes + size <= cap) break;
    bytes -= "length" in entry.slot ? entry.slot.length : 0;
    image.values.delete(key);
  }
  image.values.set(cacheKey, { slot, value });
  image.valueCacheBytes = bytes + size;
}

export function readV3Value<C extends Collection>(
  db: SqlDatabase,
  image: V3Image,
  collection: C,
  key: string,
  pages?: PageBufferLookup,
): Values[C] | undefined {
  const slot = image.entries[collection].get(key);
  const cacheKey = `${collection}:${key}`;
  const cached = image.values.get(cacheKey);
  const bufferedPages = pages ?? imageBuffers.get(image);
  const counts = observedWork.get(image);
  if (counts) {
    const backing = !slot
      ? "missing"
      : "deleted" in slot
        ? "tombstone"
        : "value" in slot || cached?.slot === slot
          ? "memory"
          : !("page" in slot) || bufferedPages?.get(slot.page) !== undefined
            ? "buffer"
            : "sql";
    incrementWork(counts, "reads");
    incrementWork(counts, `reads.${backing}`);
    incrementWork(counts, `reads.${backing}.${collection}`);
    const phase =
      collection === "lease" ? leaseReadPhases.get(image) : undefined;
    if (phase) {
      incrementWork(counts, `reads.${phase}.lease`);
      incrementWork(counts, `reads.${phase}.${backing}.lease`);
    }
    const mode = transcriptModes.get(image);
    if (mode) incrementWork(counts, `reads.${mode}.${backing}`);
  }
  if (!slot || "deleted" in slot) return undefined;
  if ("value" in slot) {
    if (
      collection === "control" &&
      !sealedAuthorityValid(collection, key, slot.value)
    )
      throw unavailable();
    return slot.value as Values[C];
  }
  if (cached?.slot === slot) {
    if (
      collection === "control" &&
      !sealedAuthorityValid(collection, key, cached.value)
    )
      throw unavailable();
    return cached.value as Values[C];
  }
  if (!("page" in slot)) {
    const value = digestLoaders.get(image)?.(collection, key, slot);
    if (
      value === undefined ||
      (collection !== "record" && !sealedAuthorityValid(collection, key, value))
    )
      throw unavailable();
    cacheValue(image, cacheKey, slot, value, slot.length);
    return value as Values[C];
  }
  const buffered = bufferedPages
    ?.get(slot.page)
    ?.subarray(slot.offset, slot.offset + slot.length);
  const wholePage = (id: string) => {
    const readPage = (page: string) => {
      const row = db.get(`SELECT body FROM ${PAGES} WHERE id=?`, [page]);
      const opened = openRow(db, "page", page, row?.body);
      return typeof opened === "string" ? Buffer.from(opened) : undefined;
    };
    if (!hasActiveDbRowCipher(db)) return readPage(id);
    let cache = openedPages.get(image);
    if (cache === undefined) {
      cache = createLruCache(8, readPage);
      openedPages.set(image, cache);
    }
    return cache(id);
  };
  const sqlBytes = () => {
    try {
      if (hasActiveDbRowCipher(db))
        return wholePage(slot.page)?.subarray(
          slot.offset,
          slot.offset + slot.length,
        );
      const row = db.get(
        `SELECT CASE WHEN typeof(body)='blob' THEN NULL ELSE substr(CAST(body AS BLOB), ?, ?) END AS value FROM ${PAGES} WHERE id=?`,
        [slot.offset + 1, slot.length, slot.page],
      );
      if (row === undefined) return undefined;
      if (row.value !== null) return row.value;
      return wholePage(slot.page)?.subarray(
        slot.offset,
        slot.offset + slot.length,
      );
    } catch (error) {
      if (error instanceof Error && /no such table/i.test(error.message))
        return undefined;
      throw error;
    }
  };
  const bytes = buffered ?? sqlBytes();
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength !== slot.length ||
    digestBytes(bytes) !== slot.digest
  )
    throw unavailable();
  const text = readStored(() =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  );
  const value = parse(text);
  if (
    storedCanonical(value) !== text ||
    (collection !== "record" && !sealedAuthorityValid(collection, key, value))
  )
    throw unavailable();
  cacheValue(image, cacheKey, slot, value, slot.length);
  return value as Values[C];
}

export function readV3GlobalControl(
  db: SqlDatabase,
  image: V3Image,
): LaneControlGlobal {
  const value = readV3Value(db, image, "control", "global");
  if (value !== undefined) return value as LaneControlGlobal;
  const initial = {
    version: 1,
    incarnation: image.root.incarnation,
    epoch: 0,
    resumeAllEpoch: 0,
    stopAll: null,
  } as const;
  if (!sealedAuthorityValid("control", "global", initial)) throw unavailable();
  return initial as LaneControlGlobal;
}

export function appendV3Frames(
  db: SqlDatabase,
  seal: Seal,
  frames: unknown,
  image: () => V3Image,
) {
  if (!Array.isArray(frames) || frames.length === 0)
    throw fail("INPUT_INVALID", "Invalid v3 frame batch");
  const batch: readonly unknown[] = frames;
  if (
    batch.some(
      (frame) =>
        !isObject(frame) ||
        Object.keys(frame).some((key) => !SYNTHETIC_KEYS.includes(key)) ||
        !validAppendFrame(frame),
    )
  )
    throw fail("INPUT_INVALID", "Invalid v3 frame");
  return append(db, seal, image(), batch);
}

export { append };

interface WritePolicy {
  localSource: string | undefined;
  publisher?: TrustedPublisherGrant;
}
const policy = new AsyncLocalStorage<WritePolicy>();
export function withV3WritePolicy<T>(value: WritePolicy, run: () => T): T {
  return policy.run(value, run);
}
export function checkLocalSourceWrite() {
  const current = policy.getStore();
  if (
    current?.localSource &&
    !isPublisherGrant(current.publisher, current.localSource)
  )
    throw fail(
      "INPUT_CONFLICT",
      "This project is published from its local Forge store. Make changes there.",
    );
}

export function assertV3WriteOpen(
  db: SqlDatabase,
  seal: Seal,
  image: V3Image,
  checkRoot = true,
) {
  if (checkRoot && readV3Root(db, seal).activationDigest) throw stopped();
  if (
    image.entries.control.has("global") &&
    readV3GlobalControl(db, image).stopAll !== null
  )
    throw fail("INPUT_CONFLICT", "The project is stopped");
  if (isV3Held(db, seal))
    throw fail("INPUT_CONFLICT", "The project is held for migration");
}

function append(
  db: SqlDatabase,
  seal: Seal,
  image: V3Image,
  batch: readonly unknown[],
  snapshotCheck?: (
    db: SqlDatabase,
    image: V3Image,
    incarnation: string,
    root: V3Image["root"],
  ) => void,
) {
  if (!batch.every(validAppendFrame))
    throw fail("INPUT_INVALID", "Invalid v3 frame");
  return db.transaction(() => {
    const root = readV3Root(db, seal);
    const { activationDigest, coveredHead, incarnation } = root;
    if (activationDigest) throw stopped();
    const last = db.get(
      `SELECT sequence FROM ${COMMITS} ORDER BY sequence DESC LIMIT 1`,
    );
    const head = Math.max(coveredHead, Number(last?.sequence ?? 0));
    const bodies = batch.map((frame, i) =>
      canonicalJson({
        ...(frame as Frame),
        format: COMMIT_FORMAT,
        sequence: head + i + 1,
      }),
    );
    if (head !== image.head) {
      image.stale = true;
      throw unavailable();
    }
    if (
      batch.some(
        (frame) => !isObject(frame) || frame.operation !== "lease.release",
      )
    ) {
      assertV3WriteOpen(db, seal, image, false);
      checkLocalSourceWrite();
    }
    if (bodies.some((body) => Buffer.byteLength(body) > PAGE_BYTES))
      throw fail(
        "STORAGE_LIMIT_EXCEEDED",
        "This write is too large to keep in the project's history",
      );
    const pending = new Map<string, Slot>();
    const pendingComments = new Map<string, Slot>();
    const pendingLinks = new Map<string, Slot>();
    const pendingEvidence = new Map<string, Slot>();
    const pendingMemory = new Map<string, Slot>();
    const pendingBlocks = new Map<string, Slot>();
    const pendingHeads = new Map<string, Slot>();
    let floor = image.recordFloor;
    const read = (key: string) =>
      pending.get(key) ?? image.entries.record.get(key);
    const refuse = () => fail("INPUT_INVALID", "Invalid v3 record transition");
    const pass = beginWorkPass(image, "append");
    const prepared = bodies.map((body, i) => {
      if (pass) {
        incrementWork(pass.counts, pass.frameKey);
        incrementWork(pass.counts, "frames.ordinary");
      }
      const frame = JSON.parse(body) as Frame & Record<string, unknown>;
      const fault = authorityFault(frame);
      if (fault !== undefined)
        throw new Error(`Refusing a v3 frame with an invalid ${fault}`);
      if (
        frame.basis !== undefined &&
        (i > 0 ||
          refusalOf(image, frame, claimEffect, renewEffect, releaseEffect) ===
            undefined)
      )
        throw new Error("Refusing a v3 frame with an invalid refusal");
      if (frame.operation === "issue.claim") verifyClaimFrame(image, frame);
      if (frame.operation === "issue.renew") verifyRenewFrame(image, frame);
      if (frame.operation === "issue.release") verifyReleaseFrame(image, frame);
      const load = (collection: Collection, key: string) => {
        const slot =
          collection === "comment"
            ? pendingComments.get(key)
            : collection === "link"
              ? pendingLinks.get(key)
              : collection === "evidence"
                ? pendingEvidence.get(key)
                : collection === "memory"
                  ? pendingMemory.get(key)
                  : collection === "block"
                    ? pendingBlocks.get(key)
                    : collection === "issuehead"
                      ? pendingHeads.get(key)
                      : undefined;
        return slot !== undefined && "value" in slot
          ? slot.value
          : image.load(collection, key);
      };
      const records = verifyRecordFrame(frame, floor, read, refuse, load);
      floor = records.floor;
      for (const { key, value } of records.changes) pending.set(key, value);
      for (const { key, value } of records.comments)
        pendingComments.set(key, { value });
      for (const { key, value } of records.links ?? [])
        pendingLinks.set(key, { value });
      for (const { key, value } of records.evidence ?? [])
        pendingEvidence.set(key, { value });
      for (const { key, value } of records.memory ?? [])
        pendingMemory.set(key, { value });
      for (const { key, value } of records.blocks ?? [])
        pendingBlocks.set(key, { value });
      for (const { key, value } of records.heads ?? [])
        pendingHeads.set(key, { value });
      return {
        body,
        frame,
        writes: ordinaryWrites(
          frame,
          records.changes,
          records.comments,
          records.links,
          records.evidence,
          records.memory,
          records.blocks,
          records.heads,
        ),
      };
    });
    admitFrames(db, image, prepared);
    if (snapshotCheck !== undefined)
      snapshotCheck(db, image, incarnation as string, root);
    image.stale = true;
    for (const [i, body] of bodies.entries()) {
      const sequence = head + i + 1;
      db.run(`INSERT INTO ${COMMITS} VALUES (?, ?, ?)`, [
        sequence,
        sealBody(db, "commit", String(sequence), body),
        signRow(seal, incarnation, sequence, body),
      ]);
      image.staged.push([sequence, body]);
    }
    return { head: head + batch.length };
  });
}

export interface Frame {
  readonly operation: string;
  readonly time: number;
  readonly basis?: unknown;
  readonly events: readonly unknown[];
  readonly changes?: readonly unknown[];
  readonly evidence?: unknown;
  readonly lease?: LeaseRecord;
  readonly outcome?: {
    readonly id: string;
    readonly scope: ReceiptScope & { readonly family: "lease" | "command" };
    readonly fingerprint: string;
    readonly status: string;
    readonly result?: unknown;
    readonly resultDigest?: string;
    readonly retryUntil: number;
  };
  readonly witness?: {
    readonly namespace: string;
    readonly id: string;
    readonly subject: string;
    readonly generation: number;
    readonly digest: string;
  };
}

const validChange = (change: unknown) => {
  if (
    !isObject(change) ||
    typeof change.key !== "string" ||
    change.key.length === 0 ||
    Object.keys(change).sort().join() !== "key,value" ||
    !isObject(change.value) ||
    !isNat(change.value.revision)
  )
    return false;
  const keys = Object.keys(change.value).sort().join();
  return (
    (keys === "deleted,revision" && change.value.deleted === true) ||
    keys === "revision,value" ||
    (keys === "revision,updatedAt,value" &&
      typeof change.value.updatedAt === "string")
  );
};

function validShape(frame: unknown): frame is Frame & Record<string, unknown> {
  return (
    isObject(frame) &&
    Object.keys(frame).every((key) => FRAME_KEYS.includes(key)) &&
    typeof frame.operation === "string" &&
    frame.operation.length > 0 &&
    typeof frame.time === "number" &&
    Number.isSafeInteger(frame.time) &&
    frame.time >= 0 &&
    Array.isArray(frame.events) &&
    (frame.changes === undefined ||
      (Array.isArray(frame.changes) && frame.changes.every(validChange)))
  );
}

const restoreFrame = (frame: unknown) =>
  isObject(frame) &&
  typeof frame.operation === "string" &&
  frame.operation.startsWith("restore.");

const validAppendFrame = (frame: unknown) =>
  !restoreFrame(frame) &&
  (!isObject(frame) || frame.operation !== RESUME_OPERATION) &&
  validShape(frame) &&
  withinDepth(frame);

export function archive(body: string): unknown {
  const frame = JSON.parse(body) as Record<string, unknown>;
  if (isObject(frame.outcome) && "result" in frame.outcome) {
    const { result, ...receipt } = frame.outcome;
    frame.outcome = { ...receipt, resultDigest: digestValue(result) };
  }
  return frame;
}

function countSlot(
  usage: Usage,
  collection: Collection,
  key: string,
  slot: Slot | undefined,
  sign: number,
  ordinal = 0,
  buckets?: readonly BucketUsage[],
) {
  if (slot === undefined) return;
  const revision =
    slot.revision === undefined ? {} : { revision: slot.revision };
  const stamped =
    slot.updatedAt === undefined ? {} : { updatedAt: slot.updatedAt };
  const entry =
    "deleted" in slot
      ? { collection, key, ...revision, deleted: true }
      : {
          collection,
          key,
          ...revision,
          ...stamped,
          page: `snapshot:${ordinal}`,
          offset: 999999,
          length: 999999,
          digest: "sha256:" + "0".repeat(64),
        };
  const directory = Buffer.byteLength(canonicalJson(entry)) + 1;
  usage.directory += sign * directory;
  const bucket = buckets?.[ordinal];
  if (bucket) bucket.directory += sign * directory;
  const snapshot =
    "value" in slot
      ? Buffer.byteLength(canonicalJson(slot.value))
      : "length" in slot
        ? slot.length
        : 0;
  usage.snapshot += sign * snapshot;
  if (bucket) bucket.snapshot += sign * snapshot;
}

function countFrame(
  usage: Usage,
  archived: string,
  writes: readonly SlotWrite[],
  readSlot: (collection: Collection, key: string) => Slot | undefined,
  buckets?: readonly BucketUsage[],
) {
  usage.transcript +=
    Buffer.byteLength(archived) + Number(usage.transcript !== emptyBytes);
  for (const [collection, key, slot] of writes) {
    const ordinal = bucketOf(collection, key, buckets?.length ?? 1);
    countSlot(
      usage,
      collection,
      key,
      readSlot(collection, key),
      -1,
      ordinal,
      buckets,
    );
    countSlot(usage, collection, key, slot, 1, ordinal, buckets);
  }
}

function ordinaryWrites(
  frame: Frame,
  changes: ReturnType<typeof verifyRecordFrame>["changes"],
  comments: ReturnType<typeof verifyRecordFrame>["comments"] = [],
  links: NonNullable<ReturnType<typeof verifyRecordFrame>["links"]> = [],
  evidence: NonNullable<ReturnType<typeof verifyRecordFrame>["evidence"]> = [],
  memory: readonly MemoryWrite[] = [],
  blocks: readonly BlockWrite[] = [],
  heads: readonly HeadWrite[] = [],
) {
  const { time, lease, outcome, witness } = frame;
  const writes: SlotWrite[] = [];
  if (lease) writes.push(["lease", lease.subject, { value: lease }]);
  if (outcome)
    writes.push([
      "outcome",
      outcome.id,
      {
        value: { ...(lease && { lease }), outcome, time },
      },
    ]);
  if (witness)
    writes.push(["witness", witness.id, { value: { lease, witness } }]);
  for (const { key, value } of changes) writes.push(["record", key, value]);
  for (const { key, value } of comments)
    writes.push(["comment", key, { value }]);
  for (const { key, value } of links) writes.push(["link", key, { value }]);
  for (const { key, value } of evidence)
    writes.push(["evidence", key, { value }]);
  for (const { key, value } of memory) writes.push(["memory", key, { value }]);
  for (const { key, value } of blocks) writes.push(["block", key, { value }]);
  for (const { key, value } of heads)
    writes.push(["issuehead", key, { value }]);
  return writes;
}

const budget = (
  transcript: number,
  snapshot: number,
  directory: number,
  rows: number,
  raw: number,
): Measure => ({ transcript, snapshot, directory, rows, raw, leases: 0 });
const limits = {
  ...budget(
    transcriptAdmissionBytes(),
    bucketAdmissionBytes(),
    DIRECTORY_BYTES,
    TAIL_ROWS,
    RAW_TAIL_BYTES,
  ),
  leases: RESTORE_LEASES,
};
const hard = { ...limits, raw: TAIL_BYTES, leases: Infinity };
const dimensions = Object.keys(limits) as (keyof Measure)[];
const stopReserve = budget(4096, 4096, 512, 1, 4096);
const activationControl = { transcript: 0, snapshot: 0, directory: 0 };
countSlot(activationControl, "control", "global", { value: null }, 1);
const activationReserve = budget(
  ACTIVATION_BYTES + 1,
  2736,
  activationControl.directory,
  1,
  ACTIVATION_BYTES,
);
const remainingReserve = budget(7168, 4096, 1024, 2, 7168);
export const ADMISSION_BASE_RESERVE: Usage = {
  transcript:
    remainingReserve.transcript +
    stopReserve.transcript +
    activationReserve.transcript,
  snapshot:
    remainingReserve.snapshot +
    stopReserve.snapshot +
    activationReserve.snapshot,
  directory:
    remainingReserve.directory +
    stopReserve.directory +
    activationReserve.directory,
};

function releaseCost(lease: LeaseRecord, bucketCount = 1) {
  const { subject, holder, generation } = lease;
  const time = 8.64e15;
  const hex = "0".repeat(64);
  const scope = { version: 2 as const, principal: "sha256:" + hex };
  const frame = {
    operation: "lease.release",
    format: COMMIT_FORMAT,
    sequence: Number.MAX_SAFE_INTEGER,
    time,
    events: [],
    lease: { ...lease, releasedAt: new Date(time).toISOString() },
    outcome: {
      id: "l2:" + hex,
      scope: { family: "lease" as const, ...scope },
      fingerprint: canonicalJson({
        scope,
        route: "release",
        subject,
        holder,
        generation,
        ttlMs: null,
      }),
      retryUntil: time,
      status: "ok",
    },
  };
  const body = canonicalJson(frame);
  const cost = budget(0, 0, 0, 1, Buffer.byteLength(body));
  const buckets = Array.from({ length: bucketCount }, () => ({
    snapshot: 0,
    directory: 0,
  }));
  countFrame(
    cost,
    body,
    ordinaryWrites(frame, []),
    (collection) => (collection === "lease" ? { value: lease } : undefined),
    buckets,
  );
  return { cost, buckets };
}

export function releaseBudget(lease: LeaseRecord): Measure {
  return releaseCost(lease).cost;
}

function leaseBudget(lease: LeaseRecord, bucketCount: number): LeaseBudget {
  return { lease, cost: releaseCost(lease, bucketCount).cost };
}

function reserveOf(
  budgets: Iterable<LeaseBudget>,
  time: number,
  phase: "ordinary" | "activated" = "ordinary",
): Measure {
  const reserve = { ...remainingReserve };
  if (phase === "ordinary") {
    for (const key of dimensions)
      reserve[key] += stopReserve[key] + activationReserve[key];
    for (const { lease, cost } of budgets)
      if (Date.parse(lease.expiresAt) > time)
        for (const key of dimensions) reserve[key] += cost[key];
  }
  return reserve;
}

export function admissionReserve(
  db: SqlDatabase,
  image: V3Image,
  time: number,
  buckets: number,
): Usage {
  const budgets: LeaseBudget[] = [];
  withLeaseReadPhase(image, "admission", () => {
    for (const subject of image.entries.lease.keys()) {
      countWork(image, "leases.admission");
      const lease = readV3Value(db, image, "lease", subject);
      if (lease && lease.releasedAt === undefined)
        budgets.push(leaseBudget(lease, buckets));
    }
  });
  const reserve = reserveOf(budgets, time);
  return {
    transcript: reserve.transcript,
    snapshot: reserve.snapshot,
    directory: reserve.directory,
  };
}

function failingBucket(
  before: readonly BucketUsage[],
  after: readonly BucketUsage[],
  writes: readonly SlotWrite[],
  releasable: boolean,
): { usedBytes: number; limitBytes: number } | undefined {
  const ordinary = PAGE_BYTES - RELEASE_BUCKET_HEADROOM;
  const touched = new Set(
    writes.map(([collection, key]) => bucketOf(collection, key, after.length)),
  );
  for (const [ordinal, bucket] of after.entries()) {
    for (const key of ["snapshot", "directory"] as const) {
      const used = bucket[key];
      if (used > PAGE_BYTES) return { usedBytes: used, limitBytes: PAGE_BYTES };
      if (releasable || used <= ordinary || !touched.has(ordinal)) continue;
      if (used > before[ordinal]![key])
        return { usedBytes: used, limitBytes: ordinary };
    }
  }
  return undefined;
}

function failingDimension(
  before: Measure,
  after: Measure,
  reserveBefore: Measure,
  reserveAfter: Measure,
  transcriptPages: number,
  bucketFillBytes: number,
  buckets: number,
): { dimension: keyof Measure; total: number; limit: number } | undefined {
  const transcriptLimit = transcriptAdmissionBytes(transcriptPages);
  const snapshotLimit = bucketAdmissionBytes(bucketFillBytes, buckets);
  const directoryLimit = directoryAdmissionBytes(buckets);
  for (const key of dimensions) {
    const total = after[key] + reserveAfter[key];
    const limit =
      key === "transcript"
        ? transcriptLimit
        : key === "snapshot"
          ? snapshotLimit
          : key === "directory"
            ? directoryLimit
            : limits[key];
    const hardLimit =
      key === "transcript" || key === "snapshot" || key === "directory"
        ? limit
        : hard[key];
    if (
      total <= limit ||
      (after[key] <= hardLimit && total <= before[key] + reserveBefore[key])
    )
      continue;
    return { dimension: key, total, limit };
  }
  return undefined;
}

export function admits(
  before: Measure,
  after: Measure,
  reserveBefore: Measure,
  reserveAfter: Measure,
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
  buckets = SNAPSHOT_BUCKETS,
): boolean {
  return (
    failingDimension(
      before,
      after,
      reserveBefore,
      reserveAfter,
      transcriptPages,
      bucketFillBytes,
      buckets,
    ) === undefined
  );
}

function liveLeaseCount(leases: Iterable<LeaseRecord>, time: number): number {
  let live = 0;
  for (const lease of leases) if (Date.parse(lease.expiresAt) > time) live++;
  return live;
}

export function admissionRefusal(
  before: Measure,
  after: Measure,
  reserveBefore: Measure,
  reserveAfter: Measure,
  transcriptPages: number,
  bucketFillBytes: number,
  buckets: number,
): { message: string; observed: StorageRefusalDetails } | undefined {
  const failing = failingDimension(
    before,
    after,
    reserveBefore,
    reserveAfter,
    transcriptPages,
    bucketFillBytes,
    buckets,
  );
  if (failing === undefined) return undefined;
  const { dimension, total, limit } = failing;
  const guidance =
    dimension === "transcript" ||
    dimension === "snapshot" ||
    (dimension === "directory" && limit < DIRECTORY_BYTES)
      ? " Ask the person running the server to check the storage limit."
      : "";
  const named =
    dimension === "snapshot"
      ? `snapshot ${groupedBytes(total)} of ${groupedBytes(limit)} bytes (${buckets} buckets x ${groupedBytes(bucketFillBytes)} bytes)`
      : dimension === "rows" || dimension === "leases"
        ? `${dimension} ${total} of ${limit}`
        : `${dimension} ${groupedBytes(total)} of ${groupedBytes(limit)} bytes`;
  return {
    message:
      dimension === "leases"
        ? `Too many live claims (limit ${limit}). Release one with forge issue release <id> and retry.`
        : `This project's history is full: ${named}. Ordinary writes are refused to keep room to release leases, stop lanes and restore.${guidance}`,
    observed: {
      dimension,
      usedBytes: total,
      limitBytes: limit,
      buckets,
      fillBytes: bucketFillBytes,
    },
  };
}

function admitFrames(
  db: SqlDatabase,
  image: V3Image,
  prepared: readonly { body: string; frame: Frame; writes: SlotWrite[] }[],
) {
  const before: Measure = {
    ...image.usage,
    rows: image.head - image.root.coveredHead,
    raw: image.tailBytes,
    leases: 0,
  };
  const after = { ...before };
  const afterBuckets = image.bucketUsage.map((bucket) => ({ ...bucket }));
  const initial = new Map<string, LeaseBudget>();
  withLeaseReadPhase(image, "admission", () => {
    for (const subject of image.entries.lease.keys()) {
      countWork(image, "leases.admission");
      const lease = readV3Value(db, image, "lease", subject);
      if (lease && lease.releasedAt === undefined)
        initial.set(subject, leaseBudget(lease, afterBuckets.length));
    }
  });
  const initialLeases = new Map(
    [...initial].map(([subject, { lease }]) => [subject, lease]),
  );
  const liveLeases = new Map(initialLeases);
  const budgets = new Map(initial);
  const slots = new Map<string, Slot | undefined>();
  const readSlot = (collection: Collection, key: string) => {
    const id = collection + ":" + key;
    return slots.has(id) ? slots.get(id) : image.entries[collection].get(key);
  };
  for (const { body, frame, writes } of prepared) {
    const { time, lease } = frame;
    before.leases = liveLeaseCount(initialLeases.values(), time);
    const archivedFrame = canonicalJson(archive(body));
    if (Buffer.byteLength(archivedFrame) + emptyBytes > PAGE_BYTES)
      throw fail(
        "STORAGE_LIMIT_EXCEEDED",
        "This write is too large to keep in the project's history",
      );
    const beforeBuckets = afterBuckets.map((bucket) => ({ ...bucket }));
    countFrame(after, archivedFrame, writes, readSlot, afterBuckets);
    after.rows++;
    after.raw += Buffer.byteLength(body);
    let retained: LeaseBudget | undefined;
    if (lease) {
      if (lease.releasedAt === undefined) liveLeases.set(lease.subject, lease);
      else liveLeases.delete(lease.subject);
      if (lease.releasedAt === undefined)
        budgets.set(lease.subject, leaseBudget(lease, afterBuckets.length));
      else {
        budgets.delete(lease.subject);
        const original = initial.get(lease.subject);
        if (
          original &&
          canonicalJson(original.lease.holder) !== canonicalJson(lease.holder)
        )
          retained = original;
      }
    }
    after.leases = liveLeaseCount(liveLeases.values(), time);
    for (const [collection, key, slot] of writes)
      slots.set(collection + ":" + key, slot);
    const reserveBefore = reserveOf(initial.values(), time);
    if (observedWork.has(image))
      for (const key of dimensions)
        countWork(image, `reserve.before.${key}`, reserveBefore[key]);
    const active = retained
      ? [...budgets.values(), retained]
      : budgets.values();
    const reserveAfter = reserveOf(active, time);
    const admissionBuckets = Math.max(
      MINIMUM_SNAPSHOT_BUCKETS,
      image.bucketUsage.length,
    );
    const refusal = admissionRefusal(
      before,
      after,
      reserveBefore,
      reserveAfter,
      image.transcriptPages,
      image.bucketFillBytes,
      admissionBuckets,
    );
    if (refusal !== undefined)
      throw failStorage(refusal.message, refusal.observed);
    const bucket = failingBucket(
      beforeBuckets,
      afterBuckets,
      writes,
      frame.lease?.releasedAt !== undefined,
    );
    if (bucket !== undefined)
      throw failStorage(
        `This project's history is full: a single bucket reached its page limit of ${groupedBytes(bucket.limitBytes)} bytes at ${groupedBytes(bucket.usedBytes)} bytes. Export and archive closed work.`,
        {
          dimension: "bucket",
          usedBytes: bucket.usedBytes,
          limitBytes: bucket.limitBytes,
          buckets: afterBuckets.length,
          fillBytes: image.bucketFillBytes,
        },
      );
  }
}

function digestPointerFor(
  collection: Collection,
  key: string,
  slot: Exclude<Slot, undefined>,
  sequence: number,
  transcriptPage?: number,
  operation?: string,
) {
  if (
    collection !== "record" &&
    collection !== "outcome" &&
    collection !== "comment" &&
    collection !== "link"
  )
    return undefined;
  if (operation === "issue.reopen" && collection === "comment")
    return undefined;
  if (!("value" in slot)) return undefined;
  if (transcriptPage === undefined) return undefined;
  if (
    collection === "outcome" &&
    operation !== "issue.comment" &&
    operation !== "issue.link" &&
    operation !== "issue.create"
  )
    return undefined;
  if (
    collection === "outcome" &&
    isObject(slot.value) &&
    isObject(slot.value.outcome) &&
    slot.value.outcome.status !== "ok"
  )
    return undefined;
  const text = storedCanonical(slot.value);
  const length = Buffer.byteLength(text);
  const retryUntil =
    collection === "outcome" &&
    isObject(slot.value) &&
    isObject(slot.value.outcome) &&
    isNat(slot.value.outcome.retryUntil)
      ? slot.value.outcome.retryUntil
      : undefined;
  const pointer: DigestPointer & { revision?: number; updatedAt?: string } = {
    ...(slot.revision === undefined ? {} : { revision: slot.revision }),
    ...(slot.updatedAt === undefined ? {} : { updatedAt: slot.updatedAt }),
    digest: digestBytes(text),
    length,
    ...(transcriptPage === undefined ? {} : { transcriptPage }),
    sequence,
    ...(retryUntil === undefined ? {} : { retryUntil }),
  };
  return {
    pointer,
    value: slot.value,
    cache: !(
      (collection === "comment" || collection === "link") &&
      key.includes(".")
    ),
  };
}

function apply(
  image: V3Image,
  frame: Pick<Frame, "events"> & Partial<Pick<Frame, "operation">>,
  sequence: number,
  writes: readonly SlotWrite[],
  transcriptPage?: number,
  preparedCache?: readonly [string, DigestPointer, unknown][],
) {
  const discardValues = digestLoaders.has(image);
  for (const [collection, key, slot] of writes) {
    const cacheKey = `${collection}:${key}`;
    const cached = image.values.get(cacheKey);
    if (cached !== undefined) {
      image.values.delete(cacheKey);
      image.valueCacheBytes = Math.max(
        0,
        (image.valueCacheBytes ?? 0) -
          ("length" in cached.slot ? cached.slot.length : 0),
      );
    }
    image.touchedBuckets.add(
      bucketOf(collection, key, image.bucketUsage.length),
    );
    if (
      collection === "record" ||
      collection === "lease" ||
      collection === "comment" ||
      collection === "link" ||
      collection === "issuehead"
    )
      image.changed.add(key);
    const replaced = collection === "outcome" && image.entries.outcome.has(key);
    let stored = slot;
    let writtenValue: unknown;
    let hasWrittenValue = false;
    let prepared: readonly [string, DigestPointer, unknown] | undefined;
    if (preparedCache)
      for (const item of preparedCache)
        if (item[0] === cacheKey) {
          prepared = item;
          break;
        }
    if (prepared !== undefined) {
      cacheValue(image, cacheKey, prepared[1], prepared[2], prepared[1].length);
      stored = prepared[1];
      writtenValue = prepared[2];
      hasWrittenValue = true;
    } else if (discardValues && slot !== undefined) {
      const entry = digestPointerFor(
        collection,
        key,
        slot,
        sequence,
        transcriptPage,
        frame.operation === "issue.reopen" ? frame.operation : undefined,
      );
      if (entry) {
        if (entry.cache)
          cacheValue(
            image,
            cacheKey,
            entry.pointer,
            entry.value,
            entry.pointer.length,
          );
        stored = entry.pointer;
      }
    }
    if (stored === undefined) image.entries[collection].delete(key);
    else image.entries[collection].set(key, stored);
    if (collection === "outcome" && image.touched) {
      if (replaced || slot === undefined || !("value" in slot))
        delete image.touched;
      else
        noteTouch(
          image.touched,
          (slot.value as { outcome?: unknown } | undefined)?.outcome,
        );
    }
    if (collection !== "record") continue;
    countWork(image, "records.changed");
    const counts = image.aliases;
    const byKey = image.aliasByKey;
    if (!counts || !byKey) continue;
    if (slot !== undefined && "value" in slot) {
      writtenValue = slot.value;
      hasWrittenValue = true;
    }
    if (slot === undefined || (!hasWrittenValue && !("deleted" in slot))) {
      delete image.aliases;
      delete image.aliasByKey;
      continue;
    }
    const old = byKey.get(key);
    if (old !== undefined) {
      const count = counts.get(old)! - 1;
      if (count) counts.set(old, count);
      else counts.delete(old);
    }
    const alias = hasWrittenValue ? recordAlias(key, writtenValue) : undefined;
    if (alias === undefined) byKey.delete(key);
    else {
      byKey.set(key, alias);
      counts.set(alias, (counts.get(alias) ?? 0) + 1);
    }
  }
  image.head = sequence;
  image.eventWatermark += frame.events.length;
}

function transition(
  command: Omit<LeaseCommand, "scope" | "rawId" | "requestId">,
  current: LeaseRecord | undefined,
  now: number,
): LeaseRecord {
  const { route, subject, holder, ttlMs, generation } = command;
  const decision = decideLease(current, {
    mode: route === "claim" ? "acquire" : "held",
    subject,
    holder,
    generation: generation ?? 0,
    nowMs: now,
  });
  if (!decision.ok) throw new ForgeFailure(decision.error);
  const expiresAt = () => leaseExpiry(now, Number(ttlMs));
  if (route === "claim")
    return {
      subject,
      holder,
      generation: decision.generation,
      expiresAt: expiresAt(),
    };
  return route === "renew"
    ? { ...current!, holder, expiresAt: expiresAt() }
    : { ...current!, holder, releasedAt: new Date(now).toISOString() };
}

export function revokeV3Leases(
  db: SqlDatabase,
  seal: Seal,
  image: V3Image,
  token: TokenFields & { coveredUntil?: number },
  now: number,
) {
  return revokeV3LeasesForTokens(db, seal, image, [token], now);
}

export function revokeV3LeasesForTokens(
  db: SqlDatabase,
  seal: Seal,
  image: V3Image,
  tokens: readonly (TokenFields & { coveredUntil?: number })[],
  now: number,
) {
  const family = "lease" as const;
  const batch: Frame[] = [];
  const released: string[] = [];
  for (const token of tokens) {
    const { id, device, session, revokedAt } = token;
    const principal = ["owner", device, device] as const;
    const scope = receiptScope(principal);
    const frame = { operation: "lease.release", time: now, events: [] };
    const outcome = { scope: { family, ...scope }, status: "ok" };
    for (const subject of [...image.entries.lease.keys()].sort()) {
      countWork(image, "leases.revoke");
      const rawId = `revoke/${id}/${subject}`;
      const requestId = scopeRequestId(family, principal, rawId);
      if (revokedAt !== null) {
        if (image.entries.outcome.has(requestId)) released.push(subject);
        continue;
      }
      const prior = readV3Value(db, image, "lease", subject);
      if (!prior || prior.releasedAt !== undefined) continue;
      const held = prior.holder.session;
      const retryUntil = Date.parse(prior.expiresAt);
      if (
        held.device !== device ||
        held.id !== session ||
        !(retryUntil > (token.coveredUntil ?? now))
      )
        continue;
      const input = { ...prior, rawId, requestId, scope };
      const command = { ...input, route: "release" as const, ttlMs: null };
      const lease = transition(command, prior, now);
      checkLeaseRecord(lease);
      const fingerprint = leaseFingerprint(command);
      const receipt = { ...outcome, id: requestId, fingerprint, retryUntil };
      batch.push({ ...frame, lease, outcome: receipt });
      released.push(subject);
    }
  }
  if (batch.length) append(db, seal, image, batch);
  return released;
}

export const reopenStepId = (id: string) =>
  "c2:" + digestBytes("reopen:" + id).slice(7);

type IssueClaim = Pick<LeaseCommand, "subject" | "holder"> & {
  reopenStep?: string;
  prefix: string;
  ttlMs: number;
};

type IssueRenew = Pick<LeaseCommand, "subject" | "holder" | "generation"> & {
  prefix: string;
  given: string;
  ttlMs: number;
};

type IssueRelease = Pick<LeaseCommand, "subject" | "holder" | "generation"> & {
  prefix: string;
  given: string;
};

export function inboundRenewal(
  current: LeaseRecord | undefined,
  renew: {
    readonly subject: string;
    readonly holder: LeaseRecord["holder"];
    readonly generation: number;
    readonly ttlMs: number;
  },
  now: number,
): LeaseRecord | undefined {
  checkLocalSourceWrite();
  const { subject, holder, generation, ttlMs } = renew;
  const decision = decideLease(current, {
    mode: "held",
    subject,
    holder,
    generation,
    nowMs: now,
  });
  if (!decision.ok || current === undefined) return undefined;
  if (canonicalJson(current.holder) !== canonicalJson(holder)) return undefined;
  const persisted = Date.parse(current.expiresAt);
  return now + ttlMs >= persisted && persisted - now >= ttlMs / 2
    ? current
    : undefined;
}

export function renewEffect(
  image: V3Image,
  renew: IssueRenew & { generation: number },
  time: number,
  expiresAt: number,
) {
  const { subject, prefix, given, holder, generation, ttlMs } = renew;
  configured(prefix);
  const id = subject.startsWith("issue:") ? subject.slice(6) : "";
  const key = /^work-\d+$/.test(id) ? `r${id.slice(5)}` : "";
  if (image.load("record", key) === undefined)
    throw fail("NOT_FOUND", `Issue ${given} was not found`);
  checkTtl(ttlMs, expiresAt, time);
  const current = image.load("lease", subject) as Frame["lease"];
  const lease = transition(
    { route: "renew", subject, holder, ttlMs, generation },
    current,
    time,
  );
  checkLeaseRecord(lease);
  const { expiresAt: expiry } = lease;
  return {
    lease,
    events: [{ subject, prefix, holder, generation, ttlMs }],
    result: { id: shownId(id, prefix), generation, expiresAt: expiry },
  };
}

export function releaseEffect(
  image: V3Image,
  release: IssueRelease & { generation: number },
  time: number,
) {
  const { subject, prefix, given, holder, generation } = release;
  configured(prefix);
  const id = subject.startsWith("issue:") ? subject.slice(6) : "";
  const key = /^work-\d+$/.test(id) ? `r${id.slice(5)}` : "";
  if (image.load("record", key) === undefined)
    throw fail("NOT_FOUND", `Issue ${given} was not found`);
  const current = image.load("lease", subject) as Frame["lease"];
  const lease = transition(
    { route: "release", subject, holder, ttlMs: null, generation },
    current,
    time,
  );
  checkLeaseRecord(lease);
  return {
    lease,
    events: [{ subject, prefix, holder, generation }],
    result: { id: shownId(id, prefix) },
  };
}

export function claimEffect(
  image: V3Image,
  claim: IssueClaim,
  time: number,
  expiresAt: number,
) {
  const { subject, prefix, holder, ttlMs } = claim;
  configured(prefix);
  const id = subject.slice(6);
  const read = (id: string) => {
    const key = /^work-\d+$/.test(id) ? `r${id.slice(5)}` : "";
    const value = image.load("record", key);
    return {
      value,
      revision:
        value === undefined ? 0 : image.entries.record.get(key)!.revision!,
    };
  };
  const record = read(id);
  if (record.value === undefined)
    throw fail("NOT_FOUND", `Issue ${shownId(id, prefix)} was not found`);
  const issue = checkedValue(
    { ...record, namespace: NAMESPACE, key: subject },
    id,
  );
  if (issue.status !== "open")
    throw fail("INPUT_CONFLICT", "Closed issues cannot be claimed");
  const current = image.load("lease", subject) as Frame["lease"];
  const dependencies = issue.dependsOn.map((id) => ({ id, ...read(id) }));
  const unfinished = dependencies.filter(
    ({ value }) => !isObject(value) || value.status !== "closed",
  );
  if (unfinished.length && !holds(current && { ...current }, time)) {
    const blockers = unfinished.map(({ id, value }) => {
      const lease = image.load("lease", `issue:${id}`) as Frame["lease"];
      const holder =
        lease?.releasedAt === undefined ? lease?.holder : undefined;
      const shown = { id: shownId(id, prefix) };
      const edge = holder
        ? { ...shown, holder, holderUnverified: true }
        : shown;
      const state = value === undefined ? "(missing)" : "(open)";
      return {
        edge,
        text: [shown.id, state, holder ? JSON.stringify(holder) : ""].join(" "),
      };
    });
    throw new ForgeFailure({
      code: "CLAIM_BLOCKED",
      message: blockers.map(({ text }) => text).join(", "),
      retry: "never",
      observed: { blockers: blockers.map(({ edge }) => edge) },
    });
  }
  checkTtl(ttlMs, expiresAt, time);
  const step = claim.reopenStep;
  const retain =
    step !== undefined &&
    current &&
    holds({ ...current }, time) &&
    canonicalJson(current.holder) === canonicalJson(holder);
  if (retain && Date.parse(current.expiresAt) > expiresAt)
    throw fail("INPUT_INVALID", "Lease exceeds the token expiry");
  const lease = retain
    ? current
    : transition(
        { route: "claim", subject, holder, ttlMs, generation: null },
        current,
        time,
      );
  checkLeaseRecord(lease);
  const readSet = [{ id, ...record }, ...dependencies].map(
    ({ id, revision }) => ({
      key: `issue:${id}`,
      expectRevision: revision,
    }),
  );
  const { generation, expiresAt: expiry } = lease;
  return {
    lease,
    events: [
      {
        subject,
        prefix,
        holder,
        ttlMs,
        readSet,
        ...(step && { reopenStep: step }),
      },
    ],
    result: { id: shownId(id, prefix), generation, expiresAt: expiry },
  };
}

function verifyClaimFrame(image: V3Image, frame: Frame): Frame {
  const outcome = frame.outcome!;
  if (outcome.status !== "ok") {
    if (frame.events.length !== 0) throw unavailable();
    return frame;
  }
  const claim = frame.events[0] as IssueClaim;
  if (claim?.reopenStep !== undefined) {
    const step = claim.reopenStep;
    if (step !== reopenStepId(outcome.id) || !image.entries.outcome.has(step))
      throw unavailable();
  }
  if (image.entries.witness.has(outcome.id)) throw unavailable();
  try {
    const { lease, events, result } = claimEffect(
      image,
      claim,
      frame.time,
      outcome.retryUntil,
    );
    const { resultDigest: _digest, ...receipt } = outcome;
    if (
      canonicalJson(frame.lease) !== canonicalJson(lease) ||
      canonicalJson(frame.events) !== canonicalJson(events) ||
      !resultMatches(outcome, result) ||
      !validators.validateLeaseGrant(result).ok
    )
      throw unavailable();
    return {
      ...frame,
      outcome: parse(storedCanonical({ ...receipt, result })) as NonNullable<
        Frame["outcome"]
      >,
    };
  } catch {
    throw unavailable();
  }
}

function verifyRenewFrame(image: V3Image, frame: Frame): Frame {
  const outcome = frame.outcome!;
  if (outcome.status !== "ok") {
    if (frame.events.length !== 0) throw unavailable();
    return frame;
  }
  const renew = frame.events[0] as IssueRenew & { generation: number };
  try {
    const { lease, events, result } = renewEffect(
      image,
      renew,
      frame.time,
      outcome.retryUntil,
    );
    const { resultDigest: _digest, ...receipt } = outcome;
    if (
      canonicalJson(frame.lease) !== canonicalJson(lease) ||
      canonicalJson(frame.events) !== canonicalJson(events) ||
      !resultMatches(outcome, result) ||
      !validators.validateLeaseGrant(result).ok
    )
      throw unavailable();
    return {
      ...frame,
      outcome: parse(storedCanonical({ ...receipt, result })) as NonNullable<
        Frame["outcome"]
      >,
    };
  } catch {
    throw unavailable();
  }
}

function verifyReleaseFrame(image: V3Image, frame: Frame): Frame {
  const outcome = frame.outcome!;
  if (outcome.status !== "ok") {
    if (frame.events.length !== 0) throw unavailable();
    return frame;
  }
  const release = frame.events[0] as IssueRelease & { generation: number };
  try {
    const { lease, events, result } = releaseEffect(image, release, frame.time);
    const { resultDigest: _digest, ...receipt } = outcome;
    if (
      canonicalJson(frame.lease) !== canonicalJson(lease) ||
      canonicalJson(frame.events) !== canonicalJson(events) ||
      !resultMatches(outcome, result) ||
      !validators.validateItemRef(result).ok
    )
      throw unavailable();
    return {
      ...frame,
      outcome: parse(storedCanonical({ ...receipt, result })) as NonNullable<
        Frame["outcome"]
      >,
    };
  } catch {
    throw unavailable();
  }
}

function admitLease(
  command: LeaseCommand,
  expiresAt: number,
  now: number,
  read: () => LeaseRecord | undefined,
) {
  const { route, subject, ttlMs } = command;
  if (route !== "release") checkTtl(ttlMs, expiresAt, now);
  const current = read();
  checkLeaseSubject(subject, route === "claim" ? "acquire" : "held", current);
  return current;
}

function compactLeaseJson(input: object): string {
  const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/g;
  return JSON.stringify(input).replace(tokens, (token) => {
    if (token.startsWith('"')) return token;
    const scientific = Number(token).toExponential().replace("+", "");
    const [mantissa = "", power] = scientific.split("e");
    const decimals = mantissa.split(".")[1]?.length ?? 0;
    const integer = `${mantissa.replace(".", "")}e${Number(power) - decimals}`;
    return [token, scientific, integer].sort((a, b) => a.length - b.length)[0]!;
  });
}

function outcomeRetryUntil(
  db: SqlDatabase,
  image: V3Image,
  id: string,
  pages?: Verification["pages"],
) {
  const slot = image.entries.outcome.get(id);
  const cached = image.values.get(`outcome:${id}`);
  if (
    slot !== undefined &&
    !("value" in slot) &&
    cached?.slot !== slot &&
    !("page" in slot) &&
    "retryUntil" in slot &&
    slot.retryUntil !== undefined
  )
    return slot.retryUntil;
  return readV3Value(db, image, "outcome", id, pages)?.outcome.retryUntil;
}

function verifyLeaseFrame(
  db: SqlDatabase,
  image: V3Image,
  frame: Frame,
  verification?: Pick<Verification, "pages" | "admit">,
): Frame {
  const { outcome, time } = frame;
  if (outcome?.scope.family === "command") {
    const retryUntil = outcomeRetryUntil(
      db,
      image,
      outcome.id,
      verification?.pages,
    );
    if (retryUntil !== undefined && retryUntil > time) throw unavailable();
  }
  if (frame.operation === "issue.claim") return verifyClaimFrame(image, frame);
  if (frame.operation === "issue.renew") return verifyRenewFrame(image, frame);
  if (frame.operation === "issue.release")
    return verifyReleaseFrame(image, frame);
  if (!verification || outcome?.scope.family !== "lease") return frame;
  const { pages, admit } = verification;
  const input = parse(outcome.fingerprint);
  if (
    frame.events.length !== 0 ||
    frame.changes !== undefined ||
    !isObject(input) ||
    !/^l2:[a-f0-9]{64}$/.test(outcome.id)
  )
    throw unavailable();
  const holder = isObject(input.holder) ? input.holder : {};
  const { device, ...session } = isObject(holder.session) ? holder.session : {};
  let command: LeaseCommand;
  try {
    command = admit(
      String(input.route) as LeaseCommand["route"],
      compactLeaseJson({
        requestId: "a",
        subject: input.subject,
        holder: { ...holder, session },
        ttlMs: input.ttlMs ?? undefined,
        generation: input.generation ?? undefined,
      }),
      device,
      null,
      undefined,
      outcome.retryUntil,
      time,
    );
  } catch {
    throw unavailable();
  }
  const scope = {
    version: outcome.scope.version,
    principal: outcome.scope.principal,
  };
  if (!versioned({ scope })) throw unavailable();
  if (leaseFingerprint({ ...command, scope }) !== outcome.fingerprint)
    throw unavailable();
  if ((outcomeRetryUntil(db, image, outcome.id, pages) ?? 0) > time)
    throw unavailable();
  let lease: LeaseRecord;
  try {
    const current = admitLease(command, outcome.retryUntil, time, () =>
      readV3Value(db, image, "lease", command.subject, pages),
    );
    if (command.route === "claim" && image.entries.witness.has(outcome.id))
      throw unavailable();
    lease = transition(command, current, time);
    checkLeaseRecord(lease);
  } catch (error) {
    const { resultDigest, ...receipt } = outcome;
    if (
      !recordable(error) ||
      outcome.status !== error.error.code ||
      (resultDigest === undefined
        ? storedCanonical(outcome.result) !== storedCanonical(error.error)
        : resultDigest !== digestValue(error.error))
    )
      throw unavailable();
    return {
      ...frame,
      outcome: parse(
        storedCanonical({ ...receipt, result: error.error }),
      ) as NonNullable<Frame["outcome"]>,
    };
  }
  if (
    outcome.status !== "ok" ||
    storedCanonical(frame.lease) !== storedCanonical(lease)
  )
    throw unavailable();
  return frame;
}

const settled = <T>(value: T): T => JSON.parse(canonicalJson(value)) as T;

export function leaseV3(
  db: SqlDatabase,
  seal: Seal,
  image: V3Image,
  command: LeaseCommand,
  expiresAt: number,
  now = Date.now(),
): LeaseRecord {
  const { route, subject, holder, ttlMs, generation, requestId } = command;
  const result = db.transaction(
    (): { lease: LeaseRecord } | { refusal: ForgeFailure } => {
      const fingerprint = leaseFingerprint(command);
      const read = () => readV3Value(db, image, "lease", subject);
      const prior =
        image.root.activationDigest === undefined
          ? readV3Value(db, image, "outcome", requestId)
          : undefined;
      if (prior !== undefined && prior.outcome.retryUntil > now) {
        if (now >= prior.time + RETENTION_MS)
          expiredReplay(prior.outcome.status !== "ok");
        if (prior.outcome.fingerprint !== fingerprint) throw requestConflict();
        return {
          lease: replayLease(
            command,
            prior.outcome.status,
            prior.outcome.result ?? prior.lease,
            read,
            now,
            expiresAt,
          ),
        };
      }
      const frame = { operation: `lease.${route}`, time: now, events: [] };
      const outcome = {
        id: requestId,
        scope: { family: "lease", ...command.scope },
        fingerprint,
        retryUntil: expiresAt,
      };
      const refuse = (error: unknown) => {
        if (!recordable(error)) throw error;
        const status = error.error.code;
        const refused = { ...outcome, status, result: error.error };
        append(db, seal, image, [{ ...frame, outcome: refused }]);
        return { refusal: error };
      };
      let current: LeaseRecord | undefined;
      try {
        current = admitLease(command, expiresAt, now, read);
      } catch (error) {
        return refuse(error);
      }
      const witnessed =
        route === "claim"
          ? readV3Value(db, image, "witness", requestId)
          : undefined;
      if (witnessed !== undefined) {
        const held = decideLease(current, {
          mode: "held",
          subject,
          holder,
          generation: witnessed.witness.generation,
          nowMs: now,
        });
        if (!held.ok) throw new ForgeFailure(held.error);
        if (witnessed.witness.digest !== digestBytes(fingerprint))
          throw requestConflict();
        return { lease: witnessed.lease };
      }
      if (image.root.activationDigest) throw stopped();
      let lease: LeaseRecord;
      try {
        if (route === "renew" && ttlMs !== null && generation !== null) {
          const inbound = inboundRenewal(
            current,
            { subject, holder, generation, ttlMs },
            now,
          );
          if (inbound !== undefined) return { lease: inbound };
        }
        lease = transition(command, current, now);
        checkLeaseRecord(lease);
      } catch (error) {
        return refuse(error);
      }
      append(db, seal, image, [
        {
          ...frame,
          lease,
          outcome: { ...outcome, status: "ok" },
          ...(route === "claim" && {
            witness: {
              namespace: NAMESPACE,
              id: requestId,
              subject,
              generation: lease.generation,
              digest: digestBytes(fingerprint),
            },
          }),
        },
      ]);
      return { lease };
    },
  );
  publishV3(image);
  if ("refusal" in result)
    throw new ForgeFailure(settled(result.refusal.error));
  return settled(result.lease);
}
