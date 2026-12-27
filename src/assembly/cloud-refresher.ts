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
export const CLOUD_REPLY_REFRESH_SAFETY_MS: number = 60_000;
export const CLOUD_REPLY_REFRESH_LONGEST_WAIT_MS: number =
  CLOUD_REPLY_REFRESH_AFTER_MS;
export const CLOUD_REPLY_REFRESH_LAST_LOOK_MS: number =
  CLOUD_REPLY_FRESH_MS - CLOUD_REPLY_REFRESH_CYCLE_MS;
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
  refreshNow(
    targets: readonly CloudReplyRefreshTarget[],
    mode?: "resync",
  ): Promise<{ refreshed: string[]; dropped: string[] }>;
  live(open: boolean): void;
  changed(issues?: readonly string[]): void;
  settle(): Promise<void>;
  stop(): void;
  run(): Promise<void>;
}

export type CloudReplyRefreshWait = (
  ms: number,
  signal?: AbortSignal,
) => Promise<void>;

export function createCloudReplyRefreshPause(wait: CloudReplyRefreshWait): {
  pause(ms: number): Promise<void>;
  end(): void;
} {
  const waiting = new Set<() => void>();
  return {
    async pause(ms) {
      const timer = new AbortController();
      let finish!: () => void;
      const ended = new Promise<void>((resolve) => {
        finish = resolve;
      });
      waiting.add(finish);
      try {
        await Promise.race([wait(ms, timer.signal), ended]);
      } finally {
        waiting.delete(finish);
        timer.abort();
      }
    },
    end() {
      for (const finish of [...waiting]) finish();
    },
  };
}

export function cloudReplyRefreshPauseMs(
  at: number,
  dueTimes: readonly number[],
): number {
  return Math.max(
    CLOUD_REPLY_REFRESH_CYCLE_MS,
    Math.min(CLOUD_REPLY_REFRESH_LONGEST_WAIT_MS, Math.min(...dueTimes) - at),
  );
}

export interface CloudReplyRefreshCapacity {
  onForcedRelease(listener: () => void): () => void;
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
  const listeners = new Set<() => void>();
  let forced = 0;
  let fetching = 0;
  const fetchWaiters: (() => void)[] = [];
  return {
    onForcedRelease(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    admitForced() {
      if (forced >= limit) return false;
      forced += 1;
      return true;
    },
    releaseForced() {
      forced = Math.max(0, forced - 1);
      for (const listener of [...listeners]) {
        listener();
        if (forced < limit) continue;
        if (listeners.delete(listener)) listeners.add(listener);
        break;
      }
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
  "hot" | "write" | "confirm" | "invalidations" | "lastRead"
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

function shownIssueNumber(row: ReplyCacheRow): string | undefined {
  let input: unknown;
  try {
    input = JSON.parse(row.input);
  } catch {
    return undefined;
  }
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return undefined;
  const id = (input as { readonly id?: unknown }).id;
  return typeof id === "string" ? issueNumber(id) : undefined;
}

function mayAffect(
  row: ReplyCacheRow,
  issues: readonly string[] | undefined,
): boolean {
  if (issues === undefined) return true;
  if (issues.some((issue) => issueNumber(issue) === undefined)) return true;
  if (row.op === "issue.show" && shownIssueNumber(row) === undefined)
    return true;
  return cloudReplyChangedTargets([row], issues).length > 0;
}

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
    const number = shownIssueNumber(row);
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
  readonly wait: CloudReplyRefreshWait;
  readonly fatal?: (error: unknown) => boolean;
  readonly capacity?: CloudReplyRefreshCapacity;
}): CloudReplyRefresher {
  const { cache, fetch, now } = options;
  const capacity = options.capacity ?? createCloudReplyRefreshCapacity();
  const keyOf = (op: string, input: string) => `${op}\0${input}`;
  const noop = (): void => {};
  const paced = createCloudReplyRefreshPause(options.wait);
  const quiet = createCloudReplyRefreshPause(options.wait);
  let chain: Promise<void> = Promise.resolve();
  type Request = { target: CloudReplyRefreshTarget; refreshed: boolean };
  const forced = new Map<string, Request>();
  const pending = new Map<string, Request>();
  let unsubscribe: (() => void) | undefined;
  let wake: (() => void) | undefined;
  const forcedActive = new Set<string>();
  const forcedSlots = new Map<string, number>();
  let forcedDrain: Promise<void> | undefined;
  let hadPendingResync = false;
  let nextForcedAt = Number.NEGATIVE_INFINITY;
  const failedHot = new Set<string>();
  let isLive = false;
  let sequence = 0;
  let changes: {
    sequence: number;
    at: number;
    issues: readonly string[] | undefined;
  }[] = [];
  const known = new Map<
    string,
    { stamp: number; fetchedAt: number; sequence: number }
  >();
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

  function markFailed(key: string): void {
    failedHot.delete(key);
    failedHot.add(key);
  }

  function changed(issues?: readonly string[]): void {
    if (!isLive) return;
    sequence += 1;
    changes.push({ sequence, at: now(), issues });
    quiet.end();
  }

  function live(open: boolean): void {
    isLive = open;
    changes = [];
    changed();
    quiet.end();
  }

  function confirmCurrent(
    rows: readonly ReplyCacheRow[],
    at: number,
  ): ReadonlySet<string> {
    const confirmed = new Set<string>();
    for (const [key, entry] of known)
      if (at - entry.stamp >= CLOUD_REPLY_FRESH_MS) known.delete(key);
    if (!isLive || stopped) return confirmed;
    changes = changes.filter(
      (change) => at - change.at < CLOUD_REPLY_REFRESH_SAFETY_MS,
    );
    for (const row of rows) {
      const age = at - row.fetchedAt;
      if (age < CLOUD_REPLY_REFRESH_AFTER_MS || age >= CLOUD_REPLY_FRESH_MS)
        continue;
      const key = keyOf(row.op, row.input);
      const entry = known.get(key);
      const own = entry?.stamp === row.fetchedAt ? entry : undefined;
      const fetchedAt = own?.fetchedAt ?? row.fetchedAt;
      if (at - fetchedAt >= CLOUD_REPLY_REFRESH_SAFETY_MS) continue;
      const outdated = changes.some(
        (change) =>
          (own === undefined
            ? change.at >= fetchedAt
            : change.sequence > own.sequence) && mayAffect(row, change.issues),
      );
      if (outdated || !cache.confirm(row.op, row.input, row.fetchedAt, at))
        continue;
      known.set(key, { stamp: at, fetchedAt, sequence });
      confirmed.add(key);
    }
    return confirmed;
  }

  async function refresh(
    row: ReplyCacheRow,
    trackFailure: boolean,
  ): Promise<boolean> {
    const key = keyOf(row.op, row.input);
    let input: unknown;
    try {
      input = JSON.parse(row.input);
    } catch {
      return false;
    }
    if (stopped) return false;
    if (
      !capacity.tryAcquireFetch() &&
      !(await capacity.acquireFetch(stopSignal))
    )
      return false;
    if (stopped) {
      capacity.releaseFetch();
      return false;
    }
    const invalidations = cache.invalidations();
    const fetchedAt = now();
    const seen = sequence;
    let result: unknown;
    try {
      result = await fetch(row, input, invalidations);
    } catch (error) {
      if (trackFailure) markFailed(key);
      throw error;
    } finally {
      capacity.releaseFetch();
    }
    if (stopped) return false;
    if (!validCloudReplyResult(row.op, result)) {
      if (trackFailure) markFailed(key);
      return false;
    }
    const written = cache.write(
      row.op,
      row.input,
      JSON.stringify(result),
      fetchedAt,
      0,
      invalidations,
    );
    if (written) {
      failedHot.delete(key);
      known.set(key, { stamp: fetchedAt, fetchedAt, sequence: seen });
    }
    return written;
  }

  function nextDueAt(hotRows: readonly ReplyCacheRow[]): number {
    const at = now();
    const stamps = new Map(
      hotRows.map((row) => [keyOf(row.op, row.input), row.fetchedAt]),
    );
    for (const [key, { stamp }] of known)
      stamps.set(key, Math.max(stamp, stamps.get(key) ?? stamp));
    const dueTimes = [...stamps.values()].flatMap((stamp) => [
      stamp + CLOUD_REPLY_REFRESH_AFTER_MS,
      stamp + CLOUD_REPLY_REFRESH_LAST_LOOK_MS,
      stamp + CLOUD_REPLY_FRESH_MS,
    ]);
    return Math.min(...dueTimes.filter((dueAt) => dueAt > at));
  }

  async function cycleOnce(
    targets: readonly CloudReplyRefreshTarget[] = [],
    requests?: ReadonlyMap<string, Request>,
  ): Promise<number> {
    const at = now();
    const forcedKeys = new Set(
      targets.map((target) => keyOf(target.op, target.input)),
    );
    const hotRows = cache.hot(
      at - CLOUD_REPLY_REFRESH_HOT_WINDOW_MS,
      CLOUD_REPLY_REFRESH_HOT_LIMIT,
      CLOUD_REPLY_CACHED_READS,
    );
    const confirmed = confirmCurrent(hotRows, at);
    const hotKeys = new Set(hotRows.map((row) => keyOf(row.op, row.input)));
    for (const key of failedHot) {
      if (!hotKeys.has(key)) failedHot.delete(key);
    }
    const rows = [
      ...targets.map((target) => ({
        op: target.op,
        input: target.input,
        result: "",
        fetchedAt: 0,
        readAt: at,
      })),
      ...hotRows.filter((row) => !failedHot.has(keyOf(row.op, row.input))),
      ...[...failedHot].flatMap((key) =>
        hotRows.filter((row) => keyOf(row.op, row.input) === key),
      ),
    ];
    const seen = new Set<string>();
    let requested = 0;
    let unfinished = false;
    for (const row of rows) {
      const key = keyOf(row.op, row.input);
      if (seen.has(key) || !CLOUD_REPLY_CACHED_READS.includes(row.op)) continue;
      seen.add(key);
      if (
        !forcedKeys.has(key) &&
        (confirmed.has(key) ||
          at - row.fetchedAt < CLOUD_REPLY_REFRESH_AFTER_MS)
      )
        continue;
      if (requested >= CLOUD_REPLY_REFRESH_REQUESTS_PER_CYCLE) {
        unfinished = true;
        continue;
      }
      requested += 1;
      const request = requests?.get(key);
      const refreshed = await refresh(row, hotKeys.has(key));
      if (request) request.refreshed = refreshed;
      if (!refreshed) unfinished = true;
    }
    return unfinished ? now() : nextDueAt(hotRows);
  }

  function enqueueCycle<T>(operation: () => Promise<T>): Promise<T> {
    const run = chain.then(operation);
    chain = run.then(noop, noop);
    return run;
  }

  async function cycle(
    targets: readonly CloudReplyRefreshTarget[] = [],
  ): Promise<void> {
    await enqueueCycle(() => cycleOnce(targets));
  }

  function admit(key: string, request: Request): boolean {
    if (
      !forcedActive.has(key) &&
      new Set([...forced.keys(), ...forcedActive]).size >=
        CLOUD_REPLY_REFRESH_HOT_LIMIT
    )
      return false;
    if (!capacity.admitForced()) return false;
    forcedSlots.set(key, (forcedSlots.get(key) ?? 0) + 1);
    forced.set(key, request);
    return true;
  }

  function promote(): void {
    if (stopped) return;
    for (const [key, request] of pending) {
      if (!admit(key, request)) break;
      pending.delete(key);
      wake?.();
    }
    if (!pending.size) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  }

  function takeForced(): Map<string, Request> {
    const batch = new Map<string, Request>();
    for (const [key, request] of forced) {
      forced.delete(key);
      forcedActive.add(key);
      batch.set(key, request);
      if (batch.size >= CLOUD_REPLY_REFRESH_REQUESTS_PER_CYCLE) break;
    }
    return batch;
  }

  async function waitForcedTurn(): Promise<void> {
    const at = now();
    if (at < nextForcedAt && !stopped) await paced.pause(nextForcedAt - at);
    nextForcedAt = Math.max(now(), nextForcedAt) + CLOUD_REPLY_REFRESH_CYCLE_MS;
  }

  async function drainForced(): Promise<void> {
    try {
      for (;;) {
        if (stopped) return;
        if (!forced.size) {
          if (!pending.size) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        await enqueueCycle(async () => {
          await waitForcedTurn();
          if (stopped) return;
          const batch = takeForced();
          try {
            await cycleOnce(
              [...batch.values()].map((request) => request.target),
              batch,
            );
          } finally {
            for (const key of batch.keys()) {
              forcedActive.delete(key);
              releaseForcedSlot(key);
            }
          }
        });
      }
    } catch (error) {
      if (!hadPendingResync) throw error;
    } finally {
      hadPendingResync = false;
      unsubscribe?.();
      unsubscribe = undefined;
      pending.clear();
      for (const key of forced.keys()) releaseForcedSlot(key);
      forced.clear();
      forcedDrain = undefined;
    }
  }

  async function refreshNow(
    targets: readonly CloudReplyRefreshTarget[],
    mode?: "resync",
  ) {
    const requests = new Map<string, Request>();
    let admittedFromBatch = false;
    for (const target of targets) {
      const key = keyOf(target.op, target.input);
      if (requests.has(key)) continue;
      const waiting = pending.get(key);
      if (waiting && mode === "resync") hadPendingResync = true;
      const existing = forced.get(key) ?? waiting;
      const request = existing ?? { target, refreshed: false };
      requests.set(key, request);
      if (existing || stopped || !CLOUD_REPLY_CACHED_READS.includes(target.op))
        continue;
      if (admit(key, request)) {
        admittedFromBatch = true;
        continue;
      }
      if (mode === "resync") hadPendingResync = true;
      else if (
        admittedFromBatch ||
        forcedSlots.size + pending.size >= CLOUD_REPLY_REFRESH_HOT_LIMIT
      )
        continue;
      pending.set(key, request);
      unsubscribe ??= capacity.onForcedRelease(promote);
    }
    if (forced.size) wake?.();
    if (forced.size || pending.size) forcedDrain ??= drainForced();
    await forcedDrain;
    const refreshed: string[] = [];
    const dropped: string[] = [];
    for (const [key, request] of requests)
      (request.refreshed ? refreshed : dropped).push(key);
    return { refreshed, dropped };
  }

  async function settle(): Promise<void> {
    await (forcedDrain ?? chain).then(noop, noop);
    await chain;
  }

  async function waitForNextCycle(
    dueAt: number,
    lastRead: number,
  ): Promise<void> {
    if (stopped) return;
    const at = now();
    const changedAt = changes.at(-1)?.at ?? Number.NEGATIVE_INFINITY;
    const settled = at - changedAt >= CLOUD_REPLY_REFRESH_AFTER_MS;
    const ms =
      isLive && settled
        ? cloudReplyRefreshPauseMs(at, [
            dueAt,
            lastRead + CLOUD_REPLY_REFRESH_IDLE_MS,
          ])
        : CLOUD_REPLY_REFRESH_CYCLE_MS;
    if (ms <= CLOUD_REPLY_REFRESH_CYCLE_MS) return paced.pause(ms);
    await quiet.pause(ms);
    const left = at + ms - now();
    if (!stopped && left > 0)
      await paced.pause(Math.min(left, CLOUD_REPLY_REFRESH_CYCLE_MS));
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
      let dueAt: number;
      try {
        dueAt = await enqueueCycle(() => cycleOnce());
      } catch (error) {
        if (options.fatal?.(error) === true) throw error;
        if (!stopped) await paced.pause(CLOUD_REPLY_REFRESH_FAILURE_BACKOFF_MS);
        continue;
      }
      await waitForNextCycle(dueAt, lastRead);
    }
  }

  function stop(): void {
    stopped = true;
    signalStop();
    quiet.end();
    paced.end();
    wake?.();
  }

  return { cycle, refreshNow, live, changed, settle, stop, run };
}
