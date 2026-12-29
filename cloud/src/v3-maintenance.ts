import { ForgeFailure } from "../../src/contract/failure.ts";
import { isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  hasStorageRowCipher,
  markStorageRowsResealed,
  openBody,
  PLAINTEXT_BODY_BYTES,
  storageRowsResealed,
} from "./v3-rows.ts";
import { plaintextRowsRemain, resealPlaintextRows } from "./v3-reseal.ts";
import type { DurableStorage } from "./store.ts";
import {
  approvalRetentionPlan,
  browserRetentionPlan,
  purgeExpiredApprovals,
  purgeExpiredBrowserRows,
} from "./v3-approvals.ts";
import type { Seal } from "./v3-seal.ts";
import {
  ADMISSION_BASE_RESERVE,
  BUCKET_FILL_BYTES,
  DIRECTORY_BYTES,
  bucketCountOf,
  COMMITS,
  MINIMUM_SNAPSHOT_BUCKETS,
  directoryAdmissionBytes,
  PAGE_BYTES,
  TAIL_ROWS,
  TRANSCRIPT_PAGES,
  readSealedRoot,
  type V3Image,
} from "./v3-store.ts";
import {
  purgeExpiredTokens,
  type RetireTokens,
  tokenRetentionPlan,
} from "./v3-tokens.ts";

export const MAINTENANCE_KEY = "v3.maintenance";
export const GROWTH_REQUEST_KEY = "v3.growth_request";
export const V3_ARM_FLOOR_MS = 1_000;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_CAP_MS = 3_600_000;
export const CHECKPOINT_TAIL_ROWS = 256;
export const CHECKPOINT_TAIL_BYTES = PAGE_BYTES;
export const CHECKPOINT_TURN_ROWS = 12;
export const V3_IDLE_CHECKPOINT_MS = 60_000;
const CHECKPOINT = "checkpoint";
const RETENTION = "retention";
const RESEAL = "reseal";
const RAW_TAIL_LIMIT = 1_024 * 1_024;
const EVENT = "forge.v3.maintenance";

const MINUTE_MS = 60_000;

export function storageLimitReporter(
  log: (line: string) => void = console.log,
) {
  const last = new Map<string, number>();
  return (dimension: unknown, limit: unknown, now: number) => {
    const settings =
      dimension === "transcript"
        ? ["FORGE_CLOUD_V3_TRANSCRIPT_PAGES"]
        : dimension === "snapshot"
          ? [
              "FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX",
              "FORGE_CLOUD_V3_BUCKET_FILL_BYTES",
            ]
          : dimension === "directory" &&
              typeof limit === "number" &&
              limit < DIRECTORY_BYTES
            ? ["FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX"]
            : undefined;
    if (!settings || typeof dimension !== "string") return;
    const previous = last.get(dimension);
    last.set(dimension, now);
    if (previous !== undefined && now - previous < MINUTE_MS) return;
    log(JSON.stringify({ event: EVENT, dimension, settings }));
  };
}

const activeCheckpoints = new WeakSet<DurableStorage>();

export const checkpointRunning = (storage: DurableStorage): boolean =>
  activeCheckpoints.has(storage);

export async function guardedCheckpoint<T>(
  storage: DurableStorage,
  run: () => Promise<T>,
): Promise<T> {
  if (activeCheckpoints.has(storage)) return await run();
  activeCheckpoints.add(storage);
  try {
    return await run();
  } finally {
    activeCheckpoints.delete(storage);
  }
}

export interface DutyState {
  attempts: number;
  until: number;
}
export type MaintenanceState = Record<string, DutyState>;
export interface GrowthRequest {
  readonly buckets: number;
}

interface Snapshot {
  readonly activation: boolean;
  readonly buckets: number;
  readonly tailRows: number;
  readonly tailBytes: number;
  readonly newestCommitTime: number | null;
  readonly growthPending: boolean;
  readonly requestedGrowth: boolean;
  readonly usage: Record<string, readonly [number, number]>;
}

interface DutyContext {
  readonly retire?: RetireTokens | undefined;
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly storage: DurableStorage;
  readonly now: number;
  readonly snapshot: Snapshot | undefined;
  readonly state: MaintenanceState;
  readonly bucketFillBytes: number;
  readonly checkpointBucketsMax: number;
}

interface RunContext extends DutyContext {
  readonly checkpoint: (options?: {
    readonly minimumBuckets?: number | undefined;
  }) => Promise<{ more: boolean }>;
}

interface Duty {
  readonly name: string;
  readonly due: (context: DutyContext) => boolean;
  readonly blocked?: (context: DutyContext) => boolean;
  readonly nextAt?: (context: DutyContext) => number | null;
  readonly reportPurged?: boolean;
  readonly run: (context: RunContext) => Promise<boolean | DutyOutcome>;
}

interface PurgedCounts {
  readonly tokens: number;
  readonly approvals: number;
  readonly browser: number;
}

interface DutyOutcome {
  readonly more?: boolean;
  readonly purged?: PurgedCounts;
}

const NO_PURGE: PurgedCounts = { tokens: 0, approvals: 0, browser: 0 };

type DutyReport = {
  ran: boolean;
  more?: boolean;
  code?: string;
  attempts?: number;
  purged?: PurgedCounts;
};

export interface MaintenanceReport {
  readonly event: string;
  readonly tail: { readonly rows: number; readonly bytes: number };
  readonly usage: Record<string, readonly [number, number]>;
  readonly duties: Record<string, DutyReport>;
  readonly nextIn: "1s" | "<1m" | "<1h" | "1h" | "none";
}

export function needsBucketGrowth(image: V3Image): boolean {
  return (
    image.bucketUsage.length < MINIMUM_SNAPSHOT_BUCKETS &&
    image.bucketUsage.some(
      (bucket) =>
        bucket.snapshot > image.bucketFillBytes ||
        bucket.directory > image.bucketFillBytes,
    )
  );
}

export const upkeepDue = (image: V3Image): boolean =>
  needsBucketGrowth(image) ||
  image.head - image.root.coveredHead >= CHECKPOINT_TAIL_ROWS ||
  image.tailBytes >= CHECKPOINT_TAIL_BYTES;

export interface MaintainV3Input {
  readonly retire?: RetireTokens | undefined;
  readonly image?: V3Image | undefined;
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly storage: DurableStorage;
  readonly checkpoint: (options?: {
    readonly minimumBuckets?: number | undefined;
  }) => Promise<{ more: boolean }>;
  readonly now: number;
  readonly transcriptPages?: number | undefined;
  readonly bucketFillBytes?: number | undefined;
  readonly checkpointBucketsMax?: number | undefined;
}

const readState = async (
  storage: DurableStorage,
  now: number,
): Promise<MaintenanceState> => {
  const raw: unknown = await storage.get(MAINTENANCE_KEY);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const state: MaintenanceState = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      continue;
    const { attempts, until } = value as Record<string, unknown>;
    if (
      typeof attempts !== "number" ||
      !Number.isSafeInteger(attempts) ||
      attempts < 1 ||
      typeof until !== "number" ||
      !Number.isSafeInteger(until) ||
      until <= 0
    )
      continue;
    state[name] = { attempts, until: Math.min(until, now + BACKOFF_CAP_MS) };
  }
  return state;
};

const commitTime = (body: unknown): number | null => {
  if (typeof body !== "string") return null;
  try {
    const frame: unknown = JSON.parse(body);
    if (!isObject(frame)) return null;
    const { time } = frame;
    return typeof time === "number" && Number.isSafeInteger(time) && time >= 0
      ? time
      : null;
  } catch {
    return null;
  }
};

const readGrowthRequest = async (
  storage: DurableStorage,
): Promise<GrowthRequest | undefined> => {
  const raw: unknown = await storage.get(GROWTH_REQUEST_KEY);
  if (!isObject(raw)) return undefined;
  const { buckets } = raw;
  return typeof buckets === "number" &&
    Number.isSafeInteger(buckets) &&
    buckets >= 1
    ? { buckets }
    : undefined;
};

export async function requestV3Growth(
  storage: DurableStorage,
  buckets: number,
): Promise<void> {
  if (!Number.isSafeInteger(buckets) || buckets < 1) return;
  const existing = await readGrowthRequest(storage);
  if (existing !== undefined && existing.buckets >= buckets) return;
  await storage.put(GROWTH_REQUEST_KEY, { buckets });
}

const clearSatisfiedGrowthRequest = async (
  storage: DurableStorage,
  request: GrowthRequest | undefined,
  snapshot: Snapshot | undefined,
  growthCap: number,
): Promise<void> => {
  if (
    request === undefined ||
    snapshot === undefined ||
    (snapshot.buckets <= request.buckets && snapshot.buckets < growthCap)
  )
    return;
  try {
    await storage.delete(GROWTH_REQUEST_KEY);
  } catch {
    return;
  }
};

const snapshotOf = (
  db: SqlDatabase,
  seal: Seal,
  readCommitTime = true,
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
  checkpointBucketsMax = MINIMUM_SNAPSHOT_BUCKETS,
  growthRequest?: GrowthRequest,
): Snapshot | undefined => {
  try {
    const { root } = readSealedRoot(db, seal);
    const row = db.get(
      `SELECT count(*) AS rows, total(${PLAINTEXT_BODY_BYTES}) AS bytes FROM ${COMMITS} WHERE sequence>?`,
      [root.coveredHead],
    );
    const tailRows = Number(row?.rows ?? 0);
    const tailBytes = Number(row?.bytes ?? 0);
    if (!Number.isSafeInteger(tailRows) || !Number.isSafeInteger(tailBytes))
      return undefined;
    const newest =
      !readCommitTime || tailRows === 0
        ? undefined
        : db.get(
            `SELECT sequence, body FROM ${COMMITS} WHERE sequence>? ORDER BY sequence DESC LIMIT 1`,
            [root.coveredHead],
          );
    const buckets = bucketCountOf(root);
    const growthCap = Math.max(MINIMUM_SNAPSHOT_BUCKETS, checkpointBucketsMax);
    const snapshotBytes = root.bytes.snapshot ?? 0;
    const directoryBytes = root.bytes.directory ?? 0;
    const requestedGrowth =
      root.activationDigest === undefined &&
      buckets < growthCap &&
      growthRequest !== undefined &&
      growthRequest.buckets >= buckets;
    const growthPending =
      root.activationDigest === undefined &&
      buckets < growthCap &&
      (requestedGrowth ||
        root.pages.some(
          (page) =>
            (page.kind === "snapshot" || page.kind === "directory") &&
            (page.bytes > PAGE_BYTES ||
              (page.bytes > bucketFillBytes && page.count > 1)),
        ) ||
        snapshotBytes + ADMISSION_BASE_RESERVE.snapshot >
          buckets * bucketFillBytes ||
        directoryBytes + ADMISSION_BASE_RESERVE.directory >
          directoryAdmissionBytes(buckets));
    return {
      activation: root.activationDigest !== undefined,
      buckets,
      tailRows,
      tailBytes,
      newestCommitTime: commitTime(
        newest?.body === undefined || newest.body === null
          ? undefined
          : openBody(db, "commit", String(newest.sequence), newest.body),
      ),
      growthPending,
      requestedGrowth,
      usage: {
        transcript: [
          Math.ceil((root.bytes.transcript ?? 0) / PAGE_BYTES),
          transcriptPages,
        ],
        snapshot: [
          Math.ceil((root.bytes.snapshot ?? 0) / bucketFillBytes),
          Math.max(MINIMUM_SNAPSHOT_BUCKETS, bucketCountOf(root)),
        ],
        directory: [
          Math.ceil((root.bytes.directory ?? 0) / PAGE_BYTES),
          directoryAdmissionBytes(bucketCountOf(root)) / PAGE_BYTES,
        ],
        rows: [tailRows, TAIL_ROWS],
        raw: [tailBytes, RAW_TAIL_LIMIT],
      },
    };
  } catch {
    return undefined;
  }
};

const idleCheckpointAt = (
  snapshot: Snapshot | undefined,
  now: number,
): number | null => {
  if (
    snapshot === undefined ||
    snapshot.activation ||
    snapshot.tailRows === 0 ||
    snapshot.newestCommitTime === null
  )
    return null;
  return snapshot.newestCommitTime > now + V3_IDLE_CHECKPOINT_MS
    ? now
    : snapshot.newestCommitTime + V3_IDLE_CHECKPOINT_MS;
};

const checkpointIsDue = (
  snapshot: Snapshot | undefined,
  now: number,
): boolean => {
  if (snapshot === undefined || snapshot.activation) return false;
  const idleAt = idleCheckpointAt(snapshot, now);
  return (
    snapshot.growthPending ||
    snapshot.tailRows >= CHECKPOINT_TAIL_ROWS ||
    snapshot.tailBytes >= CHECKPOINT_TAIL_BYTES ||
    (idleAt !== null && idleAt <= now)
  );
};

const checkpointDuty: Duty = {
  name: CHECKPOINT,
  due: ({ snapshot, now }) => checkpointIsDue(snapshot, now),
  blocked: ({ storage }) => checkpointRunning(storage),
  nextAt: ({ snapshot, now }) => {
    const idleAt = idleCheckpointAt(snapshot, now);
    return idleAt !== null && !checkpointIsDue(snapshot, now) ? idleAt : null;
  },
  run: async (context) => {
    const growthCap = Math.max(
      MINIMUM_SNAPSHOT_BUCKETS,
      context.checkpointBucketsMax,
    );
    const minimumBuckets = context.snapshot?.requestedGrowth
      ? Math.min(growthCap, context.snapshot.buckets * 2)
      : undefined;
    const result = await context.checkpoint(
      minimumBuckets === undefined ? undefined : { minimumBuckets },
    );
    const request = await readGrowthRequest(context.storage);
    const after = snapshotOf(
      context.db,
      context.seal,
      false,
      TRANSCRIPT_PAGES,
      context.bucketFillBytes,
      context.checkpointBucketsMax,
      request,
    );
    await clearSatisfiedGrowthRequest(
      context.storage,
      request,
      after,
      growthCap,
    );
    if (result.more === true) return true;
    const grew =
      after !== undefined &&
      context.snapshot !== undefined &&
      after.buckets > context.snapshot.buckets;
    return grew && after.growthPending;
  },
};

const retentionPlanOf = (db: SqlDatabase, seal: Seal, now: number) => {
  const plans = [
    tokenRetentionPlan(db, seal, now),
    approvalRetentionPlan(db, seal, now),
    browserRetentionPlan(db, seal, now),
  ];
  const next = plans.reduce<number | null>(
    (earliest, { next }) =>
      next !== null && (earliest === null || next < earliest) ? next : earliest,
    null,
  );
  return { due: plans.some(({ due }) => due.length > 0), next };
};

export function retentionNextAt(
  db: SqlDatabase,
  seal: Seal,
  now: number,
): number | null {
  return retentionPlanOf(db, seal, now).next;
}

const retentionDuty: Duty = {
  name: RETENTION,
  reportPurged: true,
  due: (context) => {
    try {
      return retentionPlanOf(context.db, context.seal, context.now).due;
    } catch {
      return true;
    }
  },
  nextAt: (context) => {
    try {
      return retentionPlanOf(context.db, context.seal, context.now).next;
    } catch {
      return null;
    }
  },
  run: ({ db, seal, now, retire }) =>
    Promise.resolve({
      more: false,
      purged: db.transaction(() => ({
        tokens: purgeExpiredTokens(db, seal, now, retire).purged,
        approvals: purgeExpiredApprovals(db, seal, now).purged,
        browser: purgeExpiredBrowserRows(db, seal, now).purged,
      })),
    }),
};

const resealDuty: Duty = {
  name: RESEAL,
  due: ({ db, storage }) =>
    hasStorageRowCipher(storage) &&
    !storageRowsResealed(storage) &&
    plaintextRowsRemain(db),
  run: ({ db, storage }) => {
    const more = resealPlaintextRows(db);
    if (!more) markStorageRowsResealed(storage);
    return Promise.resolve(more);
  },
};

const DUTIES: readonly Duty[] = [checkpointDuty, retentionDuty, resealDuty];

const bucket = (
  next: number | null,
  now: number,
): MaintenanceReport["nextIn"] => {
  if (next === null) return "none";
  const delta = Math.max(0, next - now);
  if (delta <= V3_ARM_FLOOR_MS) return "1s";
  if (delta < MINUTE_MS) return "<1m";
  if (delta < BACKOFF_CAP_MS) return "<1h";
  return "1h";
};

const persist = async (
  storage: DurableStorage,
  state: MaintenanceState,
): Promise<void> => {
  try {
    if (Object.keys(state).length === 0) await storage.delete(MAINTENANCE_KEY);
    else await storage.put(MAINTENANCE_KEY, state);
  } catch {
    return;
  }
};

export async function maintainV3(input: MaintainV3Input): Promise<{
  next: number | null;
  report: MaintenanceReport;
  state: MaintenanceState;
}> {
  const { db, seal, storage, checkpoint, now } = input;
  const state = await readState(storage, now);
  const growthRequest =
    input.image && needsBucketGrowth(input.image)
      ? { buckets: input.image.bucketUsage.length }
      : await readGrowthRequest(storage);
  const growthCap = Math.max(
    MINIMUM_SNAPSHOT_BUCKETS,
    input.checkpointBucketsMax ?? MINIMUM_SNAPSHOT_BUCKETS,
  );
  const snapshot = snapshotOf(
    db,
    seal,
    true,
    input.transcriptPages,
    input.bucketFillBytes,
    input.checkpointBucketsMax,
    growthRequest,
  );
  await clearSatisfiedGrowthRequest(
    storage,
    growthRequest,
    snapshot,
    growthCap,
  );
  const duties: Record<string, DutyReport> = {};
  let next: number | null = null;
  let dirty = false;
  const consider = (time: number): void => {
    const at = Math.max(time, now + V3_ARM_FLOOR_MS);
    next = next === null ? at : Math.min(next, at);
  };
  const reportFor = (duty: Duty, entry: DutyReport): DutyReport =>
    duty.reportPurged === true ? { purged: NO_PURGE, ...entry } : entry;
  for (const duty of DUTIES) {
    const entry = state[duty.name];
    const context: DutyContext = {
      retire: input.retire,
      db,
      seal,
      storage,
      now,
      snapshot,
      state,
      bucketFillBytes: input.bucketFillBytes ?? BUCKET_FILL_BYTES,
      checkpointBucketsMax:
        input.checkpointBucketsMax ?? MINIMUM_SNAPSHOT_BUCKETS,
    };
    const planned = duty.nextAt?.(context) ?? null;
    if (planned !== null) consider(planned);
    if (entry !== undefined && entry.until > now) {
      if (duty.due(context)) consider(entry.until);
      duties[duty.name] = reportFor(duty, {
        ran: false,
        attempts: entry.attempts,
      });
      continue;
    }
    if (!duty.due(context)) {
      duties[duty.name] = reportFor(duty, { ran: false });
      continue;
    }
    if (duty.blocked?.(context) === true) {
      consider(now + V3_ARM_FLOOR_MS);
      duties[duty.name] = reportFor(duty, { ran: false });
      continue;
    }
    try {
      const result = await duty.run({ ...context, checkpoint });
      const outcome = typeof result === "object" ? result : undefined;
      const more = result === true || outcome?.more === true;
      if (state[duty.name] !== undefined) {
        delete state[duty.name];
        dirty = true;
      }
      duties[duty.name] = reportFor(duty, {
        ran: true,
        more,
        ...(outcome?.purged === undefined ? {} : { purged: outcome.purged }),
      });
      if (more) consider(now + V3_ARM_FLOOR_MS);
    } catch (error) {
      const attempts = (state[duty.name]?.attempts ?? 0) + 1;
      const until =
        now + Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_CAP_MS);
      state[duty.name] = { attempts, until };
      dirty = true;
      duties[duty.name] = {
        ran: true,
        code: error instanceof ForgeFailure ? error.error.code : "ERROR",
        attempts,
      };
      consider(until);
    }
  }
  if (dirty) await persist(storage, state);
  const report: MaintenanceReport = {
    event: EVENT,
    tail: {
      rows: snapshot?.tailRows ?? 0,
      bytes: snapshot?.tailBytes ?? 0,
    },
    usage: snapshot?.usage ?? {},
    duties,
    nextIn: bucket(next, now),
  };
  console.log(JSON.stringify(report));
  return { next, report, state };
}

export async function checkpointArmAt(input: {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly storage: DurableStorage;
  readonly now: number;
  readonly bucketFillBytes?: number | undefined;
  readonly checkpointBucketsMax?: number | undefined;
}): Promise<number | null> {
  const state = await readState(input.storage, input.now);
  const snapshot = snapshotOf(
    input.db,
    input.seal,
    false,
    TRANSCRIPT_PAGES,
    input.bucketFillBytes,
    input.checkpointBucketsMax,
  );
  const context: DutyContext = {
    ...input,
    snapshot,
    state,
    bucketFillBytes: input.bucketFillBytes ?? BUCKET_FILL_BYTES,
    checkpointBucketsMax:
      input.checkpointBucketsMax ?? MINIMUM_SNAPSHOT_BUCKETS,
  };
  const entry = state[CHECKPOINT];
  if (entry !== undefined && entry.until > input.now) return null;
  if (checkpointDuty.blocked?.(context) === true) return null;
  const writeTime = Math.max(
    input.now,
    snapshot?.newestCommitTime ?? input.now,
  );
  if (checkpointIsDue(snapshot, writeTime)) return input.now + V3_ARM_FLOOR_MS;
  return snapshot !== undefined && !snapshot.activation && snapshot.tailRows > 0
    ? input.now + V3_IDLE_CHECKPOINT_MS
    : null;
}
