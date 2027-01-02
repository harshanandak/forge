import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import { parseUntrustedJson } from "../contract/untrusted.ts";
import type { handleDeviceRequest, V3Sync } from "#serve-bridge";
import { ForgeFailure } from "../contract/failure.ts";
import { HOLD_DEVICE_HEADER } from "../contract/hold-placement.ts";
import type { SqlDatabase } from "../ports/store.ts";
import type { WsServerPort, WsServerSocket } from "../ports/ws-server.ts";
import {
  fail,
  fromFailure,
  RenewalUnavailable,
  refusal,
  statusOf,
  unknownCommand,
  type ServeReply,
} from "./errors.ts";
import type { ProjectHandle, ProjectStore } from "./project-store.ts";
import { ProjectQueue } from "./queue.ts";
import type { Registry } from "./registry.ts";
import {
  MAX_LEASE_BODY,
  INVITE_REDEEM_ROUTE,
  parseRoute,
  type Route,
} from "./router.ts";
import {
  changedFrames,
  closeSyncSocket,
  parseSyncFrame,
  SYNC_SOCKET_CAP,
} from "./sync.ts";
import {
  localDeviceTokenIssuer,
  type DeviceIdentity,
  type DeviceTokenIssuer,
} from "./tokens.ts";

export type ServeAuth =
  { readonly kind: "admin" } | ({ readonly kind: "device" } & DeviceIdentity);

export function scrubServeSweepError(error: unknown): {
  readonly event: "serve.sync_sweep_failed";
  readonly errorName: string;
} {
  const errorName =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
      ? error.name
      : "UnknownError";
  return {
    event: "serve.sync_sweep_failed",
    errorName,
  };
}

export function scrubServeStorageError(error: unknown): {
  readonly event: "serve.project_storage_failed";
  readonly errorCode: string;
  readonly sqliteCode?: number;
} {
  const { code: reported, errcode } = (
    error instanceof ForgeFailure ? error.error : (error ?? {})
  ) as { code?: unknown; errcode?: unknown };
  return {
    event: "serve.project_storage_failed",
    errorCode:
      typeof reported === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(reported)
        ? reported
        : "UNKNOWN",
    ...(typeof errcode === "number" && Number.isSafeInteger(errcode)
      ? { sqliteCode: errcode }
      : {}),
  };
}

export interface ServeCall {
  readonly project: string;
  readonly route: string;
  readonly state: boolean;
  readonly body: string;
  readonly db: SqlDatabase;
  readonly seal: string;
  readonly auth: ServeAuth;
  readonly now: number;
  readonly method: string;
  readonly search: string;
  readonly presented: string | undefined;
  readonly labelOrderHeader?: string;
  readonly manifestDigest?: string;
  readonly holdDevice?: string;
  readonly accept?: string;
}

export type ServeHandler = (call: ServeCall) => Promise<ServeReply>;

export interface ServeTimerHandle {
  cancel(): void;
  unref?: () => void;
}

export interface ServeTimers {
  setInterval(callback: () => void, delayMs: number): ServeTimerHandle;
  clearInterval(handle: ServeTimerHandle): void;
  setTimeout?(callback: () => void, delayMs: number): ServeTimerHandle;
  clearTimeout?(handle: ServeTimerHandle): void;
}

const hostTimers: ServeTimers = {
  setInterval(callback, delayMs) {
    const timer = setInterval(callback, delayMs);
    return {
      cancel: () => clearInterval(timer),
      unref: () => timer.unref(),
    };
  },
  clearInterval(handle) {
    handle.cancel();
  },
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return {
      cancel: () => clearTimeout(timer),
      unref: () => timer.unref(),
    };
  },
  clearTimeout(handle) {
    handle.cancel();
  },
};

export interface ServeOptions {
  readonly registry: Registry;
  readonly projects: ProjectStore;
  readonly handler?: ServeHandler;
  readonly tokens?: DeviceTokenIssuer;
  readonly sync?: V3Sync;
  readonly sockets?: WsServerPort;
  readonly syncHeartbeatMs?: number;
  readonly syncMaxFrames?: number;
  readonly syncFrameWindowMs?: number;
  readonly syncSocketCap?: number;
  readonly timers?: ServeTimers;
  readonly deviceRequests?: {
    readonly project: string;
    readonly handle: typeof handleDeviceRequest;
    readonly isPrivateOriginHost: (host: string) => boolean;
  };
  readonly streams?: boolean;
  readonly testV3?: boolean;
  readonly now?: () => number;
  readonly closeRegistry?: () => Promise<void> | void;
  readonly onBodyRead?: (route: string) => void;
  readonly uploadCap?: number;
  readonly uploadTimeoutMs?: number;
  readonly streamDrainTimeoutMs?: number;
  readonly refusalDiscardMaxBytes?: number;
  readonly refusalDiscardTimeoutMs?: number;
}

export interface ServeServer {
  listen(port: number, host?: string): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
}

const bearerOf = (request: IncomingMessage): string | undefined | null => {
  const header: string | string[] | undefined = request.headers.authorization;
  const value: string | undefined =
    typeof header === "string" ? header : header?.[0];
  if (value === undefined) return undefined;
  return /^Bearer (\S+)$/i.exec(value)?.[1] ?? null;
};

async function readBounded(
  request: IncomingMessage,
  max: number,
  code: string,
  decoder?: TextDecoder,
): Promise<string> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max)
    throw fail(code, `body is over ${max} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({
    destroyOnReturn: false,
  }) as AsyncIterable<Uint8Array>) {
    const buffer = Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > max) throw fail(code, `body is over ${max} bytes`);
    chunks.push(buffer);
  }
  const bytes = Buffer.concat(chunks, size);
  return decoder ? decoder.decode(bytes) : bytes.toString("utf8");
}

function uploadDeadline(timeoutMs: number) {
  let passed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      passed = true;
      reject(
        fail(
          "INPUT_INVALID",
          `Request body did not arrive within ${timeoutMs} ms`,
        ),
      );
    }, timeoutMs);
  });
  return {
    expired,
    passed: () => passed,
    stop: () => clearTimeout(timer),
  };
}

const REFUSAL_DISCARD_MAX_BYTES = 4 * 1024 * 1024;
const REFUSAL_DISCARD_TIMEOUT_MS = 2_000;

interface DiscardPolicy {
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly active: Set<() => void>;
}

function discardRequestBody(
  request: IncomingMessage,
  response: ServerResponse,
  policy: DiscardPolicy,
): void {
  let done = false;
  let discarded = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (complete: boolean): void => {
    if (done) return;
    done = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    policy.active.delete(abort);
    request.off("data", onData);
    request.off("end", onEnd);
    request.off("close", abort);
    response.off("close", abort);
    if (complete) {
      if (!response.destroyed && !response.writableEnded) response.end();
      return;
    }
    if (!request.destroyed) request.destroy();
    if (!response.destroyed) response.destroy();
  };
  const abort = (): void => finish(false);
  const onEnd = (): void => finish(true);
  const onData = (chunk: Buffer | string): void => {
    discarded +=
      typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
    if (discarded >= policy.maxBytes) finish(false);
  };
  timer = setTimeout(abort, policy.timeoutMs);
  timer.unref?.();
  policy.active.add(abort);
  request.on("data", onData);
  request.once("end", onEnd);
  request.once("close", abort);
  response.once("close", abort);
  request.resume();
}

function send(
  request: IncomingMessage,
  response: ServerResponse,
  reply: ServeReply,
  discard: DiscardPolicy,
): void {
  if (response.destroyed || response.writableEnded) return;
  const body = reply.body === undefined ? "" : JSON.stringify(reply.body);
  const bodyLength = Buffer.byteLength(body);
  response.writeHead(reply.status, {
    "content-type": "application/json; charset=utf-8",
    ...(reply.headers ?? {}),
    "content-length": String(bodyLength),
    "cache-control": "no-store",
    connection: "close",
  });
  if (request.complete || request.destroyed || request.readableEnded) {
    response.end(body);
    return;
  }
  response.write(body);
  discardRequestBody(request, response, discard);
}

const UPGRADE_STATUS_TEXT: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  429: "Too Many Requests",
  500: "Internal Server Error",
};

function refuseUpgrade(
  socket: Duplex,
  status: number,
  code: string,
  message: string,
): void {
  if (socket.destroyed) return;
  const body = JSON.stringify({
    ok: false,
    error: { code, message, retry: "never" },
  });
  const head =
    `HTTP/1.1 ${status} ${UPGRADE_STATUS_TEXT[status] ?? "Error"}\r\n` +
    "content-type: application/json; charset=utf-8\r\n" +
    `content-length: ${Buffer.byteLength(body)}\r\n` +
    "cache-control: no-store\r\n" +
    "connection: close\r\n\r\n";
  try {
    socket.write(head + body, () => socket.destroy());
  } catch {
    socket.destroy();
  }
}

function uploadKey(project: string, auth: ServeAuth, route: string): string {
  return auth.kind === "device"
    ? JSON.stringify([project, "device", auth.tokenId])
    : JSON.stringify([project, "admin", route]);
}

export const STREAM_DRAIN_TIMEOUT_MS = 60_000;

export interface SendStreamOptions {
  readonly drainTimeoutMs?: number;
  readonly timers?: ServeTimers;
  readonly active?: Set<() => void>;
}

function waitForDrain(
  request: IncomingMessage,
  response: ServerResponse,
  timeoutMs: number,
  timers: ServeTimers,
  onStall: () => void,
  registerWait: (release: () => void) => () => void,
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ServeTimerHandle | undefined;
    let unregister: () => void = () => undefined;
    const timerSource =
      timers.setTimeout !== undefined && timers.clearTimeout !== undefined
        ? timers
        : hostTimers;
    const resume = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        timerSource.clearTimeout!(timer);
        timer = undefined;
      }
      unregister();
      response.off("drain", resume);
      response.off("close", resume);
      request.off("aborted", resume);
      resolve();
    };
    unregister = registerWait(resume);
    timer = timerSource.setTimeout!(() => {
      onStall();
      resume();
    }, timeoutMs);
    timer.unref?.();
    response.once("drain", resume);
    response.once("close", resume);
    request.once("aborted", resume);
  });
}

export async function sendStream(
  request: IncomingMessage,
  response: ServerResponse,
  reply: ServeReply,
  options?: SendStreamOptions,
): Promise<void> {
  const stream = reply.stream!;
  if (response.destroyed || response.writableEnded) {
    await stream.cancel().catch(() => undefined);
    return;
  }
  const drainTimeoutMs = options?.drainTimeoutMs ?? STREAM_DRAIN_TIMEOUT_MS;
  const timers = options?.timers ?? hostTimers;
  const reader = stream.getReader();
  let stopped = false;
  let releaseWait: (() => void) | undefined;
  let cancelPromise: Promise<void> | undefined;
  const cancel = () => {
    if (stopped) return;
    stopped = true;
    cancelPromise = reader.cancel().catch(() => undefined);
    releaseWait?.();
  };
  const destroy = () => {
    if (!response.destroyed) response.destroy();
  };
  const abort = () => {
    cancel();
    destroy();
  };
  const onClose = () => {
    if (!response.writableEnded) cancel();
  };
  options?.active?.add(abort);
  response.once("close", onClose);
  request.once("aborted", cancel);
  try {
    response.writeHead(reply.status, {
      "content-type": "application/x-ndjson",
      ...(reply.headers ?? {}),
      "cache-control": "no-store",
      connection: "close",
    });
    while (!stopped && !response.destroyed) {
      const chunk = await reader.read();
      if (chunk.done || stopped || response.destroyed) break;
      if (!response.write(chunk.value) && !stopped && !response.destroyed)
        await waitForDrain(
          request,
          response,
          drainTimeoutMs,
          timers,
          abort,
          (release) => {
            releaseWait = release;
            return () => {
              if (releaseWait === release) releaseWait = undefined;
            };
          },
        );
    }
    if (!stopped && !response.destroyed && !response.writableEnded)
      response.end();
    else if (stopped) destroy();
  } catch {
    abort();
  } finally {
    options?.active?.delete(abort);
    response.off("close", onClose);
    request.off("aborted", cancel);
    await cancelPromise;
    reader.releaseLock();
  }
}

function manifestDigestOf(request: IncomingMessage) {
  const value = request.headers["x-forge-manifest-digest"];
  return typeof value === "string" ? { manifestDigest: value } : {};
}

function holdDeviceOf(request: IncomingMessage) {
  const value = request.headers[HOLD_DEVICE_HEADER];
  return typeof value === "string" ? { holdDevice: value } : {};
}

export function createServeServer(options: ServeOptions): ServeServer {
  const queue = new ProjectQueue();
  const uploads = new ProjectQueue();
  const tokens = options.tokens ?? localDeviceTokenIssuer;
  const nowOf = options.now ?? (() => Date.now());
  const inFlight = new Set<Promise<void>>();
  let closePromise: Promise<void> | undefined;
  let serverClosed: Promise<void> | undefined;
  let projectsClosed = false;
  let registryClosed = false;

  interface SyncRecord {
    readonly socket: WsServerSocket;
    readonly project: string;
    readonly db: SqlDatabase;
    readonly seal: string;
    readonly tokenId: string;
    readonly device: string;
    readonly session: string | null;
    readonly expiresAt: number;
    tokenReadFailed: boolean;
    helloed: boolean;
    alive: boolean;
    frames: number[];
    closed: boolean;
    readonly closedPromise: Promise<void>;
    readonly resolveClosed: () => void;
  }

  const syncRecords = new Map<string, Set<SyncRecord>>();
  const knownHandles = new Map<string, ProjectHandle>();
  const timers = options.timers ?? hostTimers;
  const heartbeatMs = options.syncHeartbeatMs ?? 30_000;
  const maxFrames = options.syncMaxFrames ?? 60;
  const frameWindowMs = options.syncFrameWindowMs ?? 10_000;
  const socketCap = options.syncSocketCap ?? SYNC_SOCKET_CAP;
  const uploadCap = options.uploadCap ?? 16;
  const uploadTimeoutMs = options.uploadTimeoutMs ?? 60_000;
  const streamDrainTimeoutMs =
    options.streamDrainTimeoutMs ?? STREAM_DRAIN_TIMEOUT_MS;
  const activeStreams = new Set<() => void>();
  let closing = false;
  const cancelStreams = (): void => {
    closing = true;
    for (const abort of [...activeStreams]) abort();
  };
  const discard: DiscardPolicy = {
    maxBytes: options.refusalDiscardMaxBytes ?? REFUSAL_DISCARD_MAX_BYTES,
    timeoutMs: options.refusalDiscardTimeoutMs ?? REFUSAL_DISCARD_TIMEOUT_MS,
    active: new Set<() => void>(),
  };
  const cancelDiscards = (): void => {
    for (const abort of [...discard.active]) abort();
  };
  const openUploads = new Map<string, number>();
  const readUpload = async (
    key: string,
    read: () => Promise<string>,
    abandon: () => void,
  ): Promise<string> => {
    const open = openUploads.get(key) ?? 0;
    if (open >= uploadCap)
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: "Too many unfinished request bodies for this token",
        retry: "safe",
      });
    openUploads.set(key, open + 1);
    const deadline = uploadDeadline(uploadTimeoutMs);
    const receive = () =>
      deadline.passed()
        ? deadline.expired
        : Promise.race([read(), deadline.expired]);
    try {
      return await Promise.race([uploads.run(key, receive), deadline.expired]);
    } catch (error) {
      if (deadline.passed()) abandon();
      throw error;
    } finally {
      deadline.stop();
      const left = (openUploads.get(key) ?? 1) - 1;
      if (left === 0) openUploads.delete(key);
      else openUploads.set(key, left);
    }
  };

  const failTokenRead = (record: SyncRecord): void => {
    record.tokenReadFailed = true;
    closeSyncSocket(record.socket, "internalError");
  };

  const sendText = (record: SyncRecord, text: string): void => {
    if (
      record.closed ||
      record.tokenReadFailed ||
      record.socket.readyState !== 1
    )
      return;
    try {
      record.socket.send(text);
    } catch {
      try {
        record.socket.terminate();
      } catch {
        return;
      }
    }
  };

  const sendChanged = (
    record: SyncRecord,
    epoch: string,
    head: number,
    issues: readonly string[],
    reply = false,
  ): void => {
    let frames: readonly string[];
    try {
      frames = changedFrames(epoch, head, issues, reply);
    } catch {
      return;
    }
    for (const text of frames) {
      if (
        record.closed ||
        record.tokenReadFailed ||
        record.socket.readyState !== 1
      )
        return;
      let state: string;
      try {
        const now = nowOf();
        state = record.expiresAt <= now ? "expired" : tokenStateOf(record, now);
      } catch {
        failTokenRead(record);
        return;
      }
      if (state !== "live") {
        closeSyncSocket(
          record.socket,
          state === "expired" ? "expired" : "revoked",
        );
        return;
      }
      sendText(record, text);
    }
  };

  const allSyncRecords = (): SyncRecord[] => [
    ...[...syncRecords.values()].flatMap((records) => [...records]),
  ];

  const tokenStateOf = (record: SyncRecord, now: number): string => {
    if (options.sync === undefined)
      return record.expiresAt <= now ? "expired" : "live";
    return options.sync.tokenState(record.db, record.seal, record.tokenId, now);
  };

  const tick = (): void => {
    let now: number;
    try {
      now = nowOf();
    } catch {
      return;
    }
    if (options.sync !== undefined) {
      const syncService = options.sync;
      for (const [projectId, handle] of [...knownHandles]) {
        try {
          syncService.sweep(handle.db, handle.seal, now);
        } catch (error) {
          console.error(JSON.stringify(scrubServeSweepError(error)));
          knownHandles.delete(projectId);
          const records = syncRecords.get(projectId);
          if (records !== undefined)
            for (const record of [...records]) {
              try {
                closeSyncSocket(record.socket, "internalError");
              } catch {
                continue;
              }
            }
        }
      }
    }
    for (const record of allSyncRecords()) {
      if (record.closed || record.tokenReadFailed) continue;
      try {
        let state: string;
        try {
          state = tokenStateOf(record, now);
        } catch {
          failTokenRead(record);
          continue;
        }
        if (state === "revoked" || state === "missing") {
          closeSyncSocket(record.socket, "revoked");
          continue;
        }
        if (state === "expired") {
          closeSyncSocket(record.socket, "expired");
          continue;
        }
        if (record.socket.readyState !== 1) continue;
        if (!record.alive) {
          try {
            record.socket.terminate();
          } catch {
            continue;
          }
        } else {
          record.alive = false;
          try {
            record.socket.ping();
          } catch {
            continue;
          }
        }
      } catch {
        try {
          closeSyncSocket(record.socket, "internalError");
        } catch {
          continue;
        }
      }
    }
  };

  const timerHandle = timers.setInterval(tick, heartbeatMs);
  timerHandle.unref?.();

  let unsubscribePush: (() => void) | undefined;
  let unsubscribeRevoke: (() => void) | undefined;
  if (options.sync !== undefined) {
    const syncService = options.sync;
    unsubscribePush = syncService.onPush((push) => {
      const records = syncRecords.get(push.project);
      if (records === undefined) return;
      for (const record of [...records]) {
        if (record.closed || record.socket.readyState !== 1) continue;
        if (push.db !== record.db) continue;
        sendChanged(record, push.epoch, push.head, push.issues);
      }
    });
    unsubscribeRevoke = syncService.onRevoke((revoke) => {
      for (const record of allSyncRecords()) {
        if (!revoke.tokenIds.includes(record.tokenId)) continue;
        if (revoke.db !== record.db) continue;
        if (revoke.project !== undefined && revoke.project !== record.project)
          continue;
        closeSyncSocket(
          record.socket,
          revoke.replaced ? "replaced" : "revoked",
        );
      }
    });
  }

  const closeSyncSockets = async (): Promise<void> => {
    const records = allSyncRecords().filter((record) => !record.closed);
    if (records.length === 0) return;
    for (const record of records)
      closeSyncSocket(record.socket, "shuttingDown");
    let grace: ReturnType<typeof setTimeout> | undefined;
    const graceExpired = new Promise<"timeout">((resolveGrace) => {
      grace = setTimeout(() => resolveGrace("timeout"), 2_000);
    });
    const allClosed = Promise.allSettled(
      records.map((record) => record.closedPromise),
    ).then(() => "closed" as const);
    const winner = await Promise.race([allClosed, graceExpired]);
    if (grace !== undefined) clearTimeout(grace);
    if (winner === "timeout")
      for (const record of records) {
        if (record.closed) continue;
        try {
          record.socket.terminate();
        } catch {
          continue;
        }
      }
  };

  const hideStorageFault = async <T>(
    check: () => Promise<T>,
    route: string,
  ): Promise<T> => {
    try {
      return await check();
    } catch (error) {
      if (error instanceof ForgeFailure && error.error.code.startsWith("AUTH_"))
        throw error;
      if (route === "token/renew") throw error;
      console.error(JSON.stringify(scrubServeStorageError(error)));
      throw fail("AUTH_INVALID", "Token is not valid");
    }
  };

  const checkToken = (
    route: Extract<Route, { kind: "project" }>,
    db: SqlDatabase,
    seal: string,
    presented: string,
  ): Promise<DeviceIdentity> =>
    tokens.authorize(
      db,
      seal,
      presented,
      nowOf(),
      route.directory && route.route === INVITE_REDEEM_ROUTE
        ? undefined
        : route.project,
    );

  const openProject = async (
    route: Extract<Route, { kind: "project" | "test-v3" }>,
    presented: string | undefined | null,
  ) => {
    const adminOnly = route.kind === "test-v3" || route.admin;
    if (presented === undefined)
      throw fail("AUTH_REQUIRED", "A bearer token is required");
    if (presented === null) {
      if (adminOnly || route.directory)
        throw fail("AUTH_REQUIRED", "A bearer token is required");
      throw fail("AUTH_FORBIDDEN", "Commands need a device token");
    }
    const admin = options.registry.isAdmin(presented);
    if (!admin && (adminOnly || !tokens.wellFormed(presented))) {
      if (adminOnly || route.directory)
        throw fail("AUTH_INVALID", "An admin token is required");
      throw fail("AUTH_FORBIDDEN", "Commands need a device token");
    }
    try {
      options.projects.assertOpen();
      if (!admin && route.kind === "project") {
        let formatFault: Error | undefined;
        const { project } = route;
        let pending = options.projects.opened(project);
        const inspect = () =>
          options.projects.inspect(project, async (db, seal) => {
            const identity = await checkToken(route, db, seal, presented);
            try {
              tokens.checkFormat?.(db);
            } catch (error) {
              formatFault = error as Error;
            }
            return identity;
          });
        const accepted = await hideStorageFault(async () => {
          if (pending && knownHandles.has(project)) return pending;
          const retry = async (error: unknown) => {
            if (
              error instanceof ForgeFailure &&
              error.error.code.startsWith("AUTH_")
            )
              throw error;
            pending ??= options.projects.opened(project);
            try {
              return (await inspect()) ?? pending;
            } catch (retryError) {
              if (
                !pending ||
                (retryError instanceof ForgeFailure &&
                  retryError.error.code.startsWith("AUTH_"))
              )
                throw retryError;
              return pending;
            }
          };
          return (await inspect().catch(retry)) ?? pending;
        }, route.route);
        if (accepted === undefined)
          throw fail("AUTH_INVALID", "Token is not valid");
        if (formatFault !== undefined) throw formatFault;
        if (pending) await pending;
      }
      const handle = await options.projects.open(route.project);
      knownHandles.set(route.project, handle);
      return { handle, presented };
    } catch (error) {
      if (
        !admin &&
        error instanceof ForgeFailure &&
        error.error.code === "NOT_FOUND"
      )
        throw fail("AUTH_INVALID", "Token is not valid");
      throw error;
    }
  };

  const authorize = async (
    route: Extract<Route, { kind: "project" }>,
    handle: ProjectHandle,
    presented: string,
    accepted = false,
  ): Promise<ServeAuth> => {
    const check = () => checkToken(route, handle.db, handle.seal, presented);
    if (route.admin || route.directory) {
      if (options.registry.isAdmin(presented)) return { kind: "admin" };
      if (route.admin || !tokens.wellFormed(presented))
        throw fail("AUTH_INVALID", "An admin token is required");
    } else if (!tokens.wellFormed(presented))
      throw fail("AUTH_FORBIDDEN", "Commands need a device token");
    return {
      kind: "device",
      ...(await (accepted ? check() : hideStorageFault(check, route.route))),
    };
  };

  const touchSync = (record: SyncRecord, nowValue?: number): boolean => {
    if (options.sync === undefined) return true;
    try {
      const now = nowValue ?? nowOf();
      options.sync.touch(
        record.db,
        record.seal,
        { device: record.device, session: record.session },
        now,
      );
      return true;
    } catch {
      try {
        record.socket.terminate();
      } catch {
        return false;
      }
      return false;
    }
  };

  const handleSyncFrame = (
    record: SyncRecord,
    data: unknown,
    isBinary: boolean,
  ): void => {
    if (record.closed || record.tokenReadFailed) return;
    if (isBinary) {
      closeSyncSocket(record.socket, "badFrame");
      return;
    }
    let now: number;
    try {
      now = nowOf();
    } catch {
      try {
        record.socket.terminate();
      } catch {
        return;
      }
      return;
    }
    let state: string;
    try {
      state = tokenStateOf(record, now);
    } catch {
      failTokenRead(record);
      return;
    }
    if (state === "revoked" || state === "missing") {
      closeSyncSocket(record.socket, "revoked");
      return;
    }
    if (state === "expired") {
      closeSyncSocket(record.socket, "expired");
      return;
    }
    record.frames = record.frames.filter((at) => now - at < frameWindowMs);
    record.frames.push(now);
    if (record.frames.length > maxFrames) {
      closeSyncSocket(record.socket, "badFrame");
      return;
    }
    const frame = parseSyncFrame(data);
    if (frame.kind === "bad") {
      closeSyncSocket(record.socket, "badFrame");
      return;
    }
    if (frame.kind === "ping") {
      sendText(record, "pong");
      touchSync(record, now);
      return;
    }
    if (record.helloed || options.sync === undefined) {
      closeSyncSocket(record.socket, "badFrame");
      return;
    }
    record.helloed = true;
    if (!touchSync(record, now)) return;
    let result: ReturnType<V3Sync["catchUp"]>;
    try {
      result = options.sync.catchUp(record.db, record.seal, record.project, {
        epoch: frame.epoch,
        head: frame.head,
      });
    } catch {
      try {
        record.socket.terminate();
      } catch {
        return;
      }
      return;
    }
    if (result.kind === "restored") {
      closeSyncSocket(record.socket, "restored");
      return;
    }
    if (result.kind === "bad-frame") {
      closeSyncSocket(record.socket, "badFrame");
      return;
    }
    if (result.kind === "changed")
      sendChanged(record, result.epoch, result.head, result.issues, true);
    else
      sendText(
        record,
        JSON.stringify({
          type: "ok",
          epoch: result.epoch,
          head: result.head,
          reply: "hello",
          last: true,
        }),
      );
  };

  const registerSyncSocket = (args: {
    socket: WsServerSocket;
    project: string;
    handle: ProjectHandle;
    auth: Extract<ServeAuth, { kind: "device" }>;
  }): void => {
    let resolveClosed: () => void = () => undefined;
    const closedPromise = new Promise<void>((resolveClose) => {
      resolveClosed = resolveClose;
    });
    const record: SyncRecord = {
      socket: args.socket,
      project: args.project,
      db: args.handle.db,
      seal: args.handle.seal,
      tokenId: args.auth.tokenId,
      device: args.auth.device,
      session: args.auth.session,
      expiresAt: args.auth.expiresAt,
      tokenReadFailed: false,
      helloed: false,
      alive: true,
      frames: [],
      closed: false,
      closedPromise,
      resolveClosed,
    };
    let records = syncRecords.get(args.project);
    if (records === undefined) {
      records = new Set();
      syncRecords.set(args.project, records);
    }
    records.add(record);
    for (const other of [...records])
      if (other !== record && other.tokenId === record.tokenId)
        closeSyncSocket(other.socket, "replaced");
    args.socket.onMessage((data, isBinary) =>
      handleSyncFrame(record, data, isBinary),
    );
    args.socket.onPong(() => {
      record.alive = true;
    });
    args.socket.onClose(() => {
      if (record.closed) return;
      record.closed = true;
      records.delete(record);
      if (records.size === 0) syncRecords.delete(args.project);
      record.resolveClosed();
    });
    args.socket.onError(() => {
      try {
        args.socket.terminate();
      } catch {
        return;
      }
    });
    touchSync(record);
  };

  const handleUpgrade = async (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    const rawUrl = request.url ?? "";
    const pathname = rawUrl.split("?", 1)[0] ?? "";
    const queryAt = rawUrl.indexOf("?");
    const search = queryAt >= 0 ? rawUrl.slice(queryAt) : "";
    const route = parseRoute(request.method ?? "", pathname);
    if (
      options.sync === undefined ||
      options.sockets === undefined ||
      route.kind !== "project" ||
      route.route !== "sync" ||
      route.state
    ) {
      refuseUpgrade(socket, 404, "UNKNOWN_COMMAND", "No such sync route");
      return;
    }
    if (request.method !== "GET") {
      refuseUpgrade(socket, 405, "INPUT_INVALID", "Sync requires GET");
      return;
    }
    if (search !== "") {
      refuseUpgrade(
        socket,
        400,
        "INPUT_INVALID",
        "Sync takes no query parameters",
      );
      return;
    }
    if (
      request.headers.origin !== undefined ||
      request.headers["x-forge-owner"] !== undefined ||
      request.headers["x-forge-owner-expires"] !== undefined
    ) {
      refuseUpgrade(socket, 403, "AUTH_FORBIDDEN", "Sync needs a device token");
      return;
    }
    const projectId = route.project;
    const { handle, presented } = await openProject(route, bearerOf(request));
    const syncService = options.sync;
    const socketsPort = options.sockets;
    await queue.run(projectId, async () => {
      const auth = await authorize(route, handle, presented);
      if (auth.kind !== "device")
        throw fail("AUTH_FORBIDDEN", "Sync needs a device token");
      if (syncService.info(handle.db, handle.seal) === undefined)
        throw fail("INPUT_CONFLICT", "Sync requires a selected v3 project");
      const existing = syncRecords.get(projectId);
      const openRecords =
        existing === undefined
          ? []
          : [...existing].filter(
              (record) => !record.closed && record.socket.readyState === 1,
            );
      const others = openRecords.filter(
        (record) => record.tokenId !== auth.tokenId,
      );
      if (others.length >= socketCap)
        throw fail(
          "STORAGE_LIMIT_EXCEEDED",
          "This project has too many sync sockets",
        );
      socketsPort.handleUpgrade({ request, socket, head }, (wsSocket) => {
        registerSyncSocket({
          socket: wsSocket,
          project: projectId,
          handle,
          auth,
        });
      });
    });
  };

  let pendingDevices = 0;
  const pendingDevicesByPeer = new Map<string, number>();
  const devicePeerCap = Math.max(1, Math.min(4, Math.floor(uploadCap / 2)));
  const deviceReply = async (
    request: IncomingMessage,
    response: ServerResponse,
    action: "request" | "redeem",
  ): Promise<ServeReply> => {
    const enabled = options.deviceRequests;
    const host = request.headers.host;
    const local = request.socket.localAddress;
    const peer = request.socket.remoteAddress;
    const peerKey = peer?.replace(/^::ffff:/, "");
    if (
      !enabled ||
      pendingDevices >= uploadCap ||
      request.method !== "POST" ||
      request.headers.origin !== undefined ||
      request.headers["x-forge-owner"] !== undefined ||
      request.headers["x-forge-owner-expires"] !== undefined ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
        request.headers["content-type"] ?? "",
      ) ||
      !host ||
      !local ||
      !peerKey ||
      !enabled.isPrivateOriginHost(local.replace(/^::ffff:/, "")) ||
      !enabled.isPrivateOriginHost(peerKey) ||
      (pendingDevicesByPeer.get(peerKey) ?? 0) >= devicePeerCap
    )
      return unknownCommand();
    pendingDevices++;
    pendingDevicesByPeer.set(
      peerKey,
      (pendingDevicesByPeer.get(peerKey) ?? 0) + 1,
    );
    try {
      const origin = new URL("http://" + host);
      if (
        origin.host !== host.toLowerCase().replace(/:80$/, "") ||
        !enabled.isPrivateOriginHost(origin.hostname)
      )
        return unknownCommand();
      const text = await readUpload(
        `device:${peerKey}`,
        () =>
          readBounded(
            request,
            MAX_LEASE_BODY,
            "INPUT_INVALID",
            new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }),
          ),
        () => response.once("close", () => request.destroy()),
      );
      const parsed = parseUntrustedJson(text);
      if (!parsed.ok) return unknownCommand();
      const project = enabled.project;
      return await queue.run(project, async () => {
        const { db, seal } = await options.projects.open(project);
        const body = await enabled.handle(
          db,
          seal,
          project,
          action,
          parsed.value,
          nowOf(),
        );
        return { status: 200, body };
      });
    } catch {
      return unknownCommand();
    } finally {
      pendingDevices--;
      const left = (pendingDevicesByPeer.get(peerKey) ?? 1) - 1;
      if (left <= 0) pendingDevicesByPeer.delete(peerKey);
      else pendingDevicesByPeer.set(peerKey, left);
    }
  };

  const dispatch = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const rawUrl = request.url ?? "";
    const pathname = rawUrl.split("?", 1)[0] ?? "";
    const queryAt = rawUrl.indexOf("?");
    const search = queryAt >= 0 ? rawUrl.slice(queryAt) : "";
    const route = parseRoute(request.method ?? "", pathname, options.streams);
    if (
      options.deviceRequests &&
      (rawUrl === "/device/request" || rawUrl === "/device/redeem")
    ) {
      const reply = await deviceReply(
        request,
        response,
        rawUrl === "/device/request" ? "request" : "redeem",
      );
      send(request, response, reply, discard);
      return;
    }
    if (route.kind === "healthz") {
      send(request, response, { status: 200, body: { ok: true } }, discard);
      return;
    }
    if (route.kind === "unknown") {
      send(request, response, unknownCommand(route.state), discard);
      return;
    }
    const projectId = route.project;
    const bearer = bearerOf(request);
    const mcp =
      route.kind === "project" && route.route === "mcp" && !route.state;
    if (
      mcp &&
      (request.headers.origin !== undefined ||
        request.headers["x-forge-owner"] !== undefined ||
        request.headers["x-forge-owner-expires"] !== undefined)
    ) {
      send(
        request,
        response,
        refusal("AUTH_FORBIDDEN", "MCP needs a device token"),
        discard,
      );
      return;
    }
    if (mcp) {
      if (bearer === undefined) {
        send(
          request,
          response,
          refusal("AUTH_REQUIRED", "A bearer token is required"),
          discard,
        );
        return;
      }
      if (
        bearer === null ||
        (!options.registry.isAdmin(bearer) && !tokens.wellFormed(bearer))
      ) {
        send(
          request,
          response,
          refusal("AUTH_FORBIDDEN", "MCP needs a device token"),
          discard,
        );
        return;
      }
    }
    if (route.kind === "test-v3" && !options.testV3) {
      send(request, response, unknownCommand(), discard);
      return;
    }
    try {
      const { handle, presented } = await openProject(route, bearer);
      if (mcp && !tokens.wellFormed(presented)) {
        send(
          request,
          response,
          refusal("AUTH_FORBIDDEN", "MCP needs a device token"),
          discard,
        );
        return;
      }
      const routeName =
        route.kind === "test-v3"
          ? route.route === ""
            ? "test-v3"
            : `test-v3/${route.route}`
          : route.route;
      const state = route.kind === "project" && route.state;
      const maxBody = route.kind === "test-v3" ? 8192 : route.maxBody;
      const bodyCode =
        route.kind === "test-v3" ? "INPUT_INVALID" : route.bodyCode;
      const authorizeRequest = async (accepted = false): Promise<ServeAuth> => {
        if (route.kind === "test-v3") {
          if (!options.registry.isAdmin(presented))
            throw fail("AUTH_INVALID", "An admin token is required");
          return { kind: "admin" };
        }
        if (!mcp) return authorize(route, handle, presented, accepted);
        try {
          return await authorize(route, handle, presented, accepted);
        } catch (error) {
          if (
            error instanceof ForgeFailure &&
            error.error.code.startsWith("AUTH_")
          )
            throw fail("AUTH_INVALID", "Token is not valid");
          throw error;
        }
      };
      const finish = async (
        first: ServeAuth | undefined,
        body: string,
      ): Promise<ServeReply> => {
        const auth = await authorizeRequest(first !== undefined);
        if (first !== undefined && auth.kind !== first.kind)
          throw fail("AUTH_INVALID", "Token is not valid");
        if (options.handler === undefined) return unknownCommand(state);
        return options.handler({
          project: projectId,
          route: routeName,
          ...(typeof request.headers["x-forge-label-order"] === "string"
            ? { labelOrderHeader: request.headers["x-forge-label-order"] }
            : {}),
          state,
          body,
          db: handle.db,
          seal: handle.seal,
          auth,
          now: nowOf(),
          method: request.method ?? "",
          search,
          presented,
          ...(route.kind === "project" ? manifestDigestOf(request) : {}),
          ...(routeName === "hold" ? holdDeviceOf(request) : {}),
          ...(routeName === "export" &&
          typeof request.headers.accept === "string"
            ? { accept: request.headers.accept }
            : {}),
        });
      };
      let reply: ServeReply;
      if (request.method === "POST") {
        const first = await queue.run(projectId, async () => {
          const auth = await authorizeRequest();
          return auth;
        });
        const body = await readUpload(
          uploadKey(projectId, first, routeName),
          () => {
            options.onBodyRead?.(routeName);
            return readBounded(request, maxBody, bodyCode);
          },
          () => response.once("close", () => request.destroy()),
        );
        reply = await queue.run(projectId, () => finish(first, body));
      } else {
        reply = await queue.run(projectId, () => finish(undefined, ""));
      }
      if (reply.stream !== undefined) {
        if (closing) {
          await reply.stream.cancel().catch(() => undefined);
          if (!response.destroyed) response.destroy();
          return;
        }
        await sendStream(request, response, reply, {
          drainTimeoutMs: streamDrainTimeoutMs,
          timers,
          active: activeStreams,
        });
      } else send(request, response, reply, discard);
    } catch (cause) {
      const renew = route.route === "token/renew";
      const error =
        renew &&
        !(cause instanceof RenewalUnavailable) &&
        (!(cause instanceof ForgeFailure) || statusOf(cause.error.code) >= 500)
          ? new RenewalUnavailable()
          : cause;
      if (error instanceof ForgeFailure) {
        const state = route.kind === "project" && route.state;
        const failure =
          (mcp || renew) && error.error.code.startsWith("AUTH_")
            ? fail("AUTH_INVALID", "Token is not valid")
            : error;
        send(request, response, fromFailure(failure, state), discard);
        return;
      }
      send(request, response, refusal("INTERNAL", "Internal error"), discard);
    }
  };

  const closeFollowsRequestError = (): void => undefined;
  const server = createServer((request, response) => {
    request.on("error", closeFollowsRequestError);
    const dispatched = dispatch(request, response).catch(() => {
      send(request, response, refusal("INTERNAL", "Internal error"), discard);
    });
    inFlight.add(dispatched);
    void dispatched.then(
      () => {
        inFlight.delete(dispatched);
      },
      () => {
        inFlight.delete(dispatched);
      },
    );
  });

  server.on("upgrade", (request, socket, head) => {
    const swallowSocketError = (): void => undefined;
    socket.on("error", swallowSocketError);
    socket.once("close", () => {
      socket.off("error", swallowSocketError);
    });
    const pending = handleUpgrade(request, socket, head).catch(
      (error: unknown) => {
        if (socket.destroyed) return;
        if (error instanceof ForgeFailure)
          refuseUpgrade(
            socket,
            error.error.code === "STORAGE_LIMIT_EXCEEDED"
              ? 429
              : statusOf(error.error.code),
            error.error.code,
            error.error.message,
          );
        else refuseUpgrade(socket, 500, "INTERNAL", "Internal error");
      },
    );
    inFlight.add(pending);
    void pending.then(
      () => {
        inFlight.delete(pending);
      },
      () => {
        inFlight.delete(pending);
      },
    );
  });

  const drainRequests = async (): Promise<void> => {
    await queue.drain();
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
      await queue.drain();
    }
  };

  const performClose = async (): Promise<void> => {
    serverClosed ??= new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
    server.closeIdleConnections?.();
    cancelDiscards();
    cancelStreams();
    const errors: unknown[] = [];
    timers.clearInterval(timerHandle);
    unsubscribePush?.();
    unsubscribePush = undefined;
    unsubscribeRevoke?.();
    unsubscribeRevoke = undefined;
    try {
      await closeSyncSockets();
    } catch (error) {
      errors.push(error);
    }
    try {
      await drainRequests();
    } catch (error) {
      errors.push(error);
    }
    try {
      await closeSyncSockets();
    } catch (error) {
      errors.push(error);
    }
    if (options.sockets !== undefined) {
      try {
        await options.sockets.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (!projectsClosed) {
      try {
        await options.projects.closeAll();
        projectsClosed = true;
      } catch (error) {
        errors.push(error);
      }
      knownHandles.clear();
    }
    if (!registryClosed) {
      try {
        await options.closeRegistry?.();
        registryClosed = true;
      } catch (error) {
        errors.push(error);
      }
    }
    cancelDiscards();
    cancelStreams();
    server.closeIdleConnections?.();
    try {
      await serverClosed;
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(errors, "Failed to close serve server");
  };

  return {
    listen(port, host = "127.0.0.1") {
      return new Promise((resolve, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
          server.off("error", rejectListen);
          const address = server.address();
          if (address === null || typeof address === "string") {
            rejectListen(new Error("Serve listener has no TCP address"));
            return;
          }
          resolve({ port: address.port, host: address.address });
        });
      });
    },
    close() {
      closePromise ??= performClose().catch((error: unknown) => {
        closePromise = undefined;
        throw error;
      });
      return closePromise;
    },
  };
}
