import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { DurableStorage } from "./store.ts";
import type { Seal } from "./v3-seal.ts";
import { COMMITS, PAGE_BYTES, TAIL_ROWS, readSealedRoot } from "./v3-store.ts";

export const MAINTENANCE_KEY = "v3.maintenance";
export const V3_ARM_FLOOR_MS = 1_000;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_CAP_MS = 3_600_000;
export const CHECKPOINT_TAIL_ROWS = 256;
export const CHECKPOINT_TAIL_BYTES = PAGE_BYTES;
export const CHECKPOINT_TURN_ROWS = 12;
const CHECKPOINT = "checkpoint";
const RAW_TAIL_LIMIT = 1_024 * 1_024;
const EVENT = "forge.v3.maintenance";
const MINUTE_MS = 60_000;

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

interface Snapshot {
  readonly activation: boolean;
  readonly tailRows: number;
  readonly tailBytes: number;
  readonly usage: Record<string, readonly [number, number]>;
}

interface DutyContext {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly storage: DurableStorage;
  readonly now: number;
  readonly snapshot: Snapshot | undefined;
  readonly state: MaintenanceState;
}

interface RunContext extends DutyContext {
  readonly checkpoint: () => Promise<{ more: boolean }>;
}

interface Duty {
  readonly name: string;
  readonly due: (context: DutyContext) => boolean;
  readonly blocked?: (context: DutyContext) => boolean;
  readonly run: (context: RunContext) => Promise<boolean>;
}

type DutyReport = {
  ran: boolean;
  more?: boolean;
  code?: string;
  attempts?: number;
};

export interface MaintenanceReport {
  readonly event: string;
  readonly tail: { readonly rows: number; readonly bytes: number };
  readonly usage: Record<string, readonly [number, number]>;
  readonly duties: Record<string, DutyReport>;
  readonly nextIn: "1s" | "<1m" | "<1h" | "1h" | "none";
}

export interface MaintainV3Input {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly storage: DurableStorage;
  readonly checkpoint: () => Promise<{ more: boolean }>;
  readonly now: number;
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

const snapshotOf = (db: SqlDatabase, seal: Seal): Snapshot | undefined => {
  try {
    const { root } = readSealedRoot(db, seal);
    const row = db.get(
      `SELECT count(*) AS rows, total(length(CAST(body AS BLOB))) AS bytes FROM ${COMMITS} WHERE sequence>?`,
      [root.coveredHead],
    );
    const tailRows = Number(row?.rows ?? 0);
    const tailBytes = Number(row?.bytes ?? 0);
    if (!Number.isSafeInteger(tailRows) || !Number.isSafeInteger(tailBytes))
      return undefined;
    return {
      activation: root.activationDigest !== undefined,
      tailRows,
      tailBytes,
      usage: {
        transcript: [root.bytes.transcript ?? 0, PAGE_BYTES],
        snapshot: [root.bytes.snapshot ?? 0, PAGE_BYTES],
        directory: [root.bytes.directory ?? 0, PAGE_BYTES],
        rows: [tailRows, TAIL_ROWS],
        raw: [tailBytes, RAW_TAIL_LIMIT],
      },
    };
  } catch {
    return undefined;
  }
};

const checkpointDuty: Duty = {
  name: CHECKPOINT,
  due: ({ snapshot }) =>
    snapshot !== undefined &&
    !snapshot.activation &&
    (snapshot.tailRows >= CHECKPOINT_TAIL_ROWS ||
      snapshot.tailBytes >= CHECKPOINT_TAIL_BYTES),
  blocked: ({ storage }) => checkpointRunning(storage),
  run: async ({ checkpoint }) => (await checkpoint()).more === true,
};

const DUTIES: readonly Duty[] = [checkpointDuty];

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
  const snapshot = snapshotOf(db, seal);
  const duties: Record<string, DutyReport> = {};
  let next: number | null = null;
  let dirty = false;
  const consider = (time: number): void => {
    const at = Math.max(time, now + V3_ARM_FLOOR_MS);
    next = next === null ? at : Math.min(next, at);
  };
  for (const duty of DUTIES) {
    const entry = state[duty.name];
    const context: DutyContext = { db, seal, storage, now, snapshot, state };
    if (entry !== undefined && entry.until > now) {
      if (duty.due(context)) consider(entry.until);
      duties[duty.name] = { ran: false, attempts: entry.attempts };
      continue;
    }
    if (!duty.due(context)) {
      duties[duty.name] = { ran: false };
      continue;
    }
    if (duty.blocked?.(context) === true) {
      consider(now + V3_ARM_FLOOR_MS);
      duties[duty.name] = { ran: false };
      continue;
    }
    try {
      const more = await duty.run({ ...context, checkpoint });
      if (state[duty.name] !== undefined) {
        delete state[duty.name];
        dirty = true;
      }
      duties[duty.name] = { ran: true, more };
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

export async function checkpointDue(input: {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly storage: DurableStorage;
  readonly now: number;
}): Promise<boolean> {
  const state = await readState(input.storage, input.now);
  const snapshot = snapshotOf(input.db, input.seal);
  const context: DutyContext = { ...input, snapshot, state };
  const entry = state[CHECKPOINT];
  if (entry !== undefined && entry.until > input.now) return false;
  return (
    checkpointDuty.due(context) && checkpointDuty.blocked?.(context) !== true
  );
}
