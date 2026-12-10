import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { createCloudHttp, type CloudFetch } from "../adapters/http/index.ts";
import {
  validateProject,
  validateStoredOrigin,
} from "../adapters/http/origin.ts";
import { createNodeSyncSocketFactory } from "../adapters/http/sync-socket.ts";
import { lockDirectory } from "../adapters/fs/clone-files.ts";
import {
  openReplyCache,
  replyCacheOriginRefresherLockPath,
  replyCacheRefresherLockPath,
} from "../adapters/store-sqlite/reply-cache.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { SyncSocketFactoryPort } from "../ports/sync-socket.ts";
import type { ReplyCache, ReplyCacheKey } from "../ports/reply-cache.ts";
import { credentialStore, openCloudFiles } from "./cloud-profile.ts";
import {
  createCloudLeaseClient,
  requireCredential,
} from "./cloud-state-client.ts";
import { cloudReplyCacheSecurity } from "./cloud-replica.ts";
import { CLOUD_REPLY_CACHED_READS } from "./cloud-reply-reads.ts";
import {
  CLOUD_REPLY_REFRESH_ACTOR,
  CLOUD_REPLY_REFRESH_HOT_LIMIT,
  CLOUD_REPLY_REFRESH_HOT_WINDOW_MS,
  cloudReplyChangedTargets,
  cloudReplyResyncTargets,
  createCloudReplyRefreshCapacity,
  createCloudReplyRefresher,
  validCloudReplyResult,
  type CloudReplyRefresher,
} from "./cloud-refresher.ts";
import {
  createSyncSocketHub,
  type SyncSocketTimers,
} from "./sync-socket-client.ts";
import {
  CLOUD_REPLY_REFRESH_ENV,
  type CloudReplyRefresherConfig,
} from "./cloud-refresher-launch.ts";
import { PROJECT_ID_PATTERN } from "./project-manifest.ts";

export type CloudReplyRefresherProcessResult =
  | "ignored"
  | "cache-unavailable"
  | "attached"
  | "lock-unavailable"
  | "credentials"
  | "idle"
  | "failed";

export interface ParsedCloudReplyRefresherConfig extends CloudReplyRefresherConfig {
  readonly schema: 1 | 2;
}

const DEVICE = /^[^\s/\\]{1,256}$/;
const MAX_PROJECTS = 64;
const AUTH_FAILURES: ReadonlySet<string> = new Set([
  "AUTH_REQUIRED",
  "AUTH_INVALID",
  "AUTH_REVOKED",
  "AUTH_EXPIRED",
  "AUTH_DEVICE_MISMATCH",
  "AUTH_FORBIDDEN",
]);

export function authRefresherFailure(error: unknown): boolean {
  return error instanceof ForgeFailure && AUTH_FAILURES.has(error.error.code);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function readCloudReplyRefresherConfig(
  env: Readonly<Record<string, string | undefined>>,
): ParsedCloudReplyRefresherConfig | undefined {
  const text = env[CLOUD_REPLY_REFRESH_ENV];
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return undefined;
    if (value.schema === 1) {
      if (
        Object.keys(value).length !== 6 ||
        typeof value.origin !== "string" ||
        typeof value.identity !== "string" ||
        typeof value.project !== "string" ||
        typeof value.home !== "string" ||
        typeof value.device !== "string" ||
        validateStoredOrigin(value.origin) !== value.origin ||
        !PROJECT_ID_PATTERN.test(value.identity) ||
        validateProject(value.project) !== value.project ||
        !isAbsolute(value.home) ||
        !DEVICE.test(value.device)
      )
        return undefined;
      return {
        schema: 1,
        origin: value.origin,
        home: value.home,
        device: value.device,
        projects: [{ identity: value.identity, project: value.project }],
      };
    }
    if (value.schema !== 2 || Object.keys(value).length !== 5) return undefined;
    if (
      typeof value.origin !== "string" ||
      typeof value.home !== "string" ||
      typeof value.device !== "string" ||
      validateStoredOrigin(value.origin) !== value.origin ||
      !isAbsolute(value.home) ||
      !DEVICE.test(value.device) ||
      !Array.isArray(value.projects) ||
      value.projects.length === 0 ||
      value.projects.length > MAX_PROJECTS
    )
      return undefined;
    const projects: { identity: string; project: string }[] = [];
    const seen = new Set<string>();
    for (const entry of value.projects as readonly unknown[]) {
      if (!isRecord(entry) || Object.keys(entry).length !== 2) return undefined;
      const { identity, project } = entry;
      if (
        typeof identity !== "string" ||
        typeof project !== "string" ||
        !PROJECT_ID_PATTERN.test(identity) ||
        validateProject(project) !== project
      )
        return undefined;
      const name = `${identity}\0${project}`;
      if (seen.has(name)) return undefined;
      seen.add(name);
      projects.push({ identity, project });
    }
    return {
      schema: 2,
      origin: value.origin,
      home: value.home,
      device: value.device,
      projects,
    };
  } catch {
    return undefined;
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
const swallow = (): void => {};
const closeQuietly = (cache: ReplyCache): void => {
  try {
    cache.close();
  } catch {
    swallow();
  }
};
const releaseQuietly = (lock: { release(): void }): void => {
  try {
    lock.release();
  } catch {
    swallow();
  }
};
const lockConflict = (error: unknown): boolean =>
  error instanceof ForgeFailure && error.error.code === "INPUT_CONFLICT";

interface OpenedProject {
  readonly key: ReplyCacheKey;
  readonly cache: ReplyCache;
  legacyLock?: { release(): void };
}

interface ServedProject {
  readonly key: ReplyCacheKey;
  readonly cache: ReplyCache;
  readonly refresher: CloudReplyRefresher;
  readonly sync: { dispose(): void };
}

export async function runCloudReplyRefresherProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: {
    readonly now?: () => number;
    readonly wait?: (ms: number) => Promise<void>;
    readonly fetch?: CloudFetch;
    readonly socketFactory?: SyncSocketFactoryPort;
    readonly syncTimers?: SyncSocketTimers;
  } = {},
): Promise<CloudReplyRefresherProcessResult> {
  const config = readCloudReplyRefresherConfig(env);
  if (config === undefined) return "ignored";
  const now = options.now ?? Date.now;
  const wait = options.wait ?? sleep;
  const keys: ReplyCacheKey[] = config.projects.map((project) => ({
    origin: config.origin,
    identity: project.identity,
    project: project.project,
  }));
  const opened: OpenedProject[] = [];
  for (const key of keys) {
    try {
      const cache = await openReplyCache(
        config.home,
        key,
        cloudReplyCacheSecurity(),
        true,
      );
      if (cache !== undefined) opened.push({ key, cache });
    } catch {
      swallow();
    }
  }
  if (opened.length === 0) return "cache-unavailable";
  let mainLock: { release(): void } | undefined;
  try {
    mainLock = lockDirectory(
      config.schema === 1
        ? replyCacheRefresherLockPath(config.home, keys[0]!)
        : replyCacheOriginRefresherLockPath(config.home, config.origin),
    );
  } catch (error) {
    for (const entry of opened) closeQuietly(entry.cache);
    return lockConflict(error) ? "attached" : "lock-unavailable";
  }
  let legacySkipped = 0;
  if (config.schema === 2) {
    for (let index = opened.length - 1; index >= 0; index--) {
      const entry = opened[index]!;
      try {
        entry.legacyLock = lockDirectory(
          replyCacheRefresherLockPath(config.home, entry.key),
        );
      } catch {
        legacySkipped += 1;
        opened.splice(index, 1);
        closeQuietly(entry.cache);
      }
    }
  }
  const served: ServedProject[] = [];
  let credentialSkipped = 0;
  try {
    const credentials = credentialStore(openCloudFiles(config.home));
    const capacity = createCloudReplyRefreshCapacity(
      CLOUD_REPLY_REFRESH_HOT_LIMIT,
    );
    const hub = createSyncSocketHub({
      socketFactory: options.socketFactory ?? createNodeSyncSocketFactory(),
      clock: { now },
      ...(options.syncTimers === undefined
        ? {}
        : { timers: options.syncTimers }),
    });
    for (const entry of opened) {
      const { key, cache } = entry;
      try {
        requireCredential(credentials, key, now());
      } catch {
        credentialSkipped += 1;
        continue;
      }
      const client = createCloudLeaseClient({
        key,
        credentials,
        now,
        http: createCloudHttp({
          origin: config.origin,
          project: key.project,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        }),
      });
      const refresher = createCloudReplyRefresher({
        cache,
        now,
        wait,
        fatal: authRefresherFailure,
        capacity,
        fetch: async (row, input) =>
          client.command(
            {
              requestId: `refresh-${randomUUID()}`,
              op: row.op,
              input,
              context: {
                actor: { kind: "agent", id: CLOUD_REPLY_REFRESH_ACTOR },
                device: { id: config.device },
              },
            },
            (value) => validCloudReplyResult(row.op, value),
          ),
      });
      const sync = hub.acquire({
        origin: config.origin,
        project: key.project,
        credential: () => credentials.lookup(key, now())?.token,
        selected: () => true,
        onChanged: (change) => {
          const targets = cloudReplyChangedTargets(
            cache.hot(
              now() - CLOUD_REPLY_REFRESH_HOT_WINDOW_MS,
              CLOUD_REPLY_REFRESH_HOT_LIMIT,
              CLOUD_REPLY_CACHED_READS,
            ),
            change.issues,
          );
          void refresher.refreshNow(targets).catch(swallow);
        },
        onResync: () => {
          const targets = cloudReplyResyncTargets(
            cache.hot(
              now() - CLOUD_REPLY_REFRESH_HOT_WINDOW_MS,
              CLOUD_REPLY_REFRESH_HOT_LIMIT,
              CLOUD_REPLY_CACHED_READS,
            ),
          );
          void refresher.refreshNow(targets).catch(swallow);
        },
        reselect: swallow,
        onStop: swallow,
      });
      served.push({ key, cache, refresher, sync });
    }
    if (served.length === 0) {
      if (legacySkipped > 0 && credentialSkipped === 0) return "attached";
      return credentialSkipped > 0 ? "credentials" : "cache-unavailable";
    }
    const outcomes = await Promise.all(
      served.map(async (entry) => {
        try {
          await entry.refresher.run();
          return "idle" as const;
        } catch (error) {
          return authRefresherFailure(error) ? "credentials" : "failed";
        } finally {
          try {
            entry.sync.dispose();
          } catch {
            swallow();
          }
          await entry.refresher.settle().catch(swallow);
        }
      }),
    );
    return outcomes.includes("failed")
      ? "failed"
      : outcomes.includes("idle")
        ? "idle"
        : "credentials";
  } catch (error) {
    return authRefresherFailure(error) ? "credentials" : "failed";
  } finally {
    for (const entry of opened) {
      if (!served.some((candidate) => candidate.key === entry.key))
        closeQuietly(entry.cache);
    }
    for (const entry of served) closeQuietly(entry.cache);
    for (const entry of opened)
      if (entry.legacyLock !== undefined) releaseQuietly(entry.legacyLock);
    if (mainLock !== undefined) releaseQuietly(mainLock);
  }
}
