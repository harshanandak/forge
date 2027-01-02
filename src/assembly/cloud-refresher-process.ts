import { directoryMarker } from "../adapters/fs/durable-io.ts";
import { restore, pendingMarker, sendable } from "./command-wake.ts";
import {
  privateLocation,
  privateRoot,
} from "../adapters/fs/private-location.ts";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { cloudCommandPolicy } from "./cloud-state-client.ts";
import { createCloudHttp } from "../adapters/http/index.ts";
import type { CloudFetch } from "../ports/cloud-http.ts";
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
import type { ProcessPort } from "../ports/process.ts";
import type { ForgeHandleStore } from "../ports/secret-provider.ts";
import type { Unavailable } from "../generated/types.ts";
import {
  MAX_BOUND_PROJECTS,
  offlineViews,
  openCloudFiles,
  type CredentialStore,
} from "./cloud-profile.ts";
import { cloudCredentialStore } from "./cloud-credential-store.ts";
import {
  createCloudLeaseClient,
  resolveCredential,
} from "./cloud-state-client.ts";
import { cloudReplyCacheSecurity } from "./cloud-replica.ts";
import { CLOUD_REPLY_CACHED_READS } from "./cloud-reply-reads.ts";
import {
  CLOUD_REPLY_REFRESH_ACTOR,
  CLOUD_REPLY_REFRESH_FAILURE_BACKOFF_MS,
  CLOUD_REPLY_REFRESH_HOT_LIMIT,
  CLOUD_REPLY_REFRESH_HOT_WINDOW_MS,
  CLOUD_REPLY_REFRESH_IDLE_MS,
  cloudReplyChangedTargets,
  cloudReplyRefreshPauseMs,
  cloudReplyResyncTargets,
  createCloudReplyRefreshCapacity,
  createCloudReplyRefreshPause,
  createCloudReplyRefresher,
  validCloudReplyResult,
  type CloudReplyRefreshCapacity,
  type CloudReplyRefreshWait,
  type CloudReplyRefresher,
} from "./cloud-refresher.ts";
import {
  createSyncSocketHub,
  type SyncSocketHub,
  type SyncSocketTimers,
} from "./sync-socket-client.ts";
import {
  CLOUD_REPLY_REFRESH_DISABLE_ENV,
  CLOUD_REPLY_REFRESH_DEVICE,
  CLOUD_REPLY_REFRESH_ENV,
  CLOUD_REPLY_REFRESH_RESPAWN_MS,
  CLOUD_REPLY_REFRESH_SPAWN_META,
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

const MAX_PROJECTS = MAX_BOUND_PROJECTS;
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
        !CLOUD_REPLY_REFRESH_DEVICE.test(value.device)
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
      !CLOUD_REPLY_REFRESH_DEVICE.test(value.device) ||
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

const CLOUD_REPLY_REFRESH_STAMP_MS = CLOUD_REPLY_REFRESH_RESPAWN_MS / 2;
const sleep: CloudReplyRefreshWait = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => clearTimeout(timer), {
      once: true,
    });
    if (signal?.aborted) clearTimeout(timer);
  });
const swallow = (): void => {};
const closeQuietly = (cache: ReplyCache): void => {
  try {
    cache.close();
  } catch {
    swallow();
  }
};
const writeStampQuietly = (cache: ReplyCache, value: number): void => {
  try {
    cache.writeMeta(CLOUD_REPLY_REFRESH_SPAWN_META, value);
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
const projectName = (key: ReplyCacheKey): string =>
  `${key.identity}\0${key.project}`;

type WorkerOutcome = "idle" | "credentials" | "failed";
type OpenProjectResult =
  | ManagedProject
  | "attached"
  | "cache-unavailable"
  | "credentials"
  | "lock-unavailable";

interface ActiveProject {
  readonly refresher: CloudReplyRefresher;
  readonly sync: { dispose(): void };
  readonly running: Promise<WorkerOutcome>;
  readonly stop: () => void;
  settled: boolean;
}

interface ManagedProject {
  readonly key: ReplyCacheKey;
  readonly cache: ReplyCache;
  readonly legacyLock: { release(): void } | undefined;
  active: ActiveProject | undefined;
  idleRead: number;
  stampedAt: number | undefined;
  disabled: boolean;
}

export async function runCloudReplyRefresherProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: {
    readonly now?: () => number;
    readonly wait?: CloudReplyRefreshWait;
    readonly fetch?: CloudFetch;
    readonly socketFactory?: SyncSocketFactoryPort;
    readonly syncTimers?: SyncSocketTimers;
    readonly onSyncRetry?: (delayMs: number) => void;
    readonly process?: ProcessPort;
    readonly handles?: ForgeHandleStore | Unavailable;
  } = {},
): Promise<CloudReplyRefresherProcessResult> {
  const parsed = readCloudReplyRefresherConfig(env);
  if (parsed === undefined) return "ignored";
  const config: ParsedCloudReplyRefresherConfig = parsed;
  const location = privateLocation(env, config.home)!;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? sleep;
  const supervisor = createCloudReplyRefreshPause(wait);
  const initialKeys: ReplyCacheKey[] = config.projects.map((project) => ({
    origin: config.origin,
    identity: project.identity,
    project: project.project,
  }));
  const deviceRoot = privateRoot(location);
  const pending = (key: ReplyCacheKey) =>
    env[CLOUD_REPLY_REFRESH_DISABLE_ENV] !== "1" &&
    pendingMarker(deviceRoot, key).stamp();
  let acquired: { release(): void };
  try {
    if (env[CLOUD_REPLY_REFRESH_DISABLE_ENV] !== "1")
      await restore(deviceRoot).catch(() => undefined);
    const first = initialKeys.find(pending);
    if (first) {
      const cache = await openReplyCache(
        location,
        first,
        cloudReplyCacheSecurity(),
        true,
      );
      if (cache) closeQuietly(cache);
    }
    acquired = lockDirectory(
      config.schema === 1
        ? replyCacheRefresherLockPath(location, initialKeys[0]!)
        : replyCacheOriginRefresherLockPath(location, config.origin),
    );
  } catch (error) {
    return lockConflict(error) ? "attached" : "lock-unavailable";
  }
  const mainLock = acquired;

  let credentials: CredentialStore;
  let capacity: CloudReplyRefreshCapacity;
  let hub: SyncSocketHub;
  try {
    credentials = cloudCredentialStore(openCloudFiles(location), {
      root: process.cwd(),
      home: config.home,
      env,
      ...(options.process === undefined ? {} : { process: options.process }),
      ...(options.handles === undefined ? {} : { handles: options.handles }),
    });
    capacity = createCloudReplyRefreshCapacity(CLOUD_REPLY_REFRESH_HOT_LIMIT);
    hub = createSyncSocketHub({
      socketFactory: options.socketFactory ?? createNodeSyncSocketFactory(),
      clock: { now },
      ...(options.syncTimers === undefined
        ? {}
        : { timers: options.syncTimers }),
    });
  } catch {
    releaseQuietly(mainLock);
    return "failed";
  }
  const runtimes = new Map<string, ManagedProject>();
  const retryAt = new Map<string, number>();
  const servedUpTo = new Map<string, number>();
  const outcomes: WorkerOutcome[] = [];
  const setup = {
    attached: false,
    cacheUnavailable: false,
    credentials: false,
    lockUnavailable: false,
    failed: false,
  };
  let sawRuntime = false;

  const noteOpenFailure = (result: string): void => {
    if (result === "attached") setup.attached = true;
    else if (result === "cache-unavailable") setup.cacheUnavailable = true;
    else if (result === "credentials") setup.credentials = true;
    else if (result === "lock-unavailable") setup.lockUnavailable = true;
  };

  async function openProject(key: ReplyCacheKey): Promise<OpenProjectResult> {
    try {
      await resolveCredential(credentials, key, now());
    } catch {
      return "credentials";
    }
    let legacyLock: { release(): void } | undefined;
    if (config.schema === 2) {
      try {
        legacyLock = lockDirectory(replyCacheRefresherLockPath(location, key));
      } catch (error) {
        return lockConflict(error) ? "attached" : "lock-unavailable";
      }
    }
    let cache: ReplyCache | undefined;
    try {
      cache = await openReplyCache(
        location,
        key,
        cloudReplyCacheSecurity(),
        true,
      );
    } catch {
      cache = undefined;
    }
    if (cache === undefined) {
      if (legacyLock !== undefined) releaseQuietly(legacyLock);
      return "cache-unavailable";
    }
    return {
      key,
      cache,
      legacyLock,
      active: undefined,
      idleRead: servedUpTo.get(projectName(key)) ?? -1,
      stampedAt: undefined,
      disabled: false,
    };
  }

  async function startActive(
    runtime: ManagedProject,
  ): Promise<"started" | WorkerOutcome> {
    const { key, cache } = runtime;
    let sync: { dispose(): void } | undefined;
    try {
      await resolveCredential(credentials, key, now());
      const client = createCloudLeaseClient({
        key,
        credentials,
        now,
        http: createCloudHttp({
          commandPolicy: cloudCommandPolicy,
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
        fetch: async (row, input) => {
          const request = client.command(
            {
              requestId: `refresh-${randomUUID()}`,
              op: row.op,
              ...(row.op === "issue.ready" && Array.isArray(input)
                ? { input: input[0], labelOrder: input[1] as string[] }
                : { input }),
              context: {
                actor: { kind: "agent", id: CLOUD_REPLY_REFRESH_ACTOR },
                device: { id: config.device },
              },
            },
            (value) => validCloudReplyResult(row.op, value),
          );
          return request.catch((error: unknown) => {
            if (authRefresherFailure(error)) cache.clear("revoked");
            throw error;
          });
        },
      });
      sync = hub.acquire({
        origin: config.origin,
        project: key.project,
        credential: async () => {
          try {
            return (await resolveCredential(credentials, key, now())).token;
          } catch (error) {
            if (
              error instanceof ForgeFailure &&
              error.error.code === "AUTH_REQUIRED"
            )
              return undefined;
            throw error;
          }
        },
        selected: () => true,
        onLive: (live, retry) => {
          if (retry) options.onSyncRetry?.(retry.delayMs);
          else {
            refresher.live(live);
            if (live && pending(key)) {
              sending.delete(projectName(key));
              supervisor.end();
            }
          }
        },
        onChanged: (change) => {
          refresher.changed(change.issues);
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
          refresher.changed();
          const targets = cloudReplyResyncTargets(
            cache.hot(
              now() - CLOUD_REPLY_REFRESH_HOT_WINDOW_MS,
              CLOUD_REPLY_REFRESH_HOT_LIMIT,
              CLOUD_REPLY_CACHED_READS,
            ),
          );
          void refresher.refreshNow(targets, "resync").catch(swallow);
        },
        reselect: swallow,
        onStop: (stop) => {
          if (stop.kind === "relogin") cache.clear("revoked");
        },
      });
      const running = (async (): Promise<WorkerOutcome> => {
        try {
          await refresher.run();
          return "idle";
        } catch (error) {
          return authRefresherFailure(error) ? "credentials" : "failed";
        }
      })();
      const active: ActiveProject = {
        refresher,
        sync,
        running,
        stop: () => refresher.stop(),
        settled: false,
      };
      void running.then(() => {
        active.settled = true;
        supervisor.end();
      });
      runtime.active = active;
      return "started";
    } catch (error) {
      if (sync !== undefined) {
        try {
          sync.dispose();
        } catch {
          swallow();
        }
      }
      return authRefresherFailure(error) ? "credentials" : "failed";
    }
  }

  async function settleActive(active: ActiveProject): Promise<WorkerOutcome> {
    active.stop();
    try {
      active.sync.dispose();
    } catch {
      swallow();
    }
    const outcome = await active.running;
    await active.refresher.settle().catch(swallow);
    return outcome;
  }

  async function reapActive(runtime: ManagedProject): Promise<boolean> {
    const active = runtime.active;
    if (active === undefined || !active.settled) return false;
    runtime.active = undefined;
    const outcome = await settleActive(active);
    outcomes.push(outcome);
    try {
      runtime.idleRead = runtime.cache.lastRead();
    } catch {
      runtime.disabled = true;
      setup.failed = true;
      return false;
    }
    if (outcome === "idle") {
      runtime.stampedAt = undefined;
      writeStampQuietly(runtime.cache, 0);
      return false;
    }
    servedUpTo.set(projectName(runtime.key), runtime.idleRead);
    retryAt.set(
      projectName(runtime.key),
      now() + CLOUD_REPLY_REFRESH_FAILURE_BACKOFF_MS,
    );
    await retireRuntime(runtime);
    return true;
  }

  async function retireRuntime(runtime: ManagedProject): Promise<void> {
    const active = runtime.active;
    runtime.active = undefined;
    if (active !== undefined) await settleActive(active);
    closeQuietly(runtime.cache);
    if (runtime.legacyLock !== undefined) releaseQuietly(runtime.legacyLock);
    runtimes.delete(projectName(runtime.key));
  }

  function stampActive(runtime: ManagedProject): void {
    if (runtime.active === undefined || runtime.active.settled) return;
    const at = now();
    const elapsed = at - (runtime.stampedAt ?? -Infinity);
    if (elapsed >= 0 && elapsed < CLOUD_REPLY_REFRESH_STAMP_MS) return;
    runtime.stampedAt = at;
    writeStampQuietly(runtime.cache, at);
  }

  function desiredProjects(): ReplyCacheKey[] {
    if (config.schema === 1) return initialKeys;
    const rank = new Map(
      initialKeys.map((key, index) => [projectName(key), index] as const),
    );
    return [...credentials.boundForOrigin(config.origin)]
      .sort((left, right) => {
        const leftName = projectName(left);
        const rightName = projectName(right);
        const ranked =
          (rank.get(leftName) ?? MAX_PROJECTS) -
          (rank.get(rightName) ?? MAX_PROJECTS);
        return ranked === 0 ? leftName.localeCompare(rightName) : ranked;
      })
      .slice(0, MAX_PROJECTS);
  }

  function shouldServe(runtime: ManagedProject): boolean {
    try {
      const lastRead = runtime.cache.lastRead();
      const idleFor = now() - lastRead;
      return (
        lastRead !== 0 &&
        idleFor >= 0 &&
        idleFor < CLOUD_REPLY_REFRESH_IDLE_MS &&
        lastRead > runtime.idleRead
      );
    } catch {
      runtime.disabled = true;
      setup.failed = true;
      return false;
    }
  }
  const sending = new Map<
    string,
    { stamp: number; next: number; until: number }
  >();
  const deferred = new Set<string>();
  async function sendWaiting(key: ReplyCacheKey) {
    const name = projectName(key),
      stamp = pending(key);
    if (!stamp) {
      deferred.delete(name);
      return void sending.delete(name);
    }
    let attempt = sending.get(name);
    if (attempt?.stamp !== stamp) {
      attempt = {
        stamp,
        next: now(),
        until: now() + CLOUD_REPLY_REFRESH_IDLE_MS,
      };
      sending.set(name, attempt);
    }
    if (!deferred.delete(name) && now() < attempt.next) return;
    attempt.next = Infinity;
    if (now() >= attempt.until) return;
    try {
      if (!offlineViews(openCloudFiles(location))) return;
      const { send } = await import("./remote-edits.ts");
      const commands = await import("./command-outbox.ts");
      if (!directoryMarker(deviceRoot, "command-outbox.sqlite").exists())
        return;
      const box = await commands.openCommandOutbox(deviceRoot);
      try {
        if (!box.list(key).some(sendable)) {
          const lock = await box.lock();
          try {
            if (!box.list(key).some(sendable))
              pendingMarker(deviceRoot, key).clear();
          } finally {
            lock.release();
          }
          return;
        }
        const { state, sent, blocked, paused } = await send(
          {
            root: process.cwd(),
            home: config.home,
            deviceRoot,
            env,
            now,
            signal: AbortSignal.timeout(Math.max(1, attempt.until - now())),
            ...(options.fetch ? { fetch: options.fetch } : {}),
            ...(options.process ? { process: options.process } : {}),
            ...(options.handles ? { handles: options.handles } : {}),
          },
          { ...key, schema: 1 },
          box,
          true,
        );
        if (
          (state === "complete" ||
            state === "waiting_for_sign_in" ||
            (state === "sign_in_ended" && blocked > 0)) &&
          pending(key)
        ) {
          deferred.add(name);
          return sent + blocked > 0;
        }
        if (
          !paused &&
          ["busy", "unavailable", "unknown", "not_reached", "limit"].includes(
            state,
          )
        )
          attempt.next = Math.min(
            attempt.until,
            now() + CLOUD_REPLY_REFRESH_FAILURE_BACKOFF_MS,
          );
      } finally {
        await box.close();
      }
    } catch {
      return;
    }
  }

  async function reconcile(): Promise<void> {
    const desired = desiredProjects();
    const wanted = new Map(
      desired.map((key) => [projectName(key), key] as const),
    );
    for (const name of sending.keys())
      if (!wanted.has(name)) sending.delete(name);
    let progress;
    do {
      progress = false;
      for (const key of desired) if (await sendWaiting(key)) progress = true;
    } while (progress);
    for (const runtime of [...runtimes.values()]) {
      if (!wanted.has(projectName(runtime.key))) {
        await retireRuntime(runtime);
        continue;
      }
      await reapActive(runtime);
    }
    for (const key of desired) {
      const name = projectName(key);
      let runtime = runtimes.get(name);
      if (runtime === undefined) {
        const retry = retryAt.get(name);
        if (retry !== undefined && retry > now()) continue;
        const opened = await openProject(key);
        if (typeof opened === "string") {
          noteOpenFailure(opened);
          retryAt.set(name, now() + CLOUD_REPLY_REFRESH_FAILURE_BACKOFF_MS);
          continue;
        }
        retryAt.delete(name);
        runtimes.set(name, opened);
        runtime = opened;
        sawRuntime = true;
      }
      if (await reapActive(runtime)) continue;
      if (
        runtime.active !== undefined ||
        runtime.disabled ||
        !shouldServe(runtime)
      )
        continue;
      const started = await startActive(runtime);
      if (started === "started") continue;
      if (started === "credentials") setup.credentials = true;
      else setup.failed = true;
      retryAt.set(name, now() + CLOUD_REPLY_REFRESH_FAILURE_BACKOFF_MS);
      await retireRuntime(runtime);
    }
  }

  async function waitForNextScan(): Promise<void> {
    const served = [...runtimes.values()];
    if (served.some((runtime) => runtime.active?.settled === true)) return;
    const at = now();
    const stampTimes = served
      .filter((runtime) => runtime.active !== undefined)
      .map(
        (runtime) => (runtime.stampedAt ?? at) + CLOUD_REPLY_REFRESH_STAMP_MS,
      );
    const retryTimes = [...retryAt.values()].filter((dueAt) => dueAt > at);
    await supervisor.pause(
      cloudReplyRefreshPauseMs(at, [
        ...stampTimes,
        ...retryTimes,
        ...Array.from(sending.values(), (s) => s.next),
      ]),
    );
  }

  let scanFailed = false;
  try {
    for (;;) {
      await reconcile();
      for (const runtime of runtimes.values()) stampActive(runtime);
      if (
        ![...sending.values()].some((s) => Number.isFinite(s.next)) &&
        ![...runtimes.values()].some((runtime) => runtime.active !== undefined)
      )
        break;
      await waitForNextScan();
    }
  } catch {
    scanFailed = true;
  } finally {
    for (const runtime of [...runtimes.values()]) await retireRuntime(runtime);
    releaseQuietly(mainLock);
  }

  if (scanFailed || setup.failed || outcomes.includes("failed"))
    return "failed";
  if (outcomes.includes("credentials") || setup.credentials)
    return "credentials";
  if (setup.lockUnavailable) return "lock-unavailable";
  if (setup.cacheUnavailable) return "cache-unavailable";
  if (outcomes.includes("idle")) return "idle";
  if (setup.attached) return "attached";
  return sawRuntime ? "idle" : "credentials";
}
