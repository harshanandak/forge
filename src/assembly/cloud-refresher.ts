import type { ReplyCache, ReplyCacheRow } from "../ports/reply-cache.ts";
import {
  validateListItemsOutput,
  validateTrackerItem,
} from "../generated/validators.ts";
import {
  CLOUD_REPLY_CACHED_READS,
  CLOUD_REPLY_FRESH_MS,
} from "./cloud-reply-reads.ts";

export const CLOUD_REPLY_REFRESH_DIVISOR: number = 2;
export const CLOUD_REPLY_REFRESH_AFTER_MS: number =
  CLOUD_REPLY_FRESH_MS / CLOUD_REPLY_REFRESH_DIVISOR;
export const CLOUD_REPLY_REFRESH_CYCLE_MS: number = 250;
export const CLOUD_REPLY_REFRESH_HOT_WINDOW_MS: number = CLOUD_REPLY_FRESH_MS;
export const CLOUD_REPLY_REFRESH_HOT_LIMIT: number = 4;
export const CLOUD_REPLY_REFRESH_REQUESTS_PER_CYCLE: number = 1;
export const CLOUD_REPLY_REFRESH_IDLE_MS: number = 30_000;
export const CLOUD_REPLY_REFRESH_FAILURE_BACKOFF_MS: number = 2_000;
export const CLOUD_REPLY_REFRESH_ACTOR: string = "cloud-reply-refresher";

export interface CloudReplyRefreshTarget {
  readonly op: string;
  readonly input: string;
}
export type CloudReplyRefreshFetch = (
  row: ReplyCacheRow,
  input: unknown,
  invalidations: number,
) => Promise<unknown>;
export interface CloudReplyRefresher {
  cycle(targets?: readonly CloudReplyRefreshTarget[]): Promise<void>;
  refreshNow(targets: readonly CloudReplyRefreshTarget[]): Promise<void>;
  settle(): Promise<void>;
  stop(): void;
  run(): Promise<void>;
}

export interface CloudReplyRefreshCapacity {
  admitForced(): boolean;
  releaseForced(): void;
  tryAcquireFetch(): boolean;
  acquireFetch(stop?: Promise<void>): Promise<boolean>;
  releaseFetch(): void;
}

export function createCloudReplyRefreshCapacity(
  limit: number = CLOUD_REPLY_REFRESH_HOT_LIMIT,
): CloudReplyRefreshCapacity {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error("Cloud reply refresh capacity limit is invalid");
  let forced = 0;
  let fetching = 0;
  const fetchWaiters: (() => void)[] = [];
  return {
    admitForced() {
      if (forced >= limit) return false;
      forced += 1;
      return true;
    },
    releaseForced() {
      forced = Math.max(0, forced - 1);
    },
    tryAcquireFetch() {
      if (fetching >= limit) return false;
      fetching += 1;
      return true;
    },
    acquireFetch(stop) {
      if (this.tryAcquireFetch()) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const grant = (): void => resolve(true);
        fetchWaiters.push(grant);
        void stop?.then(() => {
          const index = fetchWaiters.indexOf(grant);
          if (index < 0) return;
          fetchWaiters.splice(index, 1);
          resolve(false);
        });
      });
    },
    releaseFetch() {
      const next = fetchWaiters.shift();
      if (next !== undefined) {
        next();
        return;
      }
      fetching = Math.max(0, fetching - 1);
    },
  };
}

type RefreshCache = Pick<
  ReplyCache,
  "hot" | "write" | "invalidations" | "lastRead"
>;

const LIST_REFRESH_READS: ReadonlySet<string> = new Set([
  "issue.list",
  "issue.ready",
  "issue.blocked",
]);

export function validCloudReplyResult(op: string, value: unknown): boolean {
  if (op === "issue.show") return validateTrackerItem(value).ok;
  if (op === "issue.list" || op === "issue.ready" || op === "issue.blocked")
    return validateListItemsOutput(value).ok;
  return false;
}

const issueNumber = (id: string): string | undefined =>
  /^(?:[a-z0-9]+-)*(\d+)$/i.exec(id)?.[1];

export function cloudReplyChangedTargets(
  rows: readonly ReplyCacheRow[],
  issues: readonly string[],
): CloudReplyRefreshTarget[] {
  const changed = new Set(
    issues
      .map((issue) => issueNumber(issue))
      .filter((number) => number !== undefined),
  );
  if (changed.size === 0) return [];
  const targets: CloudReplyRefreshTarget[] = [];
  const seen = new Set<string>();
  const push = (row: ReplyCacheRow) => {
    const key = `${row.op}\0${row.input}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ op: row.op, input: row.input });
  };
  for (const row of rows) {
    if (LIST_REFRESH_READS.has(row.op)) {
      push(row);
      continue;
    }
    if (row.op !== "issue.show") continue;
    let input: unknown;
    try {
      input = JSON.parse(row.input);
    } catch {
      continue;
    }
    if (typeof input !== "object" || input === null || Array.isArray(input))
      continue;
    const id = (input as { readonly id?: unknown }).id;
    const number = typeof id === "string" ? issueNumber(id) : undefined;
    if (number !== undefined && changed.has(number)) push(row);
  }
  return targets;
}

export function cloudReplyResyncTargets(
  rows: readonly ReplyCacheRow[],
): CloudReplyRefreshTarget[] {
  const targets: CloudReplyRefreshTarget[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!CLOUD_REPLY_CACHED_READS.includes(row.op)) continue;
    const key = `${row.op}\0${row.input}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ op: row.op, input: row.input });
  }
  return targets;
}

export function createCloudReplyRefresher(options: {
  readonly cache: RefreshCache;
  readonly fetch: CloudReplyRefreshFetch;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
  readonly fatal?: (error: unknown) => boolean;
  readonly capacity?: CloudReplyRefreshCapacity;
}): CloudReplyRefresher {
  const { cache, fetch, now } = options;
  const capacity = options.capacity ?? createCloudReplyRefreshCapacity();
  const keyOf = (op: string, input: string) => `${op}\0${input}`;
  const noop = (): void => {};
  let chain: Promise<void> = Promise.resolve();
  const forced = new Map<string, CloudReplyRefreshTarget>();
  const forcedActive = new Set<string>();
  const forcedSlots = new Map<string, number>();
  let forcedDrain: Promise<void> | undefined;
  let nextForcedAt = Number.NEGATIVE_INFINITY;
  let stopped = false;
  let signalStop!: () => void;
  const stopSignal = new Promise<void>((resolve) => {
    signalStop = resolve;
  });

  function releaseForcedSlot(key: string): void {
    const slots = forcedSlots.get(key) ?? 0;
    if (slots <= 1) forcedSlots.delete(key);
    else forcedSlots.set(key, slots - 1);
    if (slots > 0) capacity.releaseForced();
  }

  async function refresh(row: ReplyCacheRow): Promise<void> {
    let input: unknown;
    try {
      input = JSON.parse(row.input);
    } catch {
      return;
    }
    if (stopped) return;
    if (
      !capacity.tryAcquireFetch() &&
      !(await capacity.acquireFetch(stopSignal))
    )
      return;
    if (stopped) {
      capacity.releaseFetch();
      return;
    }
    const invalidations = cache.invalidations();
    const fetchedAt = now();
    let result: unknown;
    try {
      result = await fetch(row, input, invalidations);
    } finally {
      capacity.releaseFetch();
    }
    if (stopped || !validCloudReplyResult(row.op, result)) return;
    cache.write(
      row.op,
      row.input,
      JSON.stringify(result),
      fetchedAt,
      0,
      invalidations,
    );
  }

  async function cycleOnce(
    targets: readonly CloudReplyRefreshTarget[] = [],
  ): Promise<void> {
    const at = now();
    const forcedKeys = new Set(
      targets.map((target) => keyOf(target.op, target.input)),
    );
    const rows = [
      ...targets.map((target) => ({
        op: target.op,
        input: target.input,
        result: "",
        fetchedAt: 0,
        readAt: at,
      })),
      ...cache.hot(
        at - CLOUD_REPLY_REFRESH_HOT_WINDOW_MS,
        CLOUD_REPLY_REFRESH_HOT_LIMIT,
        CLOUD_REPLY_CACHED_READS,
      ),
    ];
    const seen = new Set<string>();
    let requested = 0;
    for (const row of rows) {
      const key = keyOf(row.op, row.input);
      if (seen.has(key) || !CLOUD_REPLY_CACHED_READS.includes(row.op)) continue;
      seen.add(key);
      if (requested >= CLOUD_REPLY_REFRESH_REQUESTS_PER_CYCLE) continue;
      if (
        !forcedKeys.has(key) &&
        at - row.fetchedAt < CLOUD_REPLY_REFRESH_AFTER_MS
      )
        continue;
      requested += 1;
      await refresh(row);
    }
  }

  function enqueueCycle(operation: () => Promise<void>): Promise<void> {
    const run = chain.then(operation);
    chain = run.then(noop, noop);
    return run;
  }

  function cycle(
    targets: readonly CloudReplyRefreshTarget[] = [],
  ): Promise<void> {
    return enqueueCycle(() => cycleOnce(targets));
  }

  function queueForced(target: CloudReplyRefreshTarget): void {
    if (stopped || !CLOUD_REPLY_CACHED_READS.includes(target.op)) return;
    const key = keyOf(target.op, target.input);
    if (forced.has(key)) {
      forced.set(key, target);
      return;
    }
    const queuedOrActive = new Set([...forced.keys(), ...forcedActive.keys()]);
    if (
      !queuedOrActive.has(key) &&
      queuedOrActive.size >= CLOUD_REPLY_REFRESH_HOT_LIMIT
    )
      return;
    if (!capacity.admitForced()) return;
    forcedSlots.set(key, (forcedSlots.get(key) ?? 0) + 1);
    forced.set(key, target);
  }

  function takeForced(): {
    readonly keys: readonly string[];
    readonly targets: readonly CloudReplyRefreshTarget[];
  } {
    const keys: string[] = [];
    const targets: CloudReplyRefreshTarget[] = [];
    for (const [key, target] of forced) {
      forced.delete(key);
      forcedActive.add(key);
      keys.push(key);
      targets.push(target);
      if (targets.length >= CLOUD_REPLY_REFRESH_REQUESTS_PER_CYCLE) break;
    }
    return { keys, targets };
  }

  async function waitForcedTurn(): Promise<void> {
    const at = now();
    if (at < nextForcedAt) await options.wait(nextForcedAt - at);
    nextForcedAt = Math.max(now(), nextForcedAt) + CLOUD_REPLY_REFRESH_CYCLE_MS;
  }

  async function drainForced(): Promise<void> {
    try {
      for (;;) {
        if (forced.size === 0 || stopped) return;
        await enqueueCycle(async () => {
          await waitForcedTurn();
          if (stopped) return;
          const batch = takeForced();
          try {
            await cycleOnce(batch.targets);
          } finally {
            for (const key of batch.keys) {
              forcedActive.delete(key);
              releaseForcedSlot(key);
            }
          }
        });
      }
    } finally {
      for (const key of forced.keys()) releaseForcedSlot(key);
      forced.clear();
      forcedDrain = undefined;
    }
  }

  function refreshNow(
    targets: readonly CloudReplyRefreshTarget[],
  ): Promise<void> {
    for (const target of targets) queueForced(target);
    if (forcedDrain === undefined) {
      if (forced.size === 0) return Promise.resolve();
      forcedDrain = drainForced();
    }
    return forcedDrain;
  }

  async function settle(): Promise<void> {
    await (forcedDrain ?? chain).then(noop, noop);
    await chain;
  }

  async function run(): Promise<void> {
    for (;;) {
      if (stopped) return;
      const lastRead = cache.lastRead();
      const idleFor = now() - lastRead;
      if (
        lastRead === 0 ||
        idleFor < 0 ||
        idleFor >= CLOUD_REPLY_REFRESH_IDLE_MS
      )
        return;
      try {
        await cycle();
      } catch (error) {
        if (options.fatal?.(error) === true) throw error;
        await options.wait(CLOUD_REPLY_REFRESH_FAILURE_BACKOFF_MS);
        continue;
      }
      await options.wait(CLOUD_REPLY_REFRESH_CYCLE_MS);
    }
  }

  function stop(): void {
    stopped = true;
    signalStop();
  }

  return { cycle, refreshNow, settle, stop, run };
}
