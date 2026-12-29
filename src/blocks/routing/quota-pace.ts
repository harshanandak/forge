export const QUOTA_SNAPSHOT_SCHEMA_VERSION = "forge.quota-snapshot/1" as const;
export const QUOTA_SNAPSHOT_MAX_POOLS: number = 256;
export const QUOTA_POOL_KEY_MAX_LENGTH: number = 256;
export const QUOTA_SNAPSHOT_STALE_MS: number = 6 * 60 * 60 * 1000;
export const QUOTA_SURPLUS_RESET_WITHIN_MS: number = 24 * 60 * 60 * 1000;
export const QUOTA_EXHAUSTED_USED_PCT: number = 95;
export const QUOTA_HOT_USED_PCT: number = 75;
export const QUOTA_SURPLUS_USED_PCT: number = 75;
export const QUOTA_HOT_WINDOW_ELAPSED_PCT: number = 70;
export const QUOTA_HOT_PACE_RATIO: number = 1.15;
export const QUOTA_SURPLUS_PACE_RATIO: number = 0.8;

export type QuotaPool = {
  readonly usedPct?: number;
  readonly windowElapsedPct?: number;
  readonly resetsAt?: string;
  readonly cooldownUntil?: string;
  readonly observedAt?: string;
};

export type QuotaSnapshot = {
  readonly schemaVersion: typeof QUOTA_SNAPSHOT_SCHEMA_VERSION;
  readonly observedAt: string;
  readonly pools: Readonly<Record<string, QuotaPool>>;
};

export type PoolTarget = {
  readonly provider: string;
  readonly model: string;
  readonly pool?: string;
};

export type PoolState = "exhausted" | "hot" | "surplus" | "normal" | "unknown";

export type PoolClassification = {
  readonly state: PoolState;
  readonly paceRatio?: number;
  readonly restoreAt?: string;
};

export type SnapshotParse = {
  readonly snapshot?: QuotaSnapshot;
  readonly warning?: string;
};

export type PaceSize = "small" | "normal" | "hard";
export type PaceAction = "kept" | "promoted" | "demoted" | "excluded";

export type PaceCandidate = PoolTarget & {
  readonly state: PoolState;
  readonly paceRatio?: number;
  readonly usedPct?: number;
  readonly windowElapsedPct?: number;
  readonly restoreAt?: string;
  readonly action: PaceAction;
};

export type PacedChain<T extends PoolTarget> = {
  readonly chain: T[];
  readonly candidates: PaceCandidate[];
  readonly retryAt?: string;
};

const SNAPSHOT_FIELDS = new Set(["schemaVersion", "observedAt", "pools"]);
const POOL_FIELDS = new Set([
  "usedPct",
  "windowElapsedPct",
  "resetsAt",
  "cooldownUntil",
  "observedAt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPct(value: unknown): boolean {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  );
}

const RFC3339_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    RFC3339_DATE_TIME.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function parseTime(value: string | undefined): number {
  return value !== undefined && RFC3339_DATE_TIME.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

export function parseQuotaSnapshot(value: unknown): SnapshotParse {
  const invalid = (reason: string): SnapshotParse => ({
    warning: `quota snapshot ignored: ${reason}`,
  });
  if (!isRecord(value)) return invalid("not an object");
  for (const key of Object.keys(value))
    if (!SNAPSHOT_FIELDS.has(key)) return invalid(`unknown field ${key}`);
  if (value.schemaVersion !== QUOTA_SNAPSHOT_SCHEMA_VERSION)
    return invalid("schemaVersion is not forge.quota-snapshot/1");
  if (!isTimestamp(value.observedAt))
    return invalid("observedAt is not a timestamp");
  if (!isRecord(value.pools)) return invalid("pools is not an object");
  const keys = Object.keys(value.pools);
  if (keys.length > QUOTA_SNAPSHOT_MAX_POOLS)
    return invalid(`more than ${QUOTA_SNAPSHOT_MAX_POOLS} pools`);
  for (const key of keys) {
    if (key.length === 0 || key.length > QUOTA_POOL_KEY_MAX_LENGTH)
      return invalid("pool key length out of range");
    const pool = value.pools[key];
    if (!isRecord(pool)) return invalid(`pool ${key} is not an object`);
    for (const field of Object.keys(pool))
      if (!POOL_FIELDS.has(field))
        return invalid(`pool ${key} has unknown field ${field}`);
    if ("usedPct" in pool && !isPct(pool.usedPct))
      return invalid(`pool ${key} usedPct out of range`);
    if ("windowElapsedPct" in pool && !isPct(pool.windowElapsedPct))
      return invalid(`pool ${key} windowElapsedPct out of range`);
    if ("resetsAt" in pool && !isTimestamp(pool.resetsAt))
      return invalid(`pool ${key} resetsAt is not a timestamp`);
    if ("cooldownUntil" in pool && !isTimestamp(pool.cooldownUntil))
      return invalid(`pool ${key} cooldownUntil is not a timestamp`);
    if ("observedAt" in pool && !isTimestamp(pool.observedAt))
      return invalid(`pool ${key} observedAt is not a timestamp`);
  }
  return { snapshot: value as unknown as QuotaSnapshot };
}

export function poolKeyFor(
  target: PoolTarget,
  snapshot: QuotaSnapshot,
): string | undefined {
  for (const key of [
    target.pool,
    `${target.provider}/${target.model}`,
    target.provider,
  ])
    if (key !== undefined && Object.hasOwn(snapshot.pools, key)) return key;
  return undefined;
}

function paceOf(pool: QuotaPool): number | undefined {
  const { usedPct, windowElapsedPct } = pool;
  return usedPct !== undefined &&
    windowElapsedPct !== undefined &&
    windowElapsedPct > 0
    ? usedPct / windowElapsedPct
    : undefined;
}

export function classifyPool(
  entry: QuotaPool | undefined,
  now: number,
  snapshotObservedAt?: string,
): PoolClassification {
  if (!entry) return { state: "unknown" };
  const reset = parseTime(entry.resetsAt);
  const cooldown = parseTime(entry.cooldownUntil);
  const observed = parseTime(entry.observedAt ?? snapshotObservedAt);
  const usageIgnored =
    (Number.isFinite(reset) && reset <= now) ||
    (Number.isFinite(observed) && now - observed > QUOTA_SNAPSHOT_STALE_MS);
  const usedPct = usageIgnored ? undefined : entry.usedPct;
  const pace = usedPct === undefined ? undefined : paceOf(entry);
  const paceRatio = pace === undefined ? {} : { paceRatio: pace };
  const cooldownLive = entry.cooldownUntil !== undefined && cooldown > now;
  const usageExhausted =
    usedPct !== undefined && usedPct >= QUOTA_EXHAUSTED_USED_PCT;
  if (cooldownLive || usageExhausted) {
    let restoreAt: string | undefined;
    let latest = 0;
    if (cooldownLive) {
      latest = cooldown;
      restoreAt = entry.cooldownUntil;
    }
    if (usageExhausted && entry.resetsAt !== undefined && reset > latest)
      restoreAt = entry.resetsAt;
    return {
      state: "exhausted",
      ...(restoreAt !== undefined ? { restoreAt } : {}),
      ...paceRatio,
    };
  }
  if (usedPct === undefined) return { state: "unknown" };
  if (
    (pace !== undefined && pace > QUOTA_HOT_PACE_RATIO) ||
    (usedPct > QUOTA_HOT_USED_PCT &&
      entry.windowElapsedPct !== undefined &&
      entry.windowElapsedPct < QUOTA_HOT_WINDOW_ELAPSED_PCT)
  )
    return { state: "hot", ...paceRatio };
  if (
    (pace !== undefined && pace < QUOTA_SURPLUS_PACE_RATIO) ||
    (Number.isFinite(reset) &&
      reset - now < QUOTA_SURPLUS_RESET_WITHIN_MS &&
      usedPct < QUOTA_SURPLUS_USED_PCT)
  )
    return { state: "surplus", ...paceRatio };
  return { state: "normal", ...paceRatio };
}

export function paceChain<T extends PoolTarget>(
  chain: readonly T[],
  snapshot: QuotaSnapshot | undefined,
  options: { readonly size: PaceSize; readonly now: number },
): PacedChain<T> {
  const rows = chain.map((target, index) => {
    const key = snapshot ? poolKeyFor(target, snapshot) : undefined;
    const entry = key === undefined ? undefined : snapshot?.pools[key];
    const classification = snapshot
      ? classifyPool(entry, options.now, snapshot.observedAt)
      : ({ state: "unknown" } as const);
    return { target, index, entry, classification };
  });
  const rank = (state: PoolState): number =>
    state === "surplus"
      ? 0
      : options.size === "hard"
        ? 1
        : state === "normal"
          ? 1
          : state === "unknown"
            ? 2
            : 3;
  const kept = rows
    .filter((row) => row.classification.state !== "exhausted")
    .toSorted(
      (a, b) => rank(a.classification.state) - rank(b.classification.state),
    );
  let retryAt: string | undefined;
  if (rows.length > 0 && kept.length === 0) {
    let earliest = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const at = parseTime(row.classification.restoreAt);
      if (Number.isFinite(at) && at < earliest) {
        earliest = at;
        retryAt = row.classification.restoreAt;
      }
    }
  }
  const candidates: PaceCandidate[] = rows.map((row) => {
    const position = kept.indexOf(row);
    const action: PaceAction =
      row.classification.state === "exhausted"
        ? "excluded"
        : position < row.index
          ? "promoted"
          : position > row.index
            ? "demoted"
            : "kept";
    return {
      provider: row.target.provider,
      model: row.target.model,
      ...(row.target.pool !== undefined ? { pool: row.target.pool } : {}),
      state: row.classification.state,
      ...(row.classification.paceRatio !== undefined
        ? { paceRatio: row.classification.paceRatio }
        : {}),
      ...(row.entry?.usedPct !== undefined
        ? { usedPct: row.entry.usedPct }
        : {}),
      ...(row.entry?.windowElapsedPct !== undefined
        ? { windowElapsedPct: row.entry.windowElapsedPct }
        : {}),
      ...(row.classification.restoreAt !== undefined
        ? { restoreAt: row.classification.restoreAt }
        : {}),
      action,
    };
  });
  return {
    chain: kept.map((row) => row.target),
    candidates,
    ...(retryAt !== undefined ? { retryAt } : {}),
  };
}
