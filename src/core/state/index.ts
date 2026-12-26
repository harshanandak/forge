import { createHash } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import { decideLease } from "../../contract/lease.ts";
import {
  RECEIPT_CONFLICT_MESSAGE,
  REPLAY_ENDED_MESSAGE,
  REPLAY_WINDOW_MS,
} from "../../contract/retry-key.ts";
import {
  validateActor,
  validateLeaseRecord,
  validateLeaseHolder,
  validateStateRecord,
  validateStateEvent,
  validateStateNamespace,
} from "../../generated/validators.ts";
import type {
  Actor,
  LeaseHolder,
  LeaseRecord,
  StateEvent,
  StateRecord,
} from "../../generated/types.ts";
import type { ClockPort } from "../../ports/clock.ts";
import type {
  BatchEntry,
  BatchOptions,
  DeleteOptions,
  DeletableStateClient,
  HistoryOptions,
  PutOptions,
  RangeOptions,
} from "../../ports/state.ts";
import type {
  SqlDatabase,
  SqlRow,
  SqlValue,
  StoreSnapshotRead,
} from "../../ports/store.ts";
import type { Handle } from "../../ports/lifetime.ts";
import {
  baseline,
  stateMigrations,
  migrate,
  type Migration,
  type StoreUpgrade,
  retentionTables,
  assertRetention,
  assertRetentionAuthority,
  stateColumns,
  PRIVATE_SLOT_BODY_LIMIT,
  PRIVATE_SLOT_MIGRATION_ID,
  RETIRED_NAMESPACE_MIGRATION_ID,
} from "./migrations.ts";
import { registerTables, exportTables, type DomainData } from "./domains.ts";
import { parseRestoreJson } from "./restore-json.ts";
import { refuse } from "../trust/index.ts";
import { allocationFloorNumber } from "./allocation-floor.ts";
import { writeRecordCheckpoint } from "./record-checkpoint.ts";
import {
  RecordFamilyRegistry,
  type NamespaceFamilyPolicies,
} from "./families.ts";
import {
  checkpointTables,
  checkpointCommitment,
  assertNoCheckpoint,
  readReplayStart,
  checkpointFormat,
} from "./checkpoint.ts";
import {
  nextStoreGeneration,
  readStoreGeneration,
  STORE_GENERATION_MIGRATION_ID,
  STORE_GENERATION_TABLE,
  writeStoreGeneration,
} from "./generation.ts";

/** Optional storage capability supplied by trusted assembly; the locked SQL port stays unchanged. */
export interface StateImageStore extends SqlDatabase {
  exportImage(inspect?: (image: SqlDatabase) => void): Uint8Array;
  restoreImage(
    image: Uint8Array,
    validate: (candidate: SqlDatabase) => void,
    prepare: (candidate: SqlDatabase) => void,
    verify: () => void,
  ): void;
}

export interface UpgradeStore extends StateImageStore {
  backupUpgrade(label: string, directory?: string): UpgradeBackup;
}

export interface UpgradeBackup {
  readonly name: string;
  discard(): void;
}

export interface Fence {
  readonly subject: string;
  readonly holder: LeaseHolder;
  readonly generation: number;
}
export interface WriteOptions extends PutOptions {
  readonly requestId?: string;
  readonly fence?: Fence;
  /** Revisions used to validate this write; 0 asserts that a key remains absent. */
  readonly readSet?: readonly {
    readonly key: string;
    readonly expectRevision: number;
  }[];
  readonly guard?: () => void;
}
/** Guards a batch write applies to the whole batch (see putMany). */
export interface BatchWriteOptions {
  readonly appendEntries?: () => readonly BatchEntry[];
  readonly fence?: Fence;
  readonly readSet?: WriteOptions["readSet"];
  readonly removals?: readonly {
    readonly key: string;
    readonly expectRevision: number;
  }[];
  readonly private?: readonly {
    readonly key: string;
    readonly epoch: number;
    readonly value: unknown;
  }[];
  /** Admits the prepared batch inside its transaction, before any record or event write. */
  readonly admit?: (
    records: readonly StateRecord[],
    events: readonly StateEvent[],
  ) => void;
  readonly guard?: () => void;
  readonly receipt?: RetryRequest & { readonly key: string };
}
export interface RemovingBatch {
  putManyRemoving(
    entries: readonly BatchEntry[],
    removals: NonNullable<BatchWriteOptions["removals"]>,
    options?: BatchOptions,
  ): readonly StateRecord[];
}
export interface DeleteWriteOptions extends DeleteOptions {
  readonly fence?: Fence;
  readonly guard?: () => boolean;
}
/** What a numbered write's builder returns: the value, and any records it depends on. */
export interface NumberedBuild {
  readonly value: unknown;
  readonly readSet?: WriteOptions["readSet"];
}
interface RetryRequest {
  readonly id: string;
  readonly input: unknown;
}
export interface NumberedOptions {
  readonly fence?: Fence;
  readonly allocated?: (key: string) => undefined;
  readonly request?: RetryRequest;
  /** With no floor, refuse with this message when live keys or record history exist, instead of backfilling. */
  readonly refuseMissing?: string;
}
export interface AcquireOptions extends BatchOptions {
  readonly metadata?: unknown;
  readonly entries?: readonly BatchEntry[];
}

export interface StoreBackup {
  readonly image: Uint8Array;
  readonly schemaVersion: string;
  readonly eventHighWaterMark: number;
  readonly tables: Readonly<Record<string, number>>;
}
export interface Snapshot {
  readonly image: string;
  readonly eventHighWaterMark: number;
  readonly domains: readonly DomainData[];
  readonly format: "forge.state/1";
  readonly records: readonly StateRecord[];
  readonly events: readonly StateEvent[];
  readonly leases: readonly {
    readonly namespace: string;
    readonly lease: LeaseRecord;
  }[];
  readonly requests: readonly {
    readonly namespace: string;
    readonly requestId: string;
    readonly fingerprint: string;
    readonly result: string;
  }[];
}
/** Only trusted assembly supplies registrations; clients never receive SQL or this interface. */
export interface ReviewedDomain {
  readonly namespace: string;
  readonly reviewedDigest: string;
  readonly migrations: readonly Migration[];
  readonly tables: readonly string[];
  readonly usage?: Record<string, readonly string[]>;
}

function invalid(message: string): never {
  throw new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });
}
export function json(value: unknown): string {
  const seen = new Set<object>();
  const walk = (input: unknown): unknown => {
    if (
      input === null ||
      typeof input === "string" ||
      typeof input === "boolean"
    )
      return input;
    if (typeof input === "number" && Number.isFinite(input)) return input;
    if (typeof input !== "object" || seen.has(input))
      return invalid("State values must be finite JSON without cycles");
    seen.add(input);
    let result: unknown;
    if (Array.isArray(input)) {
      for (let index = 0; index < input.length; index++)
        if (!Object.hasOwn(input, index))
          invalid("State arrays must not contain holes");
      result = input.map(walk);
    } else {
      if (
        Object.getPrototypeOf(input) !== Object.prototype &&
        Object.getPrototypeOf(input) !== null
      )
        return invalid("State values must be plain JSON");
      result = Object.fromEntries(
        Object.keys(input)
          .sort()
          .map((key) => [key, walk((input as Record<string, unknown>)[key])]),
      );
    }
    seen.delete(input);
    return result;
  };
  return JSON.stringify(walk(value));
}
function body<T>(row: SqlRow | undefined): T | undefined {
  return row === undefined ? undefined : (JSON.parse(String(row.body)) as T);
}
function keyValid(key: string): void {
  if (key.length === 0 || key.length > 500)
    invalid("Key must contain 1 to 500 characters");
}
function wellFormedText(value: string, position: string): void {
  if (!value.isWellFormed())
    invalid(`${position} must be well-formed UTF-16 text`);
}
export function checkLeaseSubject(
  subject: string,
  _mode: "acquire" | "held",
  current?: LeaseRecord,
): void {
  keyValid(subject);
  if (current?.subject !== subject) wellFormedText(subject, "Lease subject");
}
export function leaseExpiry(now: number, durationMs: number): string {
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0 ||
    !Number.isSafeInteger(now + durationMs)
  )
    invalid("Lease duration must produce a future finite expiry");
  if (Number.isNaN(new Date(now + durationMs).getTime()))
    invalid("Lease duration exceeds the date range");
  return new Date(now + durationMs).toISOString();
}
export function checkLeaseRecord(lease: LeaseRecord): void {
  if (!validateLeaseRecord(lease).ok || !Number.isSafeInteger(lease.generation))
    invalid("Invalid lease");
}
/** The longest stored floor text accepted: the wrapper of a two-field value is well under this. */
const FLOOR_TEXT_MAX = 4096;
const EVENT_RESERVE_BYTES = 1048576;
const READ_SET_BATCH = 256;
/** The stored floor's number; any value that is not the exact floor shape is refused, never read as zero. */
export function floorNumber(value: unknown, prefix: string): number {
  const number = allocationFloorNumber(value, prefix);
  return number === undefined ? invalid("Invalid allocation record") : number;
}
function copyReadSet(value: unknown): WriteOptions["readSet"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return invalid("Invalid read set");
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object")
      return invalid("Invalid read-set revision");
    const read = entry as Record<string, unknown>;
    if (
      typeof read.key !== "string" ||
      typeof read.expectRevision !== "number" ||
      !Number.isSafeInteger(read.expectRevision) ||
      read.expectRevision < 0
    )
      return invalid("Invalid read-set revision");
    keyValid(read.key);
    return { key: read.key, expectRevision: read.expectRevision };
  });
}
function namespaceValid(namespace: string): void {
  if (!validateStateNamespace(namespace).ok) invalid("Invalid namespace");
}

function upperBound(prefix: string): string | undefined {
  // SQLite's binary UTF-8 order needs a code-point successor, carrying past U+10FFFF.
  const points = Array.from(prefix);
  while (points.length > 0) {
    const point = points.pop()!.codePointAt(0)!;
    if (point === 0x10ffff) continue;
    return (
      points.join("") +
      String.fromCodePoint(point === 0xd7ff ? 0xe000 : point + 1)
    );
  }
  return undefined;
}

// The same constructors define live history and the exact history restore accepts.
function recordEvent(record: StateRecord, requestId?: string): StateEvent {
  return {
    type: `${record.namespace}:record.updated@1`,
    namespace: record.namespace,
    key: record.key,
    revision: record.revision,
    at: record.updatedAt,
    actor: record.updatedBy,
    ...(requestId === undefined ? {} : { requestId }),
    data: record.value,
  };
}
const retiredEventType = (namespace: string) => `${namespace}:record.retired@1`;
const retirementTombstone = Object.freeze({ retired: true });
const CHECKPOINT_TOMBSTONE_MISMATCH = `CASE WHEN json_valid(checkpoint_record.body)
  THEN json_type(checkpoint_record.body,'$.value') IS NOT 'object'
    OR json_extract(checkpoint_record.body,'$.value') IS NOT ?
  ELSE 1 END`;
const RETIRED_EVENT_MISMATCH = `CASE WHEN json_valid(retired_event.body)
  THEN COALESCE(json_extract(retired_event.body,'$.type'),'') NOT IN
      (retired_event.namespace||':record.retired@1',retired_event.namespace||':record.deleted@1')
    OR json_type(retired_event.body,'$.requestId') IS NOT NULL
    OR CASE json_extract(retired_event.body,'$.type')
      WHEN retired_event.namespace||':record.deleted@1' THEN json_type(retired_event.body,'$.data') IS NOT NULL
      ELSE retired_event.sequence=ledger.through_sequence END
  ELSE 1 END`;
function tombstoneEvent(event: StateEvent): StateEvent {
  return {
    type: retiredEventType(event.namespace),
    namespace: event.namespace,
    key: event.key,
    revision: event.revision,
    at: event.at,
    actor: event.actor,
    data: retirementTombstone,
  };
}
function deletionEvent(
  record: Pick<StateRecord, "namespace" | "key" | "revision">,
  actor: Actor,
  at: string,
): StateEvent {
  return {
    type: `${record.namespace}:record.deleted@1`,
    namespace: record.namespace,
    key: record.key,
    revision: record.revision + 1,
    at,
    actor,
  };
}
function acquisitionInput(options?: AcquireOptions) {
  if (options?.entries !== undefined)
    return {
      entries: options.entries,
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    };
  return options?.metadata === undefined ? {} : { metadata: options.metadata };
}
function acquisitionEvent(
  namespace: string,
  lease: LeaseRecord,
  previous: LeaseRecord | undefined,
  at: string,
  requestId: string,
  options?: AcquireOptions,
): StateEvent {
  const decision = decideLease(previous, {
    mode: "acquire",
    subject: lease.subject,
    holder: lease.holder,
    nowMs: Date.parse(at),
  });
  if (!decision.ok || decision.kind !== "acquired")
    invalid("Invalid acquisition event");
  return {
    type: `${namespace}:lease.${decision.reacquired ? "reacquired" : "acquired"}@1`,
    namespace,
    key: lease.subject,
    revision: lease.generation,
    at,
    actor: lease.holder.actor,
    requestId,
    data: {
      lease,
      previous: previous ?? null,
      ...(options === undefined ? {} : { options }),
    },
  };
}
function changedLeaseEvent(
  namespace: string,
  previous: LeaseRecord,
  holder: LeaseHolder,
  at: string,
  expiresAt?: string,
): StateEvent {
  const lease =
    expiresAt === undefined
      ? { ...previous, holder, releasedAt: at }
      : { ...previous, holder, expiresAt };
  return {
    type: `${namespace}:lease.${expiresAt === undefined ? "released" : "renewed"}@1`,
    namespace,
    key: lease.subject,
    revision: lease.generation,
    at,
    actor: lease.holder.actor,
    data: lease,
  };
}

interface ReceiptPlan {
  fingerprint: string;
  result: string;
  kind: "put" | "putNext" | "putMany" | "acquire";
  readSet: WriteOptions["readSet"];
  fence: Fence | null;
  durationMs: number | undefined;
  numbered: Record<string, unknown> | undefined;
  createdAt: number | undefined;
}
function digest(value: unknown): string {
  return createHash("sha256").update(json(value)).digest("hex");
}
function batchPrefix(key: string): string | undefined {
  const digits = /\d+$/.exec(key)?.[0];
  return digits && /[1-9]/.test(digits)
    ? key.slice(0, -digits.length)
    : undefined;
}
const batchInput = (prefix: string, actor: Actor, input: unknown) => ({
  kind: "putMany",
  prefix,
  actor,
  input: digest(input),
});
const eventRecord = (event: StateEvent): StateRecord => ({
  namespace: event.namespace,
  key: event.key,
  revision: event.revision,
  value: event.data,
  updatedAt: event.at,
  updatedBy: event.actor,
});
function receiptPlan(row: SqlRow): ReceiptPlan {
  const input = parseRestoreJson(String(row.fingerprint)) as Record<
    string,
    unknown
  >;
  const result = parseRestoreJson(String(row.result));
  if (
    !input ||
    Array.isArray(input) ||
    json(input) !== row.fingerprint ||
    (input.kind !== "put" &&
      input.kind !== "putNext" &&
      input.kind !== "putMany" &&
      input.kind !== "acquire")
  )
    invalid("Invalid imported request JSON");
  const fence = input.kind === "put" ? (input.fence as Fence | null) : null;
  if (
    fence !== null &&
    (!fence ||
      typeof fence.subject !== "string" ||
      !validateLeaseHolder(fence.holder).ok ||
      !Number.isSafeInteger(fence.generation) ||
      json(fence) !==
        json({
          subject: fence.subject,
          holder: fence.holder,
          generation: fence.generation,
        }))
  )
    invalid("Invalid imported request fence");
  return {
    fingerprint: digest(input),
    result: digest(result),
    kind: input.kind,
    readSet: input.kind === "put" ? copyReadSet(input.readSet) : undefined,
    fence,
    durationMs:
      typeof input.durationMs === "number" ? input.durationMs : undefined,
    numbered:
      input.kind === "putNext" || input.kind === "putMany" ? input : undefined,
    createdAt:
      (typeof row.created_at === "number" ||
        typeof row.created_at === "bigint") &&
      Number.isSafeInteger(Number(row.created_at))
        ? Number(row.created_at)
        : undefined,
  };
}

function validateReceipt(
  row: SqlRow,
  events: {
    event: StateEvent | undefined;
    revision: (key: string) => number;
    lease: (subject: string) => LeaseRecord | undefined;
    plan: ReceiptPlan;
  },
): void {
  let input: Record<string, unknown>;
  let result: unknown;
  try {
    input = parseRestoreJson(String(row.fingerprint)) as Record<
      string,
      unknown
    >;
    result = parseRestoreJson(String(row.result));
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      json(input) !== row.fingerprint
    )
      invalid("Invalid imported request fingerprint");
    json(result);
  } catch {
    invalid("Invalid imported request JSON");
  }
  const event = events.event;
  if (!event) invalid("Imported request needs exactly one matching event");
  if (
    digest(input) !== events.plan.fingerprint ||
    digest(result) !== events.plan.result
  )
    invalid("Invalid imported request JSON");
  if (input.kind === "put") {
    const record = result as StateRecord;
    const readSet = copyReadSet(input.readSet);
    if (
      !validateStateRecord(record).ok ||
      !Number.isSafeInteger(record.revision) ||
      event.type !== `${event.namespace}:record.updated@1` ||
      json(record) !== json(eventRecord(event)) ||
      json(input) !==
        json({
          kind: "put",
          key: event.key,
          value: event.data,
          actor: event.actor,
          revision: events.revision(event.key),
          fence: input.fence,
          ...(readSet === undefined ? {} : { readSet }),
        })
    )
      invalid("Imported put receipt does not match its operation");
    if (readSet !== undefined) {
      for (const read of readSet)
        if (events.revision(read.key) !== read.expectRevision)
          invalid("Imported request read set does not match accepted history");
    }
    if (input.fence !== null) {
      const fence = input.fence as Fence;
      if (
        !fence ||
        typeof fence !== "object" ||
        typeof fence.subject !== "string" ||
        !validateLeaseHolder(fence.holder).ok ||
        !Number.isSafeInteger(fence.generation) ||
        json(fence) !==
          json({
            subject: fence.subject,
            holder: fence.holder,
            generation: fence.generation,
          })
      )
        invalid("Invalid imported request fence");
      const lease = events.lease(fence.subject);
      if (lease !== undefined && !validateLeaseRecord(lease).ok)
        invalid("Invalid imported request lease history");
      if (
        !decideLease(lease, {
          mode: "held",
          ...fence,
          nowMs: Date.parse(event.at),
        }).ok
      )
        invalid("Imported request fence does not match its lease");
    }
  } else if (input.kind === "putNext" || input.kind === "putMany") {
    const record = result as StateRecord;
    if (
      !validateStateRecord(record).ok ||
      record.revision !== 1 ||
      event.type !== `${event.namespace}:record.updated@1` ||
      json(record) !== json(eventRecord(event)) ||
      typeof input.prefix !== "string" ||
      !event.key.startsWith(input.prefix) ||
      (input.kind === "putNext"
        ? !/^[1-9]\d*$/.test(event.key.slice(input.prefix.length))
        : batchPrefix(event.key) !== input.prefix) ||
      typeof input.input !== "string" ||
      !/^[0-9a-f]{64}$/.test(input.input) ||
      events.plan.createdAt !== Date.parse(event.at) ||
      json(input) !==
        json({
          kind: input.kind,
          prefix: input.prefix,
          actor: event.actor,
          input: input.input,
        })
    )
      invalid("Imported numbered receipt does not match its operation");
  } else if (input.kind === "acquire") {
    const lease = result as LeaseRecord;
    const data = event.data as {
      lease?: unknown;
      previous?: LeaseRecord | null;
      options?: AcquireOptions;
    } | null;
    const duration = input.durationMs;
    if (
      !validateLeaseRecord(lease).ok ||
      !Number.isSafeInteger(lease.generation) ||
      !data ||
      typeof data !== "object" ||
      json(data.lease) !== json(lease) ||
      (data.previous !== null && !validateLeaseRecord(data.previous).ok) ||
      event.key !== lease.subject ||
      event.revision !== lease.generation ||
      json(event.actor) !== json(lease.holder.actor) ||
      typeof duration !== "number" ||
      !Number.isSafeInteger(duration) ||
      duration <= 0 ||
      !Number.isSafeInteger(Date.parse(event.at) + duration) ||
      lease.expiresAt !==
        new Date(Date.parse(event.at) + duration).toISOString() ||
      lease.releasedAt !== undefined ||
      json(input) !==
        json({
          kind: "acquire",
          subject: lease.subject,
          holder: lease.holder,
          durationMs: duration,
          ...acquisitionInput(data.options),
        })
    )
      invalid("Imported acquisition receipt does not match its operation");
    for (const read of copyReadSet(data.options?.readSet) ?? [])
      if (events.revision(read.key) !== read.expectRevision)
        invalid("Imported request read set does not match accepted history");
    const decision = decideLease(data.previous ?? undefined, {
      mode: "acquire",
      subject: lease.subject,
      holder: lease.holder,
      nowMs: Date.parse(event.at),
    });
    if (
      !decision.ok ||
      decision.kind !== "acquired" ||
      decision.generation !== lease.generation ||
      event.type !==
        `${event.namespace}:lease.${decision.reacquired ? "reacquired" : "acquired"}@1`
    )
      invalid("Imported acquisition receipt does not match its event");
  } else invalid("Unknown imported request operation");
}

export class RestoreConsistencyFailure extends ForgeFailure {
  readonly table: string;
  readonly key: string;
  constructor(table: string, key: string) {
    super({
      code: "INPUT_INVALID",
      message: `Inconsistent imported ${table} key ${key}`,
      retry: "never",
    });
    this.name = "RestoreConsistencyFailure";
    this.table = table;
    this.key = key;
  }
}

/** Which numbered keys a restore replay reports on: those in `namespace` whose key is `prefix` and a number. */
export interface NumberedRequest {
  readonly namespace: string;
  readonly prefix: string;
  /** Also report every other prefix this maps a numbered key in `namespace` to; the caller names them, never core. */
  readonly family?: (key: string) => string | undefined;
}
/**
 * The highest number any accepted record under the prefix ever held, the highest earlier floor value, and the
 * floor key's last verified revision (0 when it has no history), read from the replay's parsed event types.
 */
export interface NumberedSummary {
  readonly highest: number;
  readonly earlier: number;
  readonly floorRevision: number;
  /** With a `family`, one summary per other observed prefix, in prefix order. */
  readonly groups?: ReadonlyMap<string, NumberedSummary>;
}
/** The number after `prefix` when it is a positive decimal (the rule #highest applies in SQL); an unsafe one is refused. */
export function suffixNumber(key: string, prefix: string): number | undefined {
  if (!key.startsWith(prefix)) return undefined;
  const text = key.slice(prefix.length);
  if (!/^[1-9][0-9]*$/.test(text)) return undefined;
  const number = Number(text);
  if (!Number.isSafeInteger(number))
    return invalid("Allocation history holds an unsafe number");
  return number;
}

const restorePageSize = 16;
/** Largest accepted restore page size; a larger value is rejected, never clamped. */
const restorePageMax: number = 1000;

function* restoredRows(
  db: SqlDatabase,
  table: string,
  columns: string,
  keys: readonly string[],
  pageSize: number,
  startAfter?: readonly SqlValue[],
  firstPage?: readonly SqlRow[],
): Generator<SqlRow> {
  let after = startAfter;
  for (;;) {
    const rows =
      firstPage ??
      db.all(
        `SELECT ${columns} FROM ${table}${after === undefined ? "" : ` WHERE (${keys.join(",")}) > (${keys.map(() => "?").join(",")})`} ORDER BY ${keys.join(",")} LIMIT ?`,
        [...(after ?? []), pageSize],
      );
    firstPage = undefined;
    for (const row of rows) yield row;
    if (rows.length < pageSize) return;
    after = keys.map((column) => rows.at(-1)![column]!);
  }
}

function verifyRetirementLedger(
  db: SqlDatabase,
  high: number,
  pageSize: number,
): void {
  for (const row of restoredRows(
    db,
    "state_retired",
    "namespace,through_sequence,at",
    ["namespace"],
    pageSize,
  )) {
    const namespace = String(row.namespace);
    if (
      db.get("SELECT 1 FROM state_records WHERE namespace=? LIMIT 1", [
        namespace,
      ])
    )
      throw new RestoreConsistencyFailure("state_records", namespace);
    const through = Number(row.through_sequence);
    const at = typeof row.at === "string" ? Date.parse(row.at) : NaN;
    const boundary = db.get(
      "SELECT sequence FROM state_events WHERE namespace=? ORDER BY sequence DESC LIMIT 1",
      [namespace],
    );
    const deletion =
      boundary === undefined
        ? db.get(
            "SELECT 1 FROM state_checkpoint_deleted JOIN state_checkpoint_header ON id=1 WHERE namespace=? AND sequence=? AND archive_through>=?",
            [namespace, through, through],
          ) !== undefined
        : Number(boundary.sequence) === through;
    if (
      typeof row.namespace !== "string" ||
      !validateStateNamespace(namespace).ok ||
      !Number.isSafeInteger(through) ||
      through < 1 ||
      through > high ||
      !Number.isFinite(at) ||
      new Date(at).toISOString() !== row.at ||
      !deletion ||
      db.get(
        `SELECT 1 FROM state_checkpoint_live AS checkpoint_record
         WHERE namespace=? AND (sequence>? OR ${CHECKPOINT_TOMBSTONE_MISMATCH})
         LIMIT 1`,
        [namespace, through, json(retirementTombstone)],
      ) ||
      db.get(
        "SELECT 1 FROM state_requests WHERE namespace=? UNION ALL SELECT 1 FROM state_checkpoint_receipts WHERE namespace=? UNION ALL SELECT 1 FROM state_leases WHERE namespace=? UNION ALL SELECT 1 FROM state_checkpoint_leases WHERE namespace=? LIMIT 1",
        [namespace, namespace, namespace, namespace],
      ) ||
      db.get(
        `SELECT 1 FROM state_events AS retired_event JOIN state_retired AS ledger ON ledger.namespace=retired_event.namespace
         WHERE retired_event.namespace=? AND ${RETIRED_EVENT_MISMATCH} LIMIT 1`,
        [namespace],
      )
    )
      throw new RestoreConsistencyFailure("state_retired", namespace);
  }
}

/** Reproduce all event-derived tables before accepting an image. Domain tables and
 * registration/migration ledgers have no event provenance; schema and FK checks cover them. */
export function verifyEventDerivedState(
  candidate: SqlDatabase,
  highWaterMark: number,
  pageSize: number = restorePageSize,
  numbered?: NumberedRequest,
  // Trusted callers verifying older images supply the capability from their validated ledger.
  checkpointCapable = true,
): NumberedSummary | undefined {
  if (!Number.isSafeInteger(highWaterMark) || highWaterMark < 0)
    throw new RestoreConsistencyFailure("state_events", "high-water mark");
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize <= 0 ||
    pageSize > restorePageMax
  )
    throw new RestoreConsistencyFailure("state_events", "high-water mark");
  const rows = (
    table: string,
    columns: string,
    keys: readonly string[],
    startAfter?: readonly SqlValue[],
    firstPage?: readonly SqlRow[],
  ) =>
    restoredRows(
      candidate,
      table,
      columns,
      keys,
      pageSize,
      startAfter,
      firstPage,
    );
  const { checkpoint, receipts, hasRequestAge } = readReplayStart(
    candidate,
    pageSize,
    checkpointCapable,
  );
  const compacted = (checkpoint?.archiveThrough ?? 0) > 0;
  if (numbered !== undefined && checkpoint !== undefined)
    throw new RestoreConsistencyFailure(
      "state_checkpoint_header",
      "numbered summary from a checkpoint is not supported yet",
    );
  const records = new Map<string, { revision: number; digest: string }>();
  const historical = new Map<string, { revision: number }>();
  const recordRevisions = new Map<string, number>();
  const leases = new Map<string, LeaseRecord>();
  if (compacted)
    for (const [namespace, subject, , , body] of checkpoint!.leases)
      leases.set(
        json([namespace, subject]),
        parseRestoreJson(body) as LeaseRecord,
      );
  const leaseSequences = new Map<string, number>();
  const requests = new Map<string, number>();
  const plans = new Map<string, ReceiptPlan | boolean>();
  const key = (namespace: string, name: string): string =>
    json([namespace, name]);
  const allocator = new Map<string, number>();
  for (const [namespace, prefix, , highest] of checkpoint?.floors ?? []) {
    const id = key(namespace, prefix);
    allocator.set(id, Math.max(allocator.get(id) ?? 0, highest));
  }
  for (const [namespace, name, , revision, digest] of checkpoint?.live ?? []) {
    const id = key(namespace, name);
    records.set(id, { revision, digest: digest.slice("sha256:".length) });
    recordRevisions.set(id, revision);
  }
  for (const [namespace, name, , revision] of checkpoint?.deleted ?? [])
    recordRevisions.set(key(namespace, name), revision);
  const reject = (table: string, name: string): never => {
    throw new RestoreConsistencyFailure(table, name);
  };
  const rowKey = (table: string, row: SqlRow, column: string): string => {
    const namespace = row.namespace;
    const name = row[column];
    if (typeof namespace !== "string" || typeof name !== "string")
      // Preserve main's failure label, but never use coerced values for a lookup.
      return reject(table, key(String(namespace), String(name)));
    return key(namespace, name);
  };
  const inspect = (table: string, name: string, check: () => void): void => {
    try {
      check();
    } catch (error) {
      if (error instanceof RestoreConsistencyFailure) throw error;
      reject(table, name);
    }
  };
  // Read only receipt constraints and digests before replay, never retain their value bodies.
  for (const row of rows(
    "state_requests",
    hasRequestAge
      ? "namespace,request_id,fingerprint,result,created_at"
      : "namespace,request_id,fingerprint,result",
    ["namespace", "request_id"],
    undefined,
    receipts,
  )) {
    if (typeof row.namespace !== "string" || typeof row.request_id !== "string")
      continue;
    const id = key(row.namespace, row.request_id);
    try {
      plans.set(id, receiptPlan(row));
    } catch {
      plans.set(id, false);
    }
  }
  for (const [
    namespace,
    name,
    sequence,
    fingerprint,
    result,
  ] of checkpoint?.receipts ?? []) {
    const id = key(namespace, name);
    const plan = plans.get(id);
    if (
      !plan ||
      typeof plan === "boolean" ||
      `sha256:${plan.fingerprint}` !== fingerprint ||
      `sha256:${plan.result}` !== result
    )
      reject("state_requests", id);
    requests.set(id, sequence);
    if (compacted) plans.set(id, true);
  }
  // Two numbers per observed prefix, folded from rows as they are verified: never the events or the keys themselves.
  const tally = new Map<string, { highest: number; earlier: number }>();
  const slot = (prefix: string) => {
    if (!tally.has(prefix)) tally.set(prefix, { highest: 0, earlier: 0 });
    return tally.get(prefix)!;
  };
  if (numbered) slot(numbered.prefix);
  // A floor key names its prefix; any other key belongs to the prefix its number follows.
  const groupOf = (namespace: string, name: string, floor: boolean) => {
    if (numbered?.namespace !== namespace) return undefined;
    const prefix = floor ? name.slice("allocation:".length) : name;
    if (floor && !name.startsWith("allocation:")) return undefined;
    if (floor ? prefix === numbered.prefix : name.startsWith(numbered.prefix))
      return numbered.prefix;
    const family = numbered.family?.(floor ? `${prefix}1` : name);
    return !floor || family === prefix ? family : undefined;
  };
  const number = (namespace: string, name: string): void => {
    const prefix = groupOf(namespace, name, false);
    if (prefix !== undefined)
      slot(prefix).highest = Math.max(
        slot(prefix).highest,
        suffixNumber(name, prefix) ?? 0,
      );
  };
  const reserved = (event: StateEvent): void => {
    if (checkpoint && event.key.startsWith("allocation:")) {
      const prefix = event.key.slice("allocation:".length);
      const number = allocationFloorNumber(event.data, prefix);
      const id = key(event.namespace, prefix);
      if (number !== undefined)
        allocator.set(id, Math.max(allocator.get(id) ?? 0, number));
    }
    const prefix = groupOf(event.namespace, event.key, true);
    if (prefix !== undefined)
      try {
        slot(prefix).earlier = Math.max(
          slot(prefix).earlier,
          floorNumber(event.data, prefix),
        );
      } catch {
        // A value that is not a floor reserves nothing.
      }
  };
  const verifyLeaseSeeds = () => {
    if (compacted) return;
    if (checkpoint && leases.size !== checkpoint.leases.length)
      reject("state_checkpoint_leases", "covered replay");
    for (const [namespace, subject, sequence, , body] of checkpoint?.leases ??
      []) {
      const id = key(namespace, subject);
      if (
        leaseSequences.get(id) !== sequence ||
        json(leases.get(id)) !== json(parseRestoreJson(body))
      )
        reject("state_checkpoint_leases", id);
    }
  };
  const covered = checkpoint?.coveredSequence ?? 0;
  const retirementBoundaries = new Map<string, number>();
  let sequence = covered;
  for (const row of rows(
    "state_events",
    "sequence,namespace,key,body",
    ["sequence"],
    checkpoint === undefined ? undefined : [0],
  )) {
    const eventSequence = Number(row.sequence);
    if (eventSequence < 1) reject("state_events", "sequence");
    if (eventSequence > covered && sequence === covered) verifyLeaseSeeds();
    const id = rowKey("state_events", row, "key");
    if (eventSequence > covered && eventSequence !== ++sequence)
      reject("state_events", id);
    inspect("state_events", id, () => {
      const event = parseRestoreJson(String(row.body)) as StateEvent;
      if (
        !validateStateEvent(event).ok ||
        !Number.isSafeInteger(event.revision) ||
        event.namespace !== row.namespace ||
        event.key !== row.key
      )
        reject("state_events", id);

      const coveredEvent = eventSequence <= covered;
      const tombstone = event.type === retiredEventType(event.namespace);
      if (tombstone) {
        const through =
          retirementBoundaries.get(event.namespace) ??
          Number(
            candidate.get(
              "SELECT through_sequence FROM state_retired WHERE namespace=?",
              [event.namespace],
            )?.through_sequence ?? 0,
          );
        if (
          !Number.isSafeInteger(through) ||
          eventSequence > through ||
          json(event) !== json(tombstoneEvent(event))
        )
          reject("state_events", id);
        retirementBoundaries.set(event.namespace, through);
      }
      if (compacted && coveredEvent) return;
      if (event.requestId !== undefined) {
        const request = key(event.namespace, event.requestId);
        if (
          requests.get(request) !== (coveredEvent ? eventSequence : undefined)
        )
          reject("state_requests", request);
        requests.set(request, eventSequence);
        const plan = plans.get(request);
        if (plan && typeof plan !== "boolean") {
          try {
            const priorRecords = coveredEvent ? historical : records;
            const result =
              plan.kind === "acquire"
                ? (event.data as { lease: LeaseRecord }).lease
                : eventRecord(event);
            const options = (
              event.data as { options?: AcquireOptions } | undefined
            )?.options;
            const input =
              plan.numbered ??
              (plan.kind === "put"
                ? {
                    kind: "put",
                    key: event.key,
                    value: event.data,
                    actor: event.actor,
                    revision: priorRecords.get(id)?.revision ?? 0,
                    fence: plan.fence,
                    ...(plan.readSet === undefined
                      ? {}
                      : { readSet: plan.readSet }),
                  }
                : {
                    kind: "acquire",
                    subject: event.key,
                    holder: (result as LeaseRecord).holder,
                    durationMs: plan.durationMs,
                    ...acquisitionInput(options),
                  });
            const row = {
              namespace: event.namespace,
              request_id: event.requestId,
              fingerprint: json(input),
              result: json(result),
            };
            const events = {
              event,
              plan,
              revision: (name: string): number =>
                priorRecords.get(key(event.namespace, name))?.revision ?? 0,
              lease: (subject: string): LeaseRecord | undefined =>
                leases.get(key(event.namespace, subject)),
            };
            validateReceipt(row, events);
            plans.set(request, true);
          } catch {
            plans.set(request, false);
          }
        }
      }
      if (
        coveredEvent &&
        (tombstone ||
          event.type === `${event.namespace}:record.updated@1` ||
          event.type === `${event.namespace}:record.deleted@1`)
      ) {
        if (event.type.endsWith("deleted@1")) historical.delete(id);
        else historical.set(id, { revision: event.revision });
        return;
      }
      if (tombstone || event.type === `${event.namespace}:record.updated@1`) {
        if (event.revision !== (recordRevisions.get(id) ?? 0) + 1)
          reject("state_records", id);
        const record: StateRecord = {
          namespace: event.namespace,
          key: event.key,
          revision: event.revision,
          value: event.data,
          updatedAt: event.at,
          updatedBy: event.actor,
        };
        if (
          !tombstone &&
          json(event) !== json(recordEvent(record, event.requestId))
        )
          reject("state_events", id);
        records.set(id, { revision: record.revision, digest: digest(record) });
        recordRevisions.set(id, record.revision);
        reserved(event);
      } else if (event.type === `${event.namespace}:record.deleted@1`) {
        const previous = records.get(id);
        if (
          !previous ||
          json(event) !==
            json(
              deletionEvent(
                {
                  namespace: event.namespace,
                  key: event.key,
                  revision: previous.revision,
                },
                event.actor,
                event.at,
              ),
            )
        )
          reject("state_records", id);
        records.delete(id);
        recordRevisions.set(id, event.revision);
        number(event.namespace, event.key);
      } else {
        const prior = leases.get(id);
        let lease: LeaseRecord;
        if (
          event.type === `${event.namespace}:lease.acquired@1` ||
          event.type === `${event.namespace}:lease.reacquired@1`
        ) {
          const data = event.data as {
            lease: LeaseRecord;
            previous: LeaseRecord | null;
            options?: AcquireOptions;
          };
          lease = data.lease;
          if (
            json(event) !==
              json(
                acquisitionEvent(
                  event.namespace,
                  lease,
                  prior,
                  event.at,
                  event.requestId!,
                  data.options,
                ),
              ) ||
            !validateLeaseRecord(lease).ok
          )
            reject("state_leases", id);
          const decision = decideLease(prior, {
            mode: "acquire",
            subject: event.key,
            holder: lease.holder,
            nowMs: Date.parse(event.at),
          });
          if (
            !decision.ok ||
            decision.kind !== "acquired" ||
            decision.generation !== lease.generation ||
            event.type !==
              `${event.namespace}:lease.${decision.reacquired ? "reacquired" : "acquired"}@1` ||
            lease.releasedAt !== undefined ||
            Date.parse(lease.expiresAt) <= Date.parse(event.at) ||
            event.requestId === undefined
          )
            reject("state_leases", id);
        } else if (
          event.type === `${event.namespace}:lease.renewed@1` ||
          event.type === `${event.namespace}:lease.released@1`
        ) {
          lease = event.data as LeaseRecord;
          if (!prior || !validateLeaseRecord(lease).ok)
            reject("state_leases", id);
          if (event.type === `${event.namespace}:lease.renewed@1`) {
            if (
              !decideLease(prior, {
                mode: "held",
                subject: event.key,
                holder: lease.holder,
                generation: lease.generation,
                nowMs: Date.parse(event.at),
              }).ok ||
              json(event) !==
                json(
                  changedLeaseEvent(
                    event.namespace,
                    prior!,
                    lease.holder,
                    event.at,
                    lease.expiresAt,
                  ),
                ) ||
              Date.parse(lease.expiresAt) <= Date.parse(event.at)
            )
              reject("state_leases", id);
          } else if (
            !decideLease(prior, {
              mode: "held",
              subject: event.key,
              holder: lease.holder,
              generation: lease.generation,
              nowMs: Date.parse(event.at),
            }).ok ||
            json(event) !==
              json(
                changedLeaseEvent(
                  event.namespace,
                  prior!,
                  lease.holder,
                  event.at,
                ),
              )
          )
            reject("state_leases", id);
        } else return reject("state_events", id);
        if (
          lease.subject !== event.key ||
          lease.generation !== event.revision ||
          !Number.isSafeInteger(lease.generation) ||
          json(lease.holder.actor) !== json(event.actor)
        )
          reject("state_leases", id);
        leases.set(id, lease);
        leaseSequences.set(id, eventSequence);
      }
    });
  }
  if (sequence === covered) verifyLeaseSeeds();
  if (sequence !== highWaterMark) reject("state_events", "high-water mark");
  for (const [id, highest] of allocator) {
    const [namespace, prefix] = JSON.parse(id) as [string, string];
    let required = highest;
    for (const record of recordRevisions.keys()) {
      const [ns, name] = JSON.parse(record) as [string, string];
      if (ns === namespace)
        required = Math.max(required, suffixNumber(name, prefix) ?? 0);
    }
    allocator.set(id, required);
  }
  const verifyRows = (
    table: string,
    columns: string,
    keys: readonly string[],
    check: (row: SqlRow) => void,
  ): void => {
    for (const row of rows(table, columns, keys)) {
      try {
        check(row);
      } catch (error) {
        if (!(error instanceof RestoreConsistencyFailure)) throw error;
        // Only unverified keys remain in replay state; scan that suffix by rowid.
        let after: readonly SqlValue[] = [];
        for (;;) {
          let page: readonly SqlRow[];
          try {
            page = candidate.all(
              `SELECT rowid,${columns} FROM ${table} WHERE (${keys.join(",")}) >= (${keys.map(() => "?").join(",")})${after.length ? " AND rowid > ?" : ""} ORDER BY rowid LIMIT ?`,
              [...keys.map((column) => row[column]!), ...after, pageSize],
            );
          } catch {
            throw error;
          }
          for (const remaining of page) check(remaining);
          // Keep the original rejection even if the candidate changes mid-read.
          if (page.length < pageSize) throw error;
          after = [page.at(-1)!.rowid!];
        }
      }
    }
  };
  const verifyRecord = (row: SqlRow): void => {
    const id = rowKey("state_records", row, "key");
    let allocatorRefused = false;
    inspect("state_records", id, () => {
      const record = parseRestoreJson(String(row.body)) as StateRecord;
      if (
        !validateStateRecord(record).ok ||
        !records.has(id) ||
        record.namespace !== row.namespace ||
        record.key !== row.key ||
        digest(record) !== records.get(id)?.digest ||
        record.revision !== records.get(id)?.revision ||
        record.revision !== Number(row.revision)
      )
        reject("state_records", id);
      if (checkpoint && record.key.startsWith("allocation:")) {
        const prefix = record.key.slice("allocation:".length);
        const number = allocationFloorNumber(record.value, prefix);
        if (
          number !== undefined &&
          number < (allocator.get(key(record.namespace, prefix)) ?? 0)
        )
          allocatorRefused = true;
      }
      records.delete(id);
      number(row.namespace as string, row.key as string);
    });
    if (allocatorRefused)
      invalid("Checkpoint allocator authority requires repair");
  };
  verifyRows(
    "state_records",
    "namespace,key,revision,body",
    ["namespace", "key"],
    verifyRecord,
  );
  if (records.size) reject("state_records", records.keys().next().value!);
  const verifyLease = (row: SqlRow): void => {
    const id = rowKey("state_leases", row, "subject");
    inspect("state_leases", id, () => {
      const lease = parseRestoreJson(String(row.body)) as LeaseRecord;
      if (
        !leases.has(id) ||
        json(lease) !== json(leases.get(id)) ||
        lease.generation !== Number(row.generation)
      )
        reject("state_leases", id);
      leases.delete(id);
    });
  };
  verifyRows(
    "state_leases",
    "namespace,subject,generation,body",
    ["namespace", "subject"],
    verifyLease,
  );
  if (leases.size) reject("state_leases", leases.keys().next().value!);
  const verifyRequest = (row: SqlRow): void => {
    const id = rowKey("state_requests", row, "request_id");
    inspect("state_requests", id, () => {
      namespaceValid(row.namespace as string);
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(row.request_id as string))
        reject("state_requests", id);
      if (plans.get(id) !== true) reject("state_requests", id);
      requests.delete(id);
    });
  };
  verifyRows(
    "state_requests",
    "namespace,request_id,fingerprint,result",
    ["namespace", "request_id"],
    verifyRequest,
  );
  if (requests.size) reject("state_requests", requests.keys().next().value!);
  if (numbered === undefined) return undefined;
  const summary = (prefix: string): NumberedSummary => ({
    ...tally.get(prefix)!,
    floorRevision:
      recordRevisions.get(key(numbered.namespace, `allocation:${prefix}`)) ?? 0,
  });
  const others = [...tally.keys()].filter(
    (prefix) => prefix !== numbered.prefix,
  );
  return {
    ...summary(numbered.prefix),
    ...(numbered.family === undefined
      ? {}
      : {
          groups: new Map(
            others.sort().map((prefix) => [prefix, summary(prefix)] as const),
          ),
        }),
  };
}

// Only these ledgers contain setup metadata that restore may replace in a nonempty store.
const metadataTables = new Set([
  "state_migrations",
  "state_domains",
  STORE_GENERATION_TABLE,
  ...retentionTables,
]);
const stateDataTables = new Set([
  ...Object.keys(checkpointTables),
  "state_private",
  "state_records",
  "state_events",
  "state_leases",
  "state_requests",
  "state_retired",
]);
function dataTables(db: SqlDatabase): readonly string[] {
  return db
    .all("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
    .map((row) => String(row.name))
    .filter(
      (name) =>
        !name.toLowerCase().startsWith("sqlite_") && !metadataTables.has(name),
    );
}
function assertRegistered(db: SqlDatabase): void {
  const registered = new Set(
    db.all("SELECT table_name FROM state_domains").map((row) => row.table_name),
  );
  for (const table of dataTables(db))
    if (!stateDataTables.has(table) && !registered.has(table))
      throw new ForgeFailure(
        {
          code: "INPUT_INVALID",
          message: `Unregistered user table: ${table}`,
          retry: "never",
        },
        "store.unregistered_table",
      );
}

export const WATERMARK_INDEX_PROBE =
  "SELECT name FROM sqlite_master WHERE type='index' AND name='state_events_by_namespace' AND tbl_name='state_events'";
export const LEGACY_NAMESPACE_WATERMARK =
  "SELECT coalesce(MAX(sequence),0) AS revision FROM state_events WHERE namespace=?";
export const NAMESPACE_WATERMARK =
  "SELECT sequence AS revision FROM state_namespace_watermarks WHERE namespace=?";
const RETENTION_PROBE =
  "SELECT name FROM sqlite_master WHERE type='table' AND name='state_retention'";
function highWater(db: SqlDatabase): number {
  return Number(
    db.get(
      db.get(RETENTION_PROBE)
        ? "SELECT sequence FROM state_retention WHERE id=1"
        : "SELECT COALESCE(MAX(sequence),0) AS sequence FROM state_events",
    )?.sequence,
  );
}
const INDEXED_WATERMARK =
  "SELECT sequence AS revision FROM state_events INDEXED BY state_events_by_namespace WHERE namespace=? ORDER BY sequence DESC LIMIT 1";
export const WATERMARK_READ_SQL: readonly string[] = [
  RETENTION_PROBE,
  INDEXED_WATERMARK,
  WATERMARK_INDEX_PROBE,
  LEGACY_NAMESPACE_WATERMARK,
  NAMESPACE_WATERMARK,
];

const RETIREMENT_SCHEMA = stateMigrations.find(
  (migration) => migration.id === RETIRED_NAMESPACE_MIGRATION_ID,
)!.statements;

const NAMESPACE_RETIREMENT_SQL = `SELECT
  EXISTS(SELECT 1 FROM state_migrations WHERE id=?)
    AND EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='state_retired' AND sql=?)
    AND EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='state_retired_namespace' AND sql=?) AS supported,
  watermark.sequence AS watermark,
  retention.sequence AS high,
  ledger.namespace IS NOT NULL AS has_ledger,
  ledger.through_sequence,
  ledger.at,
  (SELECT sequence FROM state_events INDEXED BY state_events_by_namespace
    WHERE namespace=target.namespace ORDER BY sequence DESC LIMIT 1) AS latest_event,
  EXISTS(SELECT 1 FROM state_records WHERE namespace=target.namespace) AS has_live_records,
  EXISTS(SELECT 1 FROM state_leases WHERE namespace=target.namespace
    UNION ALL SELECT 1 FROM state_requests WHERE namespace=target.namespace
    UNION ALL SELECT 1 FROM state_checkpoint_leases WHERE namespace=target.namespace
    UNION ALL SELECT 1 FROM state_checkpoint_receipts WHERE namespace=target.namespace
    UNION ALL SELECT 1 FROM state_checkpoint_denied WHERE namespace=target.namespace) AS has_leases_or_receipts,
  EXISTS(SELECT 1 FROM state_allocation_keys WHERE namespace=target.namespace
    UNION ALL SELECT 1 FROM state_checkpoint_live WHERE namespace=target.namespace
    UNION ALL SELECT 1 FROM state_checkpoint_deleted WHERE namespace=target.namespace
    UNION ALL SELECT 1 FROM state_checkpoint_reservations WHERE namespace=target.namespace
    UNION ALL SELECT 1 FROM state_checkpoint_floors WHERE namespace=target.namespace) AS has_record_history,
  CASE WHEN checkpoint.format_version=2 THEN checkpoint.archive_through END AS archive_through,
  CASE WHEN checkpoint.archive_through>=watermark.sequence THEN EXISTS(
    SELECT 1 FROM state_checkpoint_deleted
      WHERE namespace=target.namespace AND sequence=watermark.sequence
    UNION ALL SELECT 1 FROM state_checkpoint_live
      WHERE namespace=target.namespace AND sequence=watermark.sequence AND ledger.namespace IS NULL
    UNION ALL SELECT 1 FROM state_checkpoint_leases
      WHERE namespace=target.namespace AND sequence=watermark.sequence AND ledger.namespace IS NULL
  ) ELSE 0 END AS has_checkpoint_boundary,
  CASE WHEN ledger.namespace IS NOT NULL THEN EXISTS(
    SELECT 1 FROM state_checkpoint_live AS checkpoint_record
    WHERE namespace=target.namespace AND (
      checkpoint.id IS NULL OR checkpoint.format_version<>2 OR
      checkpoint.covered_sequence>=watermark.sequence OR checkpoint_record.sequence>=watermark.sequence OR
      ${CHECKPOINT_TOMBSTONE_MISMATCH}
    )
  ) ELSE 0 END AS has_checkpoint_conflict,
  CASE WHEN ledger.namespace IS NOT NULL THEN EXISTS(
    SELECT 1 FROM state_events AS retired_event INDEXED BY state_events_by_namespace
    WHERE retired_event.namespace=target.namespace AND ${RETIRED_EVENT_MISMATCH}
  ) ELSE 0 END AS has_event_conflict
FROM (SELECT ? AS namespace) AS target
LEFT JOIN state_namespace_watermarks AS watermark ON watermark.namespace=target.namespace
LEFT JOIN state_retired AS ledger ON ledger.namespace=target.namespace
LEFT JOIN state_retention AS retention ON retention.id=1
LEFT JOIN state_checkpoint_header AS checkpoint ON checkpoint.id=1`;

function retirementSequence(value: SqlValue | undefined): number | undefined {
  if (typeof value !== "number" && typeof value !== "bigint") return undefined;
  const sequence = Number(value);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : undefined;
}

function busyRetirementError(error: unknown): boolean {
  if (error instanceof ForgeFailure)
    return (
      error.error.code === "UNAVAILABLE" &&
      error.error.retry === "safe" &&
      /Another Forge process is.*try again/u.test(error.error.message)
    );
  if (typeof error !== "object" || error === null) return false;
  const shaped = error as {
    code?: unknown;
    errcode?: unknown;
    errno?: unknown;
    message?: unknown;
  };
  return (
    shaped.code === "SQLITE_BUSY" ||
    shaped.errcode === 5 ||
    shaped.errno === 5 ||
    (typeof shaped.message === "string" &&
      /database is locked|database table is locked|SQLITE_BUSY/iu.test(
        shaped.message,
      ))
  );
}

export type NamespaceRetirement =
  | { status: "absent" }
  | { status: "live"; watermark: number }
  | {
      status: "retired";
      watermark: number;
      throughSequence: number;
      at: string;
    }
  | {
      status: "invalid";
      watermark?: number;
      throughSequence?: number;
      at?: string;
    };

export class StateOwner {
  readonly #db: SqlDatabase;
  readonly #clock: ClockPort;
  readonly #families: RecordFamilyRegistry;
  #knownMigrations = new Set(stateMigrations.map((migration) => migration.id));
  #domains: readonly ReviewedDomain[] = [];
  #checkpointReady = false;
  #mutation: { changed: boolean } | undefined;
  constructor(
    db: SqlDatabase,
    clock: ClockPort,
    families: NamespaceFamilyPolicies | RecordFamilyRegistry = [],
  ) {
    this.#db = db;
    this.#clock = clock;
    this.#families =
      families instanceof RecordFamilyRegistry
        ? families
        : new RecordFamilyRegistry(families);
  }

  captureMutation<T>(mutate: () => T): { value: T; changed: boolean } {
    const previous = this.#mutation;
    const frame = { changed: false };
    this.#mutation = frame;
    try {
      const value = mutate();
      if (
        value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        "then" in value &&
        typeof value.then === "function"
      ) {
        if (value instanceof Promise) {
          void value.catch(() => undefined);
        }
        invalid("Mutation capture requires a synchronous result");
      }
      return { value, changed: frame.changed };
    } finally {
      this.#mutation = previous;
    }
  }

  #transaction<T>(work: () => T): T {
    const capture = this.#mutation;
    if (!capture) return this.#db.transaction(work);
    const pending = { changed: false };
    this.#mutation = pending;
    try {
      const value = this.#db.transaction(work);
      capture.changed ||= pending.changed;
      return value;
    } finally {
      this.#mutation = capture;
    }
  }

  withoutBusyWait<T>(body: () => T): T {
    if (!this.#db.withoutBusyWait)
      throw new Error("Non-waiting state access unavailable");
    return this.#db.withoutBusyWait(body);
  }

  get supportsSnapshots(): boolean {
    return this.#db.readSnapshot !== undefined;
  }

  readSnapshot<T>(read: () => T): StoreSnapshotRead<T> {
    if (!this.#db.readSnapshot)
      throw new Error("Consistent store snapshot reads are unavailable");
    return this.#db.readSnapshot(read);
  }

  /** Explicit write setup; stagedRestore is only for unpublished restore pages. */
  initialize(
    domains: readonly ReviewedDomain[] = [],
    stagedRestore = false,
    existingOnly = false,
    beforeUpgrade?: (upgrade: StoreUpgrade) => void,
  ): void {
    for (const domain of domains) {
      namespaceValid(domain.namespace);
      if (
        !domain.namespace.startsWith("forge/") ||
        !/^sha256:[0-9a-f]{64}$/.test(domain.reviewedDigest)
      )
        invalid("Domain tables require a reviewed first-party registration");
    }
    migrate(
      this.#db,
      [...stateMigrations, ...domains.flatMap((domain) => domain.migrations)],
      () => {
        const generationTable = !!this.#db.get(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
          [STORE_GENERATION_TABLE],
        );
        const generationMigration = !!this.#db.get(
          "SELECT 1 FROM state_migrations WHERE id=?",
          [STORE_GENERATION_MIGRATION_ID],
        );
        if (generationTable !== generationMigration)
          invalid("Store generation metadata requires repair");
        if (generationTable) readStoreGeneration(this.#db);
        registerTables(
          this.#db,
          domains.flatMap((domain) =>
            domain.tables.map((table) => ({
              namespace: domain.namespace,
              reviewedDigest: domain.reviewedDigest,
              table,
            })),
          ),
        );
        assertRegistered(this.#db);
        assertRetention(
          this.#db,
          Object.fromEntries([
            ...Object.entries(stateColumns),
            ...domains.flatMap((domain) => Object.entries(domain.usage ?? {})),
          ]),
          stagedRestore,
        );
        if (
          !stagedRestore &&
          this.#db.get(
            "SELECT 1 WHERE " +
              Object.keys(checkpointTables)
                .map((table) => `EXISTS(SELECT 1 FROM ${table})`)
                .join(" OR "),
          )
        )
          verifyEventDerivedState(
            this.#db,
            Number(
              this.#db.get("SELECT sequence FROM state_retention WHERE id=1")
                ?.sequence,
            ),
          );
      },
      existingOnly,
      beforeUpgrade,
    );
    this.#knownMigrations = new Set([
      ...stateMigrations.map((migration) => migration.id),
      ...domains.flatMap((domain) =>
        domain.migrations.map((migration) => migration.id),
      ),
    ]);
    this.#domains = domains;
    this.#checkpointReady = true;
  }

  checkpoint(batch = 256, through?: number): number {
    this.#transaction(() => {
      assertRetentionAuthority(this.#db);
      verifyEventDerivedState(
        this.#db,
        Number(
          this.#db.get("SELECT sequence FROM state_retention WHERE id=1")
            ?.sequence,
        ),
      );
    });
    return writeRecordCheckpoint(this.#db, batch, through);
  }

  compact(batch = 256, keepRows = 4096, keepBytes = 4194304): number {
    if (
      ![batch, keepRows, keepBytes].every(Number.isSafeInteger) ||
      batch < 1 ||
      batch > 256 ||
      keepRows < 0 ||
      keepRows > 8192 ||
      keepBytes < 0 ||
      keepBytes > 8388608
    )
      invalid("Invalid compaction budget");
    keepRows = Math.min(keepRows, 8191);
    keepBytes = Math.min(keepBytes, 8388608 - EVENT_RESERVE_BYTES);
    const usage = this.#db.get(
      "SELECT rows,bytes FROM state_usage WHERE table_name='state_events'",
    );
    if (Number(usage?.rows) <= keepRows && Number(usage?.bytes) <= keepBytes)
      return 0;
    const eligible = Number(
      this.#db.get(
        "SELECT COALESCE(MAX(sequence),0) AS n FROM (SELECT sequence,ROW_NUMBER() OVER (ORDER BY sequence DESC) AS n,SUM(LENGTH(CAST(sequence AS BLOB))+LENGTH(CAST(namespace AS BLOB))+LENGTH(CAST(key AS BLOB))+LENGTH(CAST(body AS BLOB))) OVER (ORDER BY sequence DESC) AS bytes FROM state_events) WHERE n>? OR bytes>?",
        [keepRows, keepBytes],
      )?.n,
    );
    if (!eligible) return 0;
    const through = Math.max(
      Number(
        this.#db.get(
          "SELECT covered_sequence FROM state_checkpoint_header WHERE id=1",
        )?.covered_sequence ?? 0,
      ),
      Number(
        this.#db.get(
          "SELECT MAX(sequence) AS n FROM (SELECT sequence FROM state_events WHERE sequence<=? ORDER BY sequence LIMIT ?)",
          [eligible, batch],
        )?.n,
      ),
    );
    this.checkpoint(batch, through);
    return this.#transaction(() => {
      verifyEventDerivedState(
        this.#db,
        Number(
          this.#db.get("SELECT sequence FROM state_retention WHERE id=1")
            ?.sequence,
        ),
      );
      this.#db.run(
        "UPDATE state_checkpoint_header SET archive_through=MAX(archive_through,?) WHERE id=1",
        [Math.min(through, eligible)],
      );
      this.#db.run(
        "UPDATE state_checkpoint_header SET commitment=? WHERE id=1",
        [checkpointCommitment(this.#db, batch)],
      );
      return this.#db.run(
        "DELETE FROM state_events WHERE sequence IN (SELECT sequence FROM state_events WHERE sequence<=? ORDER BY sequence LIMIT ?)",
        [Math.min(through, eligible), batch],
      ).changes;
    });
  }

  client(
    namespace: string,
    actor: Actor,
  ): DeletableStateClient & RemovingBatch {
    namespaceValid(namespace);
    if (!validateActor(actor).ok) invalid("Invalid actor");
    const boundActor = Object.freeze(JSON.parse(json(actor)) as Actor);
    return Object.freeze({
      get: (key: string) => this.get(namespace, key),
      put: (key: string, value: unknown, options: PutOptions) =>
        this.put(namespace, key, value, { ...boundActor }, options),
      delete: (key: string, options: DeleteOptions) =>
        this.delete(namespace, key, { ...boundActor }, options),
      putMany: (entries: readonly BatchEntry[], options?: BatchOptions) =>
        this.putMany(
          namespace,
          entries,
          { ...boundActor },
          {
            ...(options?.readSet === undefined
              ? {}
              : { readSet: options.readSet }),
          },
        ),
      putManyRemoving: (
        entries: readonly BatchEntry[],
        removals: NonNullable<BatchWriteOptions["removals"]>,
        options?: BatchOptions,
      ) =>
        this.putMany(
          namespace,
          entries,
          { ...boundActor },
          {
            removals,
            ...(options?.readSet === undefined
              ? {}
              : { readSet: options.readSet }),
          },
        ),
      list: (prefix?: string) => this.list(namespace, prefix),
      count: (prefix: string) => this.count(namespace, prefix),
      maxNumber: (prefix: string) => this.maxNumber(namespace, prefix),
      listRange: (options: RangeOptions) => this.listRange(namespace, options),
      history: (options: HistoryOptions) => this.history(namespace, options),
      events: (key?: string) => this.events(namespace, key),
    });
  }

  /** Event pruning must preserve this monotonic watermark before it can remove events. */
  namespaceRevision(namespace: string): number {
    namespaceValid(namespace);
    const revision = Number(
      this.#db.get(
        this.#db.get(RETENTION_PROBE)
          ? NAMESPACE_WATERMARK
          : this.#db.get(WATERMARK_INDEX_PROBE)
            ? INDEXED_WATERMARK
            : LEGACY_NAMESPACE_WATERMARK,
        [namespace],
      )?.revision ?? 0,
    );
    if (!Number.isSafeInteger(revision) || revision < 0)
      invalid("Invalid namespace revision");
    return revision;
  }

  namespaceRetirement(namespace: string): NamespaceRetirement {
    namespaceValid(namespace);
    let row: SqlRow | undefined;
    try {
      row = this.#db.get(NAMESPACE_RETIREMENT_SQL, [
        RETIRED_NAMESPACE_MIGRATION_ID,
        ...RETIREMENT_SCHEMA,
        json(retirementTombstone),
        namespace,
      ]);
    } catch (error) {
      if (busyRetirementError(error)) throw error;
      return { status: "invalid" };
    }
    if (!row?.supported) return { status: "invalid" };

    const watermark = retirementSequence(row.watermark);
    const throughSequence = retirementSequence(row.through_sequence);
    const time = typeof row.at === "string" ? Date.parse(row.at) : NaN;
    const at =
      Number.isFinite(time) && new Date(time).toISOString() === row.at
        ? row.at
        : undefined;
    const invalidStatus: NamespaceRetirement = {
      status: "invalid",
      ...(watermark === undefined ? {} : { watermark }),
      ...(throughSequence === undefined ? {} : { throughSequence }),
      ...(at === undefined ? {} : { at }),
    };

    const high = retirementSequence(row.high);
    if (high === undefined) return invalidStatus;
    if (row.watermark === null)
      return row.has_ledger ||
        row.latest_event !== null ||
        row.has_live_records ||
        row.has_leases_or_receipts ||
        row.has_record_history
        ? invalidStatus
        : { status: "absent" };
    if (watermark === undefined || watermark === 0 || watermark > high)
      return invalidStatus;

    const journaled = row.latest_event !== null;
    const archiveThrough = retirementSequence(row.archive_through);
    if (
      journaled
        ? retirementSequence(row.latest_event) !== watermark
        : archiveThrough === undefined ||
          archiveThrough < watermark ||
          archiveThrough > high ||
          !row.has_checkpoint_boundary
    )
      return invalidStatus;

    if (!row.has_ledger) return { status: "live", watermark };
    if (
      throughSequence !== watermark ||
      at === undefined ||
      row.has_live_records ||
      row.has_leases_or_receipts ||
      row.has_checkpoint_conflict ||
      row.has_event_conflict
    )
      return invalidStatus;
    return { status: "retired", watermark, throughSequence, at };
  }

  get(namespace: string, key: string): StateRecord | undefined {
    namespaceValid(namespace);
    keyValid(key);
    return body<StateRecord>(
      this.#db.get(
        "SELECT body FROM state_records WHERE namespace=? AND key=?",
        [namespace, key],
      ),
    );
  }
  getPrivate(
    namespace: string,
    key: string,
  ): { epoch: number; value: unknown } | undefined {
    this.#assertPrivateKey(namespace, key);
    if (
      !this.#db.get("SELECT 1 FROM state_migrations WHERE id=?", [
        PRIVATE_SLOT_MIGRATION_ID,
      ])
    )
      return undefined;
    const row = this.#db.get(
      "SELECT epoch,body FROM state_private WHERE namespace=? AND key=?",
      [namespace, key],
    );
    return row && { epoch: Number(row.epoch), value: body<unknown>(row) };
  }

  #assertPrivateKey(namespace: string, key: string): void {
    namespaceValid(namespace);
    keyValid(key);
    wellFormedText(key, "Private slot key");
    this.#families.assertKey(namespace, key);
  }

  getBounded(
    ...keys: [string, string, number][]
  ): (StateRecord | null | undefined)[] {
    return this.#db
      .all(
        `SELECT r.namespace, r.key, r.revision,
        CASE WHEN length(CAST(r.body AS BLOB)) <= json_extract(w.value, '$[2]') THEN r.body END AS body
        FROM json_each(?) w LEFT JOIN state_records r
        ON r.namespace=json_extract(w.value, '$[0]') AND r.key=json_extract(w.value, '$[1]')
        ORDER BY w.key`,
        [JSON.stringify(keys)],
      )
      .map((row) => {
        if (row.revision === null) return undefined;
        try {
          const saved = body<StateRecord>(row);
          if (
            saved &&
            saved.namespace === row.namespace &&
            saved.key === row.key &&
            saved.revision === Number(row.revision)
          )
            return saved;
        } catch {
          return null;
        }
        return null;
      });
  }
  list(namespace: string, prefix = ""): readonly StateRecord[] {
    namespaceValid(namespace);
    wellFormedText(prefix, "List prefix");
    const upper = upperBound(prefix);
    return this.#db
      .all(
        `SELECT body FROM state_records WHERE namespace=? AND key>=?${upper === undefined ? "" : " AND key<?"} ORDER BY key`,
        upper === undefined ? [namespace, prefix] : [namespace, prefix, upper],
      )
      .map((row) => body<StateRecord>(row)!)
      .filter((record) => record.key.startsWith(prefix));
  }
  #partitionPrefixes(
    prefixes: readonly string[],
    label: string,
  ): { bounded: [string, string][]; unbounded: string[] } {
    const bounded: [string, string][] = [];
    const unbounded: string[] = [];
    for (const prefix of new Set(prefixes)) {
      wellFormedText(prefix, label);
      const upper = upperBound(prefix);
      if (upper === undefined) unbounded.push(prefix);
      else bounded.push([prefix, upper]);
    }
    return { bounded, unbounded };
  }
  listPrefixes(
    namespace: string,
    prefixes: readonly string[],
  ): ReadonlyMap<string, readonly StateRecord[]> {
    namespaceValid(namespace);
    const { bounded, unbounded } = this.#partitionPrefixes(
      prefixes,
      "List prefix",
    );
    const grouped = new Map<string, StateRecord[]>();
    for (const prefix of unbounded) {
      const rows = [...this.list(namespace, prefix)];
      if (rows.length) grouped.set(prefix, rows);
    }
    for (let from = 0; from < bounded.length; from += READ_SET_BATCH) {
      const batch = bounded.slice(from, from + READ_SET_BATCH);
      for (const row of this.#db.all(
        "SELECT json_extract(w.value,'$[0]') AS prefix, r.body AS body FROM json_each(?) w CROSS JOIN state_records r ON r.namespace=? AND r.key>=json_extract(w.value,'$[0]') AND r.key<json_extract(w.value,'$[1]')",
        [JSON.stringify(batch), namespace],
      )) {
        const prefix = String(row.prefix);
        const record = body<StateRecord>(row);
        if (record === undefined || !record.key.startsWith(prefix)) continue;
        const bucket = grouped.get(prefix);
        if (bucket === undefined) grouped.set(prefix, [record]);
        else bucket.push(record);
      }
    }
    return grouped;
  }
  latestNumbered(
    namespace: string,
    prefixes: readonly string[],
  ): ReadonlyMap<string, StateRecord> {
    namespaceValid(namespace);
    const { bounded, unbounded } = this.#partitionPrefixes(
      prefixes,
      "Aggregate prefix",
    );
    const found = new Map<string, StateRecord>();
    for (const prefix of unbounded) {
      const max = this.maxNumber(namespace, prefix);
      const record =
        max > 0 ? this.get(namespace, `${prefix}${max}`) : undefined;
      if (record !== undefined) found.set(prefix, record);
    }
    const suffix = "substr(r.key,length(json_extract(w.value,'$[0]'))+1)";
    for (let from = 0; from < bounded.length; from += READ_SET_BATCH) {
      const batch = bounded.slice(from, from + READ_SET_BATCH);
      for (const row of this.#db.all(
        `SELECT json_extract(w.value,'$[0]') AS prefix,(SELECT r.body FROM state_records r WHERE r.namespace=? AND r.key>=json_extract(w.value,'$[0]') AND r.key<json_extract(w.value,'$[1]') AND ${suffix} GLOB '[0-9]*' AND ${suffix} NOT GLOB '*[^0-9]*' AND (${suffix}='0' OR ${suffix} NOT GLOB '0*') ORDER BY length(r.key) DESC, r.key DESC LIMIT 1) AS body FROM json_each(?) w`,
        [namespace, JSON.stringify(batch)],
      )) {
        if (row.body === null || row.body === undefined) continue;
        const prefix = String(row.prefix);
        const record = body<StateRecord>(row);
        if (record !== undefined && record.key.startsWith(prefix))
          found.set(prefix, record);
      }
    }
    return found;
  }
  latestHistory(
    namespace: string,
    keys: readonly string[],
  ): ReadonlyMap<string, StateEvent> {
    namespaceValid(namespace);
    this.#historyAvailable(namespace);
    const unique = [...new Set(keys)];
    for (const key of unique) keyValid(key);
    const found = new Map<string, StateEvent>();
    for (let from = 0; from < unique.length; from += READ_SET_BATCH) {
      const batch = unique.slice(from, from + READ_SET_BATCH);
      for (const row of this.#db.all(
        "SELECT w.value AS key,(SELECT e.body FROM state_events e WHERE e.namespace=? AND e.key=w.value ORDER BY e.sequence DESC LIMIT 1) AS body FROM json_each(?) w",
        [namespace, JSON.stringify(batch)],
      )) {
        if (row.body === null || row.body === undefined) continue;
        const event = body<StateEvent>(row);
        if (event !== undefined) found.set(String(row.key), event);
      }
    }
    return found;
  }
  count(namespace: string, prefix: string, maxKeys?: number): number {
    return this.#aggregate(namespace, prefix, "COUNT(*)", maxKeys);
  }
  maxNumber(namespace: string, prefix: string, maxKeys?: number): number {
    return this.#aggregate(
      namespace,
      prefix,
      "MAX(CASE WHEN key GLOB '*[0-9]' THEN CAST(substr(key, length(rtrim(key, '0123456789')) + 1) AS INTEGER) END)",
      maxKeys,
    );
  }
  #aggregate(
    namespace: string,
    prefix: string,
    expression: string,
    maxKeys?: number,
  ): number {
    namespaceValid(namespace);
    wellFormedText(prefix, "Aggregate prefix");
    const upper = upperBound(prefix);
    if (
      maxKeys !== undefined &&
      (!Number.isSafeInteger(maxKeys) ||
        maxKeys < 1 ||
        maxKeys >= Number.MAX_SAFE_INTEGER)
    )
      invalid("Aggregate budget must be a positive safe integer");
    const source = `FROM state_records WHERE namespace=? AND key>=?${upper === undefined ? "" : " AND key<?"}`;
    const params: SqlValue[] =
      upper === undefined ? [namespace, prefix] : [namespace, prefix, upper];
    if (maxKeys !== undefined) params.push(maxKeys + 1);
    const row = this.#db.get(
      maxKeys === undefined
        ? `SELECT ${expression} AS total ${source}`
        : `SELECT ${expression} AS total, COUNT(*) AS examined FROM (SELECT key ${source} LIMIT ?)`,
      params,
    );
    if (maxKeys !== undefined && Number(row?.examined ?? 0) > maxKeys)
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message: `State aggregate exceeds the ${maxKeys} key budget; narrow the prefix`,
        retry: "never",
      });
    return Number(row?.total ?? 0);
  }
  /** One bounded page of records from a key range, in key order or reverse. */
  listRange(namespace: string, options: RangeOptions): readonly StateRecord[] {
    namespaceValid(namespace);
    if (
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 1000
    )
      invalid("Range limit must be an integer from 1 to 1000");
    const bounds: string[] = [];
    const params: string[] = [namespace];
    if (options.from !== undefined) {
      bounds.push("AND key>=?");
      params.push(options.from);
    }
    if (options.to !== undefined) {
      bounds.push("AND key<?");
      params.push(options.to);
    }
    return this.#db
      .all(
        `SELECT body FROM state_records WHERE namespace=? ${bounds.join(" ")} ORDER BY key ${options.descending === true ? "DESC" : "ASC"} LIMIT ${options.limit}`,
        params,
      )
      .map((row) => body<StateRecord>(row)!);
  }
  /** One bounded page of a key's events, newest first; the (namespace, key, sequence) index serves it. */
  history(namespace: string, options: HistoryOptions): readonly StateEvent[] {
    namespaceValid(namespace);
    this.#historyAvailable(namespace);
    keyValid(options.key);
    if (
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 1000 ||
      (options.before !== undefined && !Number.isSafeInteger(options.before))
    )
      invalid("History limit must be an integer from 1 to 1000");
    return this.#db
      .all(
        `SELECT body FROM state_events WHERE namespace=? AND key=?${options.before === undefined ? "" : " AND json_extract(body,'$.revision')<?"} ORDER BY sequence DESC LIMIT ${options.limit}`,
        options.before === undefined
          ? [namespace, options.key]
          : [namespace, options.key, options.before],
      )
      .map((row) => body<StateEvent>(row)!);
  }
  events(namespace: string, key?: string): readonly StateEvent[] {
    namespaceValid(namespace);
    this.#historyAvailable(namespace);
    return this.#db
      .all(
        `SELECT body FROM state_events WHERE namespace=?${key === undefined ? "" : " AND key=?"} ORDER BY sequence`,
        key === undefined ? [namespace] : [namespace, key],
      )
      .map((row) => body<StateEvent>(row)!);
  }
  #historyAvailable(namespace: string): void {
    if (!this.#checkpointReady)
      this.#checkpointReady = !!this.#db.get(
        "SELECT 1 FROM sqlite_master WHERE name='state_checkpoint_header'",
      );
    if (
      this.#checkpointReady &&
      this.#db.get(
        "SELECT 1 FROM state_checkpoint_header WHERE archive_through>0",
      ) &&
      this.#db.get(
        "SELECT 1 FROM (SELECT namespace FROM state_checkpoint_live UNION ALL SELECT namespace FROM state_checkpoint_deleted UNION ALL SELECT namespace FROM state_checkpoint_leases) WHERE namespace=? LIMIT 1",
        [namespace],
      )
    )
      invalid(
        "CHECKPOINT_REQUIRED: load the checkpoint before requesting retired history",
      );
  }
  lease(namespace: string, subject: string): LeaseRecord | undefined {
    namespaceValid(namespace);
    keyValid(subject);
    return body<LeaseRecord>(
      this.#db.get(
        "SELECT body FROM state_leases WHERE namespace=? AND subject=?",
        [namespace, subject],
      ),
    );
  }
  leases(namespace: string, prefix = ""): readonly LeaseRecord[] {
    namespaceValid(namespace);
    wellFormedText(prefix, "Lease prefix");
    const upper = upperBound(prefix);
    const rows: LeaseRecord[] = [];
    for (const row of this.#db.all(
      `SELECT subject,body FROM state_leases WHERE namespace=? AND subject>=?${upper === undefined ? "" : " AND subject<?"} ORDER BY subject`,
      upper === undefined ? [namespace, prefix] : [namespace, prefix, upper],
    )) {
      if (typeof row.subject !== "string")
        invalid("Stored lease subject mismatch");
      if (!row.subject.startsWith(prefix)) continue;
      const lease = body<LeaseRecord>(row);
      if (lease === undefined || lease.subject !== row.subject)
        invalid("Stored lease subject mismatch");
      rows.push(lease);
    }
    return rows;
  }
  #now(): number {
    const now = this.#clock.now();
    if (!Number.isFinite(now)) invalid("Invalid owner clock");
    return now;
  }
  #event(event: StateEvent): void {
    if (!validateStateEvent(event).ok) invalid("Invalid state event");
    const text = json(event);
    const fixed =
      Buffer.byteLength(text) +
      Buffer.byteLength(event.namespace) +
      Buffer.byteLength(event.key);
    try {
      const written = this.#db.run(
        "INSERT INTO state_events(namespace,key,body,sequence) SELECT ?,?,?,sequence+1 FROM state_retention WHERE id=1 AND sequence>=0 AND sequence<9007199254740991 AND LENGTH(CAST(sequence+1 AS BLOB))+?<=?",
        [event.namespace, event.key, text, fixed, EVENT_RESERVE_BYTES],
      );
      if (written.changes !== 1)
        invalid(
          this.#db.get(
            "SELECT 1 AS n FROM state_retention WHERE id=1 AND sequence>=0 AND sequence<9007199254740991",
          )
            ? "State event exceeds the compaction reserve"
            : "State retention sequence requires repair",
        );
      if (this.#mutation) this.#mutation.changed = true;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("CHECKPOINT_MAINTENANCE_REQUIRED")
      )
        throw new ForgeFailure({
          code: "UNAVAILABLE",
          message: "CHECKPOINT_MAINTENANCE_REQUIRED",
          retry: "safe",
        });
      throw error;
    }
  }
  #held(namespace: string, fence: Fence, now: number): LeaseRecord {
    const current = this.lease(namespace, fence.subject);
    checkLeaseSubject(fence.subject, "held", current);
    const decision = decideLease(current, {
      mode: "held",
      subject: fence.subject,
      holder: fence.holder,
      generation: fence.generation,
      nowMs: now,
    });
    if (!decision.ok) throw new ForgeFailure(decision.error);
    return current!;
  }
  #prior(
    namespace: string,
    requestId: string,
    fingerprint: string,
    replayMs: number,
    now: number,
  ): { readonly result: unknown } | undefined {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId))
      invalid("Invalid request ID");
    const prior = this.#db.get(
      "SELECT fingerprint,result,created_at FROM state_requests WHERE namespace=? AND request_id=?",
      [namespace, requestId],
    );
    if (!prior) return undefined;
    if (now - Number(prior.created_at) >= replayMs)
      throw new ForgeFailure({
        code: "INPUT_CONFLICT",
        message: REPLAY_ENDED_MESSAGE,
        retry: "never",
      });
    if (prior.fingerprint !== fingerprint)
      throw new ForgeFailure({
        code: "INPUT_CONFLICT",
        message: RECEIPT_CONFLICT_MESSAGE,
        retry: "reconcile_first",
      });
    return { result: JSON.parse(String(prior.result)) as unknown };
  }
  priorNumbered(
    namespace: string,
    prefix: string,
    actor: Actor,
    request: RetryRequest,
  ): StateRecord | undefined {
    namespaceValid(namespace);
    return this.#prior(
      namespace,
      request.id,
      json(batchInput(prefix, actor, request.input)),
      REPLAY_WINDOW_MS,
      this.#now(),
    )?.result as StateRecord | undefined;
  }
  #request<T>(
    namespace: string,
    requestId: string | undefined,
    input: unknown,
    work: (now: number) => T,
    replayMs = Infinity,
  ): T {
    const fingerprint = json(input);
    const now = this.#now();
    if (requestId === undefined) return work(now);
    const prior = this.#prior(namespace, requestId, fingerprint, replayMs, now);
    if (prior) return prior.result as T;
    const result = work(now);
    this.#remember(namespace, requestId, fingerprint, result, now);
    return result;
  }
  #remember(
    namespace: string,
    requestId: string,
    fingerprint: string,
    result: unknown,
    now: number,
  ): void {
    this.#db.run(
      "INSERT INTO state_requests(namespace,request_id,fingerprint,result,created_at) VALUES (?,?,?,?,?)",
      [namespace, requestId, fingerprint, json(result), now],
    );
  }

  put(
    namespace: string,
    key: string,
    value: unknown,
    actor: Actor,
    options: WriteOptions,
  ): StateRecord {
    namespaceValid(namespace);
    keyValid(key);
    this.#families.assertKey(namespace, key);
    wellFormedText(key, "Key");
    if (
      !validateActor(actor).ok ||
      !Number.isSafeInteger(options.expectRevision) ||
      options.expectRevision < 0
    )
      invalid("Invalid actor or expected revision");
    const readSet = copyReadSet(options.readSet) ?? [];
    const stored = JSON.parse(json(value)) as unknown;
    this.#families.assertValue(namespace, key, stored);
    return this.#transaction(() => {
      const now = this.#now();
      if (options.fence) this.#held(namespace, options.fence, now);
      return this.#request(
        namespace,
        options.requestId,
        {
          kind: "put",
          key,
          value: stored,
          actor,
          revision: options.expectRevision,
          fence: options.fence ?? null,
          ...(options.readSet === undefined ? {} : { readSet }),
        },
        () => {
          this.#readSetHolds(namespace, key, options.expectRevision, readSet);
          options.guard?.();
          return this.#apply(
            namespace,
            key,
            stored,
            actor,
            now,
            options.requestId,
          );
        },
      );
    });
  }

  delete(
    namespace: string,
    key: string,
    actor: Actor,
    options: DeleteWriteOptions,
  ): StateEvent {
    namespaceValid(namespace);
    keyValid(key);
    this.#families.assertKey(namespace, key);
    if (
      !validateActor(actor).ok ||
      !Number.isSafeInteger(options.expectRevision) ||
      options.expectRevision <= 0
    )
      invalid("Deletion requires an actor and a positive expected revision");
    const readSet = copyReadSet(options.readSet) ?? [];
    return this.#transaction(() => {
      const now = this.#now();
      if (options.fence) this.#held(namespace, options.fence, now);
      this.#readSetHolds(namespace, key, options.expectRevision, readSet);
      return this.#removeRecord(
        { namespace, key, revision: options.expectRevision },
        actor,
        new Date(now).toISOString(),
        options.guard,
      );
    });
  }

  #removeRecord(
    current: Pick<StateRecord, "namespace" | "key" | "revision">,
    actor: Actor,
    at: string,
    guard?: DeleteWriteOptions["guard"],
  ): StateEvent {
    const { namespace, key, revision } = current;
    const event = deletionEvent(current, actor, at);
    if (!validateStateEvent(event).ok || !Number.isSafeInteger(event.revision))
      invalid("Invalid deletion event");
    if (guard?.() === false)
      throw new ForgeFailure({
        code: "SERVICE_EXPIRED",
        message: "Deletion bound expired",
        retry: "never",
      });
    const removed = this.#db.run(
      "DELETE FROM state_records WHERE namespace=? AND key=? AND revision=?",
      [namespace, key, revision],
    );
    if (removed.changes !== 1)
      this.#stale(
        { key, expectRevision: revision },
        this.get(namespace, key)?.revision ?? 0,
      );
    this.#event(event);
    return event;
  }

  retireNamespace(namespace: string, actor: Actor): void {
    namespaceValid(namespace);
    if (!validateActor(actor).ok) invalid("Invalid actor");
    this.#transaction(() => {
      if (
        this.#db.get("SELECT 1 FROM state_retired WHERE namespace=?", [
          namespace,
        ])
      )
        return;
      const watermark = () =>
        this.#db.get(NAMESPACE_WATERMARK, [namespace])?.revision;
      if (watermark() === undefined) return;
      if (
        this.#db.get(
          "SELECT 1 FROM state_checkpoint_header WHERE covered_sequence>=(SELECT MIN(sequence) FROM state_events WHERE namespace=?) OR (archive_through>0 AND EXISTS(SELECT 1 FROM (SELECT namespace FROM state_checkpoint_live UNION ALL SELECT namespace FROM state_checkpoint_deleted UNION ALL SELECT namespace FROM state_checkpoint_leases) WHERE namespace=?))",
          [namespace, namespace],
        )
      )
        invalid("Cannot retire namespace with checkpoint coverage");
      if (
        this.#db.get(
          "SELECT 1 FROM state_leases WHERE namespace=? UNION ALL SELECT 1 FROM state_events WHERE namespace=? AND json_extract(body,'$.type') LIKE namespace||':lease.%' LIMIT 1",
          [namespace, namespace],
        )
      )
        invalid("Cannot retire namespace with lease history");
      if (
        this.#db.get(
          "SELECT 1 FROM state_requests WHERE namespace=? UNION ALL SELECT 1 FROM state_events WHERE namespace=? AND json_type(body,'$.requestId') IS NOT NULL LIMIT 1",
          [namespace, namespace],
        )
      )
        invalid("Cannot retire namespace with a request receipt");
      const checkpoint = this.#db.get(
        "SELECT archive_through,commitment FROM state_checkpoint_header WHERE id=1",
      );
      if (
        Number(checkpoint?.archive_through ?? 0) > 0 &&
        checkpoint?.commitment !== checkpointCommitment(this.#db)
      )
        invalid("Checkpoint commitment requires repair");
      const at = new Date(this.#now()).toISOString();
      this.#db.run("PRAGMA secure_delete=ON");
      for (const row of this.#db.all(
        "SELECT key,revision FROM state_records WHERE namespace=? ORDER BY key",
        [namespace],
      ))
        this.#removeRecord(
          { namespace, key: String(row.key), revision: Number(row.revision) },
          actor,
          at,
        );
      this.#db.run(
        "UPDATE state_events SET body=json_set(body,'$.type',?,'$.data',json(?)) WHERE namespace=? AND json_extract(body,'$.type')=?",
        [
          retiredEventType(namespace),
          json(retirementTombstone),
          namespace,
          `${namespace}:record.updated@1`,
        ],
      );
      this.#db.run("INSERT INTO state_retired VALUES (?,?,?)", [
        namespace,
        watermark()!,
        at,
      ]);
      if (Number(checkpoint?.archive_through ?? 0) > 0)
        this.#db.run(
          "UPDATE state_checkpoint_header SET commitment=? WHERE id=1",
          [checkpointCommitment(this.#db)],
        );
    });
  }

  /**
   * Write several records in one transaction. Every guard a single put has applies to the whole
   * batch and is checked inside that transaction before anything is written: each entry's
   * expectRevision, the lease fence, and the read set (revisions of records the batch depends on,
   * which may be records it does not write). Any conflict leaves none of the records written.
   * A batch takes no request ID, so it leaves no replayable receipt and has no fingerprint; a
   * retried batch fails on its stale expectRevision rather than applying twice.
   */
  putMany(
    namespace: string,
    entries: readonly BatchEntry[],
    actor: Actor,
    options: BatchWriteOptions = {},
  ): readonly StateRecord[] {
    namespaceValid(namespace);
    if (!validateActor(actor).ok) invalid("Invalid actor");
    const readSet = copyReadSet(options.readSet) ?? [];
    const keys = new Set<string>();
    const prepare = (entry: BatchEntry, index: number) => {
      keyValid(entry.key);
      this.#families.assertKey(namespace, entry.key);
      wellFormedText(entry.key, `Batch entry ${index} key`);
      if (
        !Number.isSafeInteger(entry.expectRevision) ||
        entry.expectRevision < 0 ||
        keys.has(entry.key)
      )
        invalid("Invalid or repeated batch entry");
      keys.add(entry.key);
      const stored = JSON.parse(json(entry.value)) as unknown;
      this.#families.assertValue(namespace, entry.key, stored);
      return {
        key: entry.key,
        stored,
        expectRevision: entry.expectRevision,
      };
    };
    const prepared = entries.map(prepare);
    const removals = (options.removals ?? []).map((removal, index) => {
      keyValid(removal.key);
      this.#families.assertKey(namespace, removal.key);
      wellFormedText(removal.key, `Batch removal ${index} key`);
      if (
        !Number.isSafeInteger(removal.expectRevision) ||
        removal.expectRevision <= 0 ||
        keys.has(removal.key)
      )
        invalid("Invalid or repeated batch removal");
      keys.add(removal.key);
      return { key: removal.key, expectRevision: removal.expectRevision };
    });
    const { receipt } = options;
    const prefix = receipt && batchPrefix(receipt.key);
    if (
      receipt &&
      (prefix === undefined ||
        !prepared.some(
          (entry) => entry.key === receipt.key && entry.expectRevision === 0,
        ))
    )
      invalid("A batch receipt names one new numbered entry");
    const privateKeys = new Set<string>();
    const privateWrites = (options.private ?? []).map(
      ({ key, epoch, value }) => {
        this.#assertPrivateKey(namespace, key);
        if (!Number.isSafeInteger(epoch) || epoch <= 0 || privateKeys.has(key))
          invalid("Invalid private slot epoch or repeated key");
        privateKeys.add(key);
        if (value === null) return { key, epoch, body: null };
        const encoded = json(value);
        if (Buffer.byteLength(encoded) > PRIVATE_SLOT_BODY_LIMIT)
          invalid("Private slot body exceeds 256 KiB");
        this.#families.assertValue(
          namespace,
          key,
          JSON.parse(encoded) as unknown,
        );
        return { key, epoch, body: encoded };
      },
    );
    return this.#transaction(() => {
      const now = this.#now();
      if (options.fence) this.#held(namespace, options.fence, now);
      const fingerprint =
        receipt && prefix !== undefined
          ? json(batchInput(prefix, actor, receipt.input))
          : undefined;
      if (
        receipt &&
        fingerprint !== undefined &&
        this.#prior(namespace, receipt.id, fingerprint, REPLAY_WINDOW_MS, now)
      )
        throw new ForgeFailure({
          code: "REVISION_CONFLICT",
          message: "This request already wrote its record",
          retry: "reconcile_first",
        });
      const batch = options.appendEntries
        ? [...prepared, ...options.appendEntries().map(prepare)]
        : prepared;
      for (const entry of batch) {
        const revision = this.get(namespace, entry.key)?.revision ?? 0;
        if (revision !== entry.expectRevision) this.#stale(entry, revision);
      }
      this.#readSetHolds(namespace, undefined, undefined, readSet);
      options.guard?.();
      if (options.admit) {
        const records = batch.map((entry) =>
          this.#apply(
            namespace,
            entry.key,
            entry.stored,
            actor,
            now,
            undefined,
            false,
            undefined,
            true,
          ),
        );
        options.admit(
          records,
          records.map((record) => recordEvent(record)),
        );
      }
      const records = batch.map((entry) =>
        this.#apply(
          namespace,
          entry.key,
          entry.stored,
          actor,
          now,
          entry.key === receipt?.key ? receipt.id : undefined,
        ),
      );
      if (receipt && fingerprint !== undefined) {
        this.#remember(
          namespace,
          receipt.id,
          fingerprint,
          records.find(({ key }) => key === receipt.key),
          now,
        );
      }
      for (const removal of removals)
        this.#removeRecord(
          {
            namespace,
            key: removal.key,
            revision: removal.expectRevision,
          },
          actor,
          new Date(now).toISOString(),
        );
      if (privateWrites.length) this.#db.run("PRAGMA secure_delete=ON");
      for (const slot of privateWrites) {
        if (slot.body === null)
          this.#db.run(
            "DELETE FROM state_private WHERE namespace=? AND key=?",
            [namespace, slot.key],
          );
        else
          this.#db.run(
            "INSERT INTO state_private(namespace,key,epoch,body) VALUES (?,?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET epoch=excluded.epoch, body=excluded.body",
            [namespace, slot.key, slot.epoch, slot.body],
          );
      }
      return records;
    });
  }

  /**
   * Write the next unused number under `prefix`. A floor record at `allocation:<prefix>` holds the
   * highest number ever allocated; the owner reads it, builds the record at floor + 1, and advances
   * the floor in one transaction, so a deleted number is never reused. A first floor is computed
   * from live keys and durable reservations, inside this same lock. A lost established floor refuses.
   */
  putNext(
    namespace: string,
    prefix: string,
    build: (key: string, number: number) => NumberedBuild,
    actor: Actor,
    options: NumberedOptions = {},
  ): StateRecord {
    namespaceValid(namespace);
    const floorKey = `allocation:${prefix}`;
    keyValid(floorKey);
    this.#families.assertKey(namespace, floorKey);
    wellFormedText(prefix, "Prefix");
    if (!validateActor(actor).ok) invalid("Invalid actor");
    const { request } = options;
    const write = (now: number): StateRecord => {
      if (options.fence) this.#held(namespace, options.fence, now);
      const last =
        this.#floor(namespace, floorKey, prefix) ??
        this.#highest(namespace, prefix, floorKey, options.refuseMissing);
      const number = last + 1;
      const key = `${prefix}${number}`;
      if (!Number.isSafeInteger(number)) invalid("Numbers are exhausted");
      this.#families.assertKey(namespace, key);
      if (this.get(namespace, key))
        throw new ForgeFailure({
          code: "INPUT_CONFLICT",
          message: `Key ${key} is already in use`,
          retry: "reconcile_first",
        });
      const built = build(key, number);
      this.#readSetHolds(
        namespace,
        undefined,
        undefined,
        copyReadSet(built.readSet) ?? [],
      );
      const stored = JSON.parse(json(built.value)) as unknown;
      try {
        const response: unknown = options.allocated?.(key);
        if (response !== undefined) {
          void Promise.resolve(response).catch(() => undefined);
          throw new Error("Allocation must be synchronous");
        }
      } catch {
        refuse("REVISION_CONFLICT", "Numbered write allocation refused");
      }
      // The floor covers every allocated number, so the key is new and needs no history lookup.
      const record = this.#apply(
        namespace,
        key,
        stored,
        actor,
        now,
        request?.id,
        true,
      );
      this.#apply(
        namespace,
        floorKey,
        { prefix, number },
        actor,
        now,
        undefined,
        true,
      );
      return record;
    };
    return this.#transaction(() =>
      request === undefined
        ? write(this.#now())
        : this.#request(
            namespace,
            request.id,
            { kind: "putNext", prefix, actor, input: digest(request.input) },
            write,
            REPLAY_WINDOW_MS,
          ),
    );
  }

  /**
   * Restore only, after a verified replay: make the floor at `allocation:<prefix>` cover every number the
   * replay found. A present floor is kept exactly, and refused when malformed or below `found`. A missing
   * one is written at the highest number and after the revision the replay verified for that key, in the
   * restore's own transaction, then read back whole: the event by its known sequence (`events` is the
   * replay's event count) and the record with its indexed columns. The refusals are RestoreConsistencyFailure.
   * Returns whether it wrote a floor, so the caller advances `events` only for a pair that now exists.
   */
  seedNumberFloor(
    namespace: string,
    prefix: string,
    found: NumberedSummary,
    actor: Actor,
    events: number,
  ): boolean {
    namespaceValid(namespace);
    wellFormedText(prefix, "Prefix");
    const floorKey = `allocation:${prefix}`;
    keyValid(floorKey);
    this.#families.assertKey(namespace, floorKey);
    if (!validateActor(actor).ok) invalid("Invalid actor");
    return this.#transaction(() => {
      const refuse = () =>
        new RestoreConsistencyFailure(
          "state_records",
          json([namespace, floorKey]),
        );
      let stored: number | undefined;
      try {
        stored = this.#floor(namespace, floorKey, prefix);
      } catch (error) {
        throw error instanceof ForgeFailure ? refuse() : error;
      }
      const needed = Math.max(found.highest, found.earlier);
      if (stored !== undefined) {
        if (stored < needed) throw refuse();
        return false;
      }
      const archived = this.#suspendCompactionTail();
      const record = this.#apply(
        namespace,
        floorKey,
        { prefix, number: needed },
        actor,
        this.#now(),
        undefined,
        false,
        found.floorRevision,
      );
      this.#resumeCompactionTail(archived);
      const written = this.#db.get(
        "SELECT body, (SELECT MAX(sequence) FROM state_events) AS last FROM state_events WHERE sequence=?",
        [events + 1],
      );
      const saved = this.#db.get(
        "SELECT namespace,key,revision,body FROM state_records WHERE namespace=? AND key=?",
        [namespace, floorKey],
      );
      if (
        written === undefined ||
        Number(written.last) !== events + 1 ||
        json(body(written)) !== json(recordEvent(record)) ||
        saved === undefined ||
        saved.namespace !== namespace ||
        saved.key !== floorKey ||
        Number(saved.revision) !== record.revision ||
        String(saved.body) !== json(record)
      )
        throw new Error("The restored floor did not read back");
      return true;
    });
  }

  /**
   * The floor's number, or undefined only when its row is absent. A present row must be exactly the
   * record the owner wrote: bounded text, valid JSON, and a wrapper that matches its indexed namespace,
   * key and revision. Anything else, including a stored null, is refused rather than read as missing.
   */
  #floor(
    namespace: string,
    floorKey: string,
    prefix: string,
  ): number | undefined {
    const row = this.#db.get(
      "SELECT revision,body,(SELECT highest FROM state_checkpoint_floors WHERE namespace=state_records.namespace AND prefix=?) AS checkpoint FROM state_records WHERE namespace=? AND key=?",
      [prefix, namespace, floorKey],
    );
    if (row === undefined) return undefined;
    const text = String(row.body);
    if (text.length > FLOOR_TEXT_MAX) invalid("Invalid allocation record");
    let stored: StateRecord;
    try {
      stored = JSON.parse(text) as StateRecord;
    } catch {
      return invalid("Invalid allocation record");
    }
    if (
      !validateStateRecord(stored).ok ||
      stored.namespace !== namespace ||
      stored.key !== floorKey ||
      stored.revision !== Number(row.revision)
    )
      invalid("Invalid allocation record");
    const number = floorNumber(stored.value, prefix);
    const checkpoint = Number(row.checkpoint ?? 0);
    if (number < checkpoint)
      invalid("Allocation floor is below its checkpoint; repair required");
    return number;
  }

  /** Retained key reservations survive event pruning; an established floor is never reconstructed here. */
  #highest(
    namespace: string,
    prefix: string,
    floorKey: string,
    refuse?: string,
  ): number {
    const upper = upperBound(prefix);
    const span = `namespace=? AND key>=?${upper === undefined ? "" : " AND key<?"}`;
    const bounds =
      upper === undefined ? [namespace, prefix] : [namespace, prefix, upper];
    if (
      this.#db.get(
        "SELECT 1 FROM state_allocation_keys WHERE namespace=? AND key=?",
        [namespace, floorKey],
      )
    )
      invalid(
        "Missing allocation floor; restore a verified backup or repair the store",
      );
    if (refuse !== undefined) {
      const old =
        this.#db.get(
          `SELECT 1 AS n FROM state_records WHERE ${span} LIMIT 1`,
          bounds,
        ) ??
        this.#db.get(
          `SELECT 1 AS n FROM state_allocation_keys WHERE ${span} LIMIT 1`,
          bounds,
        );
      if (old)
        throw new ForgeFailure({
          code: "UNAVAILABLE",
          message: refuse,
          retry: "never",
        });
      return 0;
    }
    // Only the numeric suffix leaves SQLite; the longest, then largest, decimal string is the maximum.
    const top = (table: string) =>
      this.#db.get(
        `SELECT n FROM (SELECT substr(key,?) AS n FROM ${table} WHERE ${span}) WHERE n GLOB '[1-9]*' AND n NOT GLOB '*[^0-9]*' ORDER BY length(n) DESC, n DESC LIMIT 1`,
        [Array.from(prefix).length + 1, ...bounds],
      )?.n;
    return Math.max(
      ...[top("state_records"), top("state_allocation_keys")].map((value) => {
        const number = Number(value ?? 0);
        if (!Number.isSafeInteger(number))
          invalid("Allocation history holds an unsafe number");
        return number;
      }),
    );
  }

  #stale(
    entry: { readonly key: string; readonly expectRevision: number },
    revision: number,
  ): never {
    throw new ForgeFailure({
      code: "REVISION_CONFLICT",
      message: `Expected revision ${entry.expectRevision}; current revision is ${revision}`,
      retry: "reconcile_first",
      currentRevision: revision,
    });
  }

  /** The write's own expected revision, then every read-set revision; the first mismatch refuses. */
  #readSetHolds(
    namespace: string,
    key: string | undefined,
    expectRevision: number | undefined,
    readSet: NonNullable<WriteOptions["readSet"]>,
  ): void {
    if (key !== undefined && expectRevision !== undefined) {
      const revision = this.get(namespace, key)?.revision ?? 0;
      if (revision !== expectRevision)
        this.#stale({ key, expectRevision }, revision);
    }
    for (let from = 0; from < readSet.length; from += READ_SET_BATCH) {
      const batch = readSet.slice(from, from + READ_SET_BATCH);
      const rows = this.#db.all(
        `SELECT w.key AS position, CASE WHEN json_valid(r.body)
           THEN json_extract(r.body,'$.revision') END AS revision
         FROM json_each(?) w
         CROSS JOIN state_records r ON r.namespace=? AND r.key=w.value`,
        [
          JSON.stringify(batch.map((read) => read.key.toWellFormed())),
          namespace,
        ],
      );
      const found = new Map(
        rows.map((row) => [
          Number(row.position),
          typeof row.revision === "bigint" || typeof row.revision === "number"
            ? Number(row.revision)
            : undefined,
        ]),
      );
      for (const [index, read] of batch.entries()) {
        const currentRevision = found.has(index)
          ? (found.get(index) ?? this.get(namespace, read.key)?.revision ?? 0)
          : 0;
        if (currentRevision !== read.expectRevision)
          throw new ForgeFailure({
            code: "REVISION_CONFLICT",
            message: `Read-set key ${read.key}: expected revision ${read.expectRevision}; current revision is ${currentRevision}`,
            retry: "reconcile_first",
            currentRevision,
          });
      }
    }
  }

  #deletedRevision(namespace: string, key: string): number {
    if (!this.#checkpointReady)
      this.#checkpointReady = !!this.#db.get(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='state_checkpoint_deleted'",
      );
    const row = this.#checkpointReady
      ? this.#db.get(
          "SELECT revision FROM state_checkpoint_deleted WHERE namespace=? AND key=?",
          [namespace, key],
        )
      : undefined;
    return Number(row?.revision ?? 0);
  }

  /** Write one record and its event; the caller has already checked every guard. */
  #apply(
    namespace: string,
    key: string,
    stored: unknown,
    actor: Actor,
    now: number,
    requestId: string | undefined,
    fresh = false,
    last?: number,
    preview = false,
  ): StateRecord {
    this.#families.assertValue(namespace, key, stored);
    const current = this.get(namespace, key);
    // An absent row can have history. Keep its last revision so recreation never revives an old
    // reader's compare-and-set token. The existing key index bounds this lookup to one key. A caller that
    // already holds the verified last revision (0 for a new key) passes it and skips the lookup.
    const revision =
      current?.revision ??
      (fresh
        ? 0
        : Math.max(
            this.#deletedRevision(namespace, key),
            last ??
              body<StateEvent>(
                this.#db.get(
                  "SELECT body FROM state_events WHERE namespace=? AND key=? AND json_extract(body,'$.type') IN (?,?) ORDER BY sequence DESC LIMIT 1",
                  [
                    namespace,
                    key,
                    `${namespace}:record.updated@1`,
                    `${namespace}:record.deleted@1`,
                  ],
                ),
              )?.revision ??
              0,
          ));
    const record: StateRecord = {
      namespace,
      key,
      revision: revision + 1,
      value: stored,
      updatedAt: new Date(now).toISOString(),
      updatedBy: actor,
    };
    if (
      !validateStateRecord(record).ok ||
      !Number.isSafeInteger(record.revision)
    )
      invalid("Invalid record");
    if (preview) return record;
    if (current) {
      const changed = this.#db.run(
        "UPDATE state_records SET revision=?,body=? WHERE namespace=? AND key=? AND revision=?",
        [record.revision, json(record), namespace, key, revision],
      );
      if (changed.changes !== 1)
        throw new ForgeFailure({
          code: "REVISION_CONFLICT",
          message: "Revision changed at commit",
          retry: "reconcile_first",
          currentRevision: this.get(namespace, key)?.revision ?? 0,
        });
    } else
      this.#db.run(
        "INSERT INTO state_records(namespace,key,revision,body) VALUES (?,?,?,?)",
        [namespace, key, record.revision, json(record)],
      );
    this.#event(recordEvent(record, requestId));
    return record;
  }

  acquire(
    namespace: string,
    subject: string,
    holder: LeaseHolder,
    durationMs: number,
    requestId: string,
    options?: AcquireOptions,
  ): LeaseRecord {
    namespaceValid(namespace);
    keyValid(subject);
    for (const entry of options?.entries ?? [])
      this.#families.assertKey(namespace, entry.key);
    const accepted =
      options === undefined
        ? undefined
        : (JSON.parse(json(options)) as AcquireOptions);
    for (const entry of accepted?.entries ?? [])
      this.#families.assertValue(namespace, entry.key, entry.value);
    const readSet = copyReadSet(accepted?.readSet) ?? [];
    return this.#transaction(() => {
      const now = this.#now();
      const current = this.lease(namespace, subject);
      checkLeaseSubject(subject, "acquire", current);
      // Historical acquisition replays cannot grant authority over a newer holder or revive expiry.
      const prior = this.#db.get(
        "SELECT result FROM state_requests WHERE namespace=? AND request_id=?",
        [namespace, requestId],
      );
      if (prior) {
        const replay = JSON.parse(String(prior.result)) as LeaseRecord;
        this.#held(
          namespace,
          { subject, holder, generation: replay.generation },
          now,
        );
      }
      return this.#request(
        namespace,
        requestId,
        {
          kind: "acquire",
          subject,
          holder,
          durationMs,
          ...acquisitionInput(accepted),
        },
        () => {
          this.#readSetHolds(namespace, undefined, undefined, readSet);
          const decision = decideLease(current, {
            mode: "acquire",
            subject,
            holder,
            nowMs: now,
          });
          if (!decision.ok) throw new ForgeFailure(decision.error);
          const entries = accepted?.entries ?? [];
          const keys = new Set<string>();
          for (const entry of entries) {
            keyValid(entry.key);
            if (
              !Number.isSafeInteger(entry.expectRevision) ||
              entry.expectRevision < 0 ||
              keys.has(entry.key)
            )
              invalid("Invalid or repeated acquisition entry");
            keys.add(entry.key);
            this.#readSetHolds(namespace, entry.key, entry.expectRevision, []);
          }
          const lease: LeaseRecord = {
            subject,
            holder,
            generation: decision.generation,
            expiresAt: leaseExpiry(now, durationMs),
          };
          this.#saveLease(namespace, lease);
          this.#event(
            acquisitionEvent(
              namespace,
              lease,
              current,
              new Date(now).toISOString(),
              requestId,
              accepted,
            ),
          );
          for (const entry of entries)
            this.#apply(
              namespace,
              entry.key,
              entry.value,
              holder.actor,
              now,
              undefined,
            );
          return lease;
        },
      );
    });
  }
  #saveLease(namespace: string, lease: LeaseRecord): void {
    checkLeaseRecord(lease);
    this.#db.run(
      "INSERT INTO state_leases(namespace,subject,generation,body) VALUES (?,?,?,?) ON CONFLICT(namespace,subject) DO UPDATE SET generation=excluded.generation,body=excluded.body",
      [namespace, lease.subject, lease.generation, json(lease)],
    );
  }
  renew(
    namespace: string,
    fence: Fence,
    durationMs: number,
    options?: BatchOptions,
  ): LeaseRecord {
    return this.#changeLease(namespace, fence, durationMs, options);
  }
  release(
    namespace: string,
    fence: Fence,
    options?: BatchOptions,
  ): LeaseRecord {
    return this.#changeLease(namespace, fence, undefined, options);
  }
  #changeLease(
    namespace: string,
    fence: Fence,
    durationMs: number | undefined,
    options?: BatchOptions,
  ): LeaseRecord {
    const reads = copyReadSet(options?.readSet) ?? [];
    return this.#transaction(() => {
      const now = this.#now();
      const current = this.#held(namespace, fence, now);
      this.#readSetHolds(namespace, undefined, undefined, reads);
      const at = new Date(now).toISOString();
      const event = changedLeaseEvent(
        namespace,
        current,
        fence.holder,
        at,
        durationMs === undefined ? undefined : leaseExpiry(now, durationMs),
      );
      const lease = event.data as LeaseRecord;
      this.#saveLease(namespace, lease);
      this.#event(event);
      return lease;
    });
  }

  backup(): StoreBackup {
    let found: Omit<StoreBackup, "image"> | undefined;
    const image = this.#images().exportImage((db) => {
      found = {
        schemaVersion: String(
          db.get("SELECT MAX(id) AS id FROM state_migrations")?.id,
        ),
        eventHighWaterMark: highWater(db),
        tables: Object.fromEntries(
          dataTables(db).map((table) => [
            table,
            Number(
              db.get(
                `SELECT COUNT(*) AS n FROM "${table.replaceAll('"', '""')}"`,
              )?.n,
            ),
          ]),
        ),
      };
    });
    return { ...found!, image };
  }
  export(): Snapshot {
    let snapshot: Omit<Snapshot, "image"> | undefined;
    const image = this.#images().exportImage((db) => {
      snapshot = {
        // INTEGER PRIMARY KEY has no sqlite_sequence; retain the export boundary
        // separately so losing the final operation cannot shorten history silently.
        eventHighWaterMark: highWater(db),

        domains: exportTables(db),
        format: "forge.state/1",
        records: db
          .all("SELECT body FROM state_records ORDER BY namespace,key")
          .map((row) => body<StateRecord>(row)!),
        events: db
          .all("SELECT body FROM state_events ORDER BY sequence")
          .map((row) => body<StateEvent>(row)!),
        leases: db
          .all(
            "SELECT namespace,body FROM state_leases ORDER BY namespace,subject",
          )
          .map((row) => ({
            namespace: String(row.namespace),
            lease: body<LeaseRecord>(row)!,
          })),
        requests: db
          .all(
            "SELECT namespace,request_id,fingerprint,result FROM state_requests ORDER BY namespace,request_id",
          )
          .map((row) => ({
            namespace: String(row.namespace),
            requestId: String(row.request_id),
            fingerprint: String(row.fingerprint),
            result: String(row.result),
          })),
      };
    });
    return { ...snapshot!, image: Buffer.from(image).toString("base64") };
  }
  hasRecordFamilies(namespace: string): boolean {
    return this.#families.enrolled(namespace);
  }
  assertRecordFamily(record: StateRecord): void {
    if (!validateStateRecord(record).ok) invalid("Invalid imported record");
    this.#families.assertValue(record.namespace, record.key, record.value);
  }
  /** Validate without mutating the candidate; only the adapter can replace database storage. */
  restore(
    snapshot: Snapshot,
    verifyRecovery?: () => void,
    pageSize: number = restorePageSize,
  ): void {
    if (
      snapshot.format !== "forge.state/1" ||
      typeof snapshot.image !== "string"
    )
      invalid("Unsupported snapshot");
    const image = Buffer.from(snapshot.image, "base64");
    if (image.toString("base64") !== snapshot.image)
      invalid("Invalid database image encoding");
    const imageStore = this.#images();
    const signature = (db: SqlDatabase): string =>
      JSON.stringify({
        migrations: db.all("SELECT id FROM state_migrations ORDER BY id"),
        domains: db.all(
          "SELECT namespace,table_name,reviewed_digest FROM state_domains ORDER BY table_name",
        ),
        schema: db.all(
          "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
        ),
        version: String(db.get("PRAGMA user_version")?.user_version),
      });
    const expected = signature(this.#db);
    const ledger =
      "SELECT sql FROM sqlite_master WHERE name='state_migrations'";
    const expectedLedger = this.#db.get(ledger)?.sql;
    let migrated = false;
    const empty = (): void => {
      assertRetentionAuthority(this.#db, true);
      for (const table of dataTables(this.#db))
        if (
          this.#db.get(`SELECT 1 FROM "${table.replaceAll('"', '""')}" LIMIT 1`)
        )
          invalid("Restore target must be empty");
    };
    empty();
    const targetGeneration = readStoreGeneration(this.#db);
    const restoredGeneration = {
      identity: targetGeneration.identity,
      generation: nextStoreGeneration(targetGeneration.generation),
    };
    let eventHighWaterMark = snapshot.eventHighWaterMark;
    const validate = (candidate: SqlDatabase): void => {
      const newest = [...this.#knownMigrations].sort().at(-1);
      const version = candidate.get("PRAGMA user_version")?.user_version;
      if (Number(version) !== 0)
        invalid(`Snapshot schema:${String(version)}; newest known ${newest}`);
      if (!expectedLedger || candidate.get(ledger)?.sql !== expectedLedger)
        invalid("Unsupported snapshot migration ledger");
      const applied = candidate.all("SELECT id FROM state_migrations");
      for (const row of applied)
        if (!this.#knownMigrations.has(String(row.id)))
          invalid(`Snapshot version ${String(row.id)}; newest known ${newest}`);
      if (!applied.some((row) => row.id === baseline.id))
        invalid("Missing baseline");
      if (applied.some((row) => row.id === "004_state_checkpoint"))
        checkpointFormat(
          candidate.get(
            "SELECT format_version FROM state_checkpoint_header WHERE id=1",
          )?.format_version,
        );
      if (!applied.some((row) => row.id === "007_record_checkpoint"))
        assertNoCheckpoint(candidate);
      assertRegistered(candidate);
      if (migrated && signature(candidate) !== expected)
        invalid("Snapshot schema or reviewed table registration differs");
      verifyEventDerivedState(
        candidate,
        eventHighWaterMark,
        pageSize,
        undefined,
        applied.some((row) => row.id === "004_state_checkpoint"),
      );
      if (applied.some((row) => row.id === STORE_GENERATION_MIGRATION_ID))
        readStoreGeneration(candidate);
      if (applied.some((row) => row.id === RETIRED_NAMESPACE_MIGRATION_ID))
        verifyRetirementLedger(candidate, eventHighWaterMark, pageSize);
      for (const row of restoredRows(
        candidate,
        "state_records",
        "body,namespace,key",
        ["namespace", "key"],
        pageSize,
      ))
        this.assertRecordFamily(
          parseRestoreJson(String(row.body)) as StateRecord,
        );
      assertRetentionAuthority(candidate);
    };
    imageStore.restoreImage(
      image,
      validate,
      (candidate) => {
        new StateOwner(candidate, this.#clock, this.#families).initialize(
          this.#domains,
        );
        candidate.transaction(() => {
          candidate.run("PRAGMA secure_delete=ON");
          candidate.run("DELETE FROM state_private");
        });
        migrated = true;
        eventHighWaterMark += new StateOwner(
          candidate,
          this.#clock,
          this.#families,
        ).releaseRestoredLeases(pageSize);
        writeStoreGeneration(candidate, restoredGeneration);
        validate(candidate);
      },
      () => {
        empty();
        if (signature(this.#db) !== expected)
          invalid("Restore target schema changed");
        const current = readStoreGeneration(this.#db);
        if (
          current.identity !== targetGeneration.identity ||
          current.generation !== targetGeneration.generation
        )
          invalid("Restore target changed during restore");
        verifyRecovery?.();
      },
    );
  }
  /** Preserve lease counters and history, but never revive authority from a backup. */
  releaseRestoredLeases(pageSize: number = restorePageSize): number {
    const at = new Date(this.#now()).toISOString();
    return this.#transaction(() => {
      const archived = this.#suspendCompactionTail();
      let releasedCount = 0;
      // Only body changes below, never the (namespace, subject) keyset, so paging stays exact.
      for (const row of restoredRows(
        this.#db,
        "state_leases",
        "namespace,subject,body",
        ["namespace", "subject"],
        pageSize,
      )) {
        const lease = JSON.parse(String(row.body)) as LeaseRecord;
        if (!validateLeaseRecord(lease).ok) invalid("Invalid imported lease");
        if (
          !decideLease(lease, {
            mode: "held",
            subject: lease.subject,
            holder: lease.holder,
            generation: lease.generation,
            nowMs: Date.parse(at),
          }).ok
        )
          continue;
        const event = changedLeaseEvent(
          String(row.namespace),
          lease,
          lease.holder,
          at,
        );
        const released = event.data as LeaseRecord;
        this.#db.run(
          "UPDATE state_leases SET body=? WHERE namespace=? AND subject=?",
          [json(released), row.namespace!, row.subject!],
        );
        this.#event(event);
        releasedCount++;
      }
      this.#resumeCompactionTail(archived);
      return releasedCount;
    });
  }

  #suspendCompactionTail(): number {
    const archived = Number(
      this.#db.get(
        "SELECT archive_through FROM state_checkpoint_header WHERE id=1",
      )?.archive_through ?? 0,
    );
    this.#db.run(
      "UPDATE state_checkpoint_header SET archive_through=0 WHERE id=1",
    );
    return archived;
  }

  #resumeCompactionTail(archived: number): void {
    this.#db.run(
      "UPDATE state_checkpoint_header SET archive_through=? WHERE id=1",
      [archived],
    );
  }

  #images(): StateImageStore {
    const db = this.#db as Partial<StateImageStore>;
    if (!db.exportImage || !db.restoreImage)
      throw new Error("Store has no database image capability");
    return db as StateImageStore;
  }
}

/** A borrowed store remains usable after both success and failure of the callback. */
export async function withState<T>(
  handle: Handle<SqlDatabase>,
  clock: ClockPort,
  use: (owner: StateOwner) => T | Promise<T>,
): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = {
      ok: true,
      value: await use(new StateOwner(handle.value, clock)),
    };
  } catch (error) {
    outcome = { ok: false, error };
  }
  if (handle.ownership === "owned") {
    try {
      await handle.close();
    } catch (closeError) {
      if (!outcome.ok)
        throw new AggregateError(
          [outcome.error, closeError],
          "State callback and close failed",
          { cause: closeError },
        );
      throw closeError;
    }
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
