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
  replyCacheRefresherLockPath,
} from "../adapters/store-sqlite/reply-cache.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { SyncSocketFactoryPort } from "../ports/sync-socket.ts";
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
  createCloudReplyRefresher,
  validCloudReplyResult,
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

const DEVICE = /^[^\s/\\]{1,256}$/;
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

export function readCloudReplyRefresherConfig(
  env: Readonly<Record<string, string | undefined>>,
): CloudReplyRefresherConfig | undefined {
  const text = env[CLOUD_REPLY_REFRESH_ENV];
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return undefined;
    const fields = value as Record<string, unknown>;
    if (
      fields.schema !== 1 ||
      Object.keys(fields).length !== 6 ||
      typeof fields.origin !== "string" ||
      typeof fields.identity !== "string" ||
      typeof fields.project !== "string" ||
      typeof fields.home !== "string" ||
      typeof fields.device !== "string" ||
      validateStoredOrigin(fields.origin) !== fields.origin ||
      !PROJECT_ID_PATTERN.test(fields.identity) ||
      validateProject(fields.project) !== fields.project ||
      !isAbsolute(fields.home) ||
      !DEVICE.test(fields.device)
    )
      return undefined;
    return {
      origin: fields.origin,
      identity: fields.identity,
      project: fields.project,
      home: fields.home,
      device: fields.device,
    };
  } catch {
    return undefined;
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
const swallow = (): void => {};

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
  const key = {
    origin: config.origin,
    identity: config.identity,
    project: config.project,
  };
  let cache;
  try {
    cache = await openReplyCache(
      config.home,
      key,
      cloudReplyCacheSecurity(),
      true,
    );
  } catch {
    return "cache-unavailable";
  }
  if (cache === undefined) return "cache-unavailable";
  let lock: { release(): void } | undefined;
  try {
    lock = lockDirectory(replyCacheRefresherLockPath(config.home, key));
  } catch (error) {
    try {
      cache.close();
    } catch {
      swallow();
    }
    return error instanceof ForgeFailure &&
      error.error.code === "INPUT_CONFLICT"
      ? "attached"
      : "lock-unavailable";
  }
  try {
    const now = options.now ?? Date.now;
    const credentials = credentialStore(openCloudFiles(config.home));
    requireCredential(credentials, key, now());
    const client = createCloudLeaseClient({
      key,
      credentials,
      now,
      http: createCloudHttp({
        origin: config.origin,
        project: config.project,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      }),
    });
    const refresher = createCloudReplyRefresher({
      cache,
      now,
      wait: options.wait ?? sleep,
      fatal: authRefresherFailure,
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
    const hub = createSyncSocketHub({
      socketFactory: options.socketFactory ?? createNodeSyncSocketFactory(),
      clock: { now },
      ...(options.syncTimers === undefined
        ? {}
        : { timers: options.syncTimers }),
    });
    const sync = hub.acquire({
      origin: config.origin,
      project: config.project,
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
    try {
      await refresher.run();
    } finally {
      sync.dispose();
      await refresher.settle();
    }
    return "idle";
  } catch (error) {
    return authRefresherFailure(error) ? "credentials" : "failed";
  } finally {
    try {
      cache.close();
    } catch {
      swallow();
    }
    try {
      lock.release();
    } catch {
      swallow();
    }
  }
}
