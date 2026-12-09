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
  run(): Promise<void>;
}

type RefreshCache = Pick<
  ReplyCache,
  "hot" | "write" | "invalidations" | "lastRead"
>;

export function validCloudReplyResult(op: string, value: unknown): boolean {
  if (op === "issue.show") return validateTrackerItem(value).ok;
  if (op === "issue.list" || op === "issue.ready" || op === "issue.blocked")
    return validateListItemsOutput(value).ok;
  return false;
}

export function createCloudReplyRefresher(options: {
  readonly cache: RefreshCache;
  readonly fetch: CloudReplyRefreshFetch;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
  readonly fatal?: (error: unknown) => boolean;
}): CloudReplyRefresher {
  const { cache, fetch, now } = options;
  const keyOf = (op: string, input: string) => `${op}\0${input}`;

  async function refresh(row: ReplyCacheRow): Promise<void> {
    let input: unknown;
    try {
      input = JSON.parse(row.input);
    } catch {
      return;
    }
    const invalidations = cache.invalidations();
    const fetchedAt = now();
    const result = await fetch(row, input, invalidations);
    if (!validCloudReplyResult(row.op, result)) return;
    cache.write(
      row.op,
      row.input,
      JSON.stringify(result),
      fetchedAt,
      0,
      invalidations,
    );
  }

  async function cycle(
    targets: readonly CloudReplyRefreshTarget[] = [],
  ): Promise<void> {
    const at = now();
    const forced = new Set(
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
      if (!forced.has(key) && at - row.fetchedAt < CLOUD_REPLY_REFRESH_AFTER_MS)
        continue;
      requested += 1;
      await refresh(row);
    }
  }

  async function run(): Promise<void> {
    for (;;) {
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

  return { cycle, refreshNow: cycle, run };
}
