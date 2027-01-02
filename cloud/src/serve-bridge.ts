import { strongKey } from "../../src/contract/strong-key.ts";
import {
  createHash,
  timingSafeEqual as timingSafeEqualBytes,
} from "node:crypto";
import {
  checkStoredFormat,
  type ReadableStorage,
  stampFormat,
  WORKER_FORMAT_VERSION,
} from "./format-guard.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestValue } from "../../src/core/config/pointer.ts";
import type { SqlDatabase, SqlValue } from "../../src/ports/store.ts";
import { isStreamRoute } from "../../src/serve/router.ts";
import { streamReply } from "./stream-route.ts";
import {
  RenewalUnavailable,
  unknownCommand,
  fail,
  statusOf,
  type ServeReply,
} from "../../src/serve/errors.ts";
import type {
  DeviceIdentity,
  DeviceTokenIssuer,
  IssuedDeviceToken,
} from "../../src/serve/tokens.ts";
import {
  DEFAULT_INVITE_TTL_MS,
  DIRECTORY_SCHEMA,
  INVITES,
  admitInviteInput,
  approverRole,
  approverRoleReadOnly,
  listInvites,
  listMembers,
  mintInvite,
  redeemInvite,
  revokeInvite,
  revokeMember as revokeDirectoryMember,
  roleAllows,
  type MemberRole,
} from "./auth/directory.ts";
import {
  commandRateLimitResponse,
  createCommandRateLimiter,
  type CommandRateLimitOptions,
} from "./command-rate-limit.ts";
import { composeGithub } from "./github-compose.ts";
import { commandKind } from "./issue-commands.ts";
import type { ReceiptPrincipal } from "./issue-request-id.ts";
import { Project } from "./project.ts";
import type { DurableStorage } from "./store.ts";
import {
  approverOf,
  isReservedDevice,
  same,
  sha256,
  tokenParts,
  wellFormed,
  type DeviceInput as CloudDeviceInput,
} from "./tokens.ts";
import {
  compactProfileTools,
  parseToolListProfile,
  withCatalogProfile,
} from "./mcp-catalog.ts";
import { PINNED_ALL_MCP_TOOLS } from "./mcp-pinned-tools.ts";
import { mcpCommandBody } from "./mcp-project.ts";
import { mcpRpc, type McpRun } from "./mcp-rpc.ts";
import { archivedCheck, checkpointV3 } from "./v3-checkpoint.ts";
import { orientSnapshot } from "./v3-orient-claim.ts";
import { commandV3, prepareCloseProof } from "./v3-commands.ts";
import { guardedCheckpoint, maintainV3, upkeepDue } from "./v3-maintenance.ts";
import {
  createPresence,
  PRESENCE_MAX_ENTRIES,
  PRESENCE_TTL_MS,
} from "./v3-presence.ts";
import {
  EXPORT_JSON_CONTENT_TYPE,
  EXPORT_STREAM_CONTENT_TYPE,
  createExportJsonStream,
  createExportNdjsonStream,
  wantsExportStream,
} from "./v3-export-stream.ts";
import { exportIdentityOf } from "./v3-portable.ts";
import { holdRequestOf, readV3Hold, setV3Hold } from "./v3-hold.ts";
import {
  bindProjectIdentity,
  provisionIdentityOf,
} from "./v3-project-identity.ts";
import {
  promoteV3,
  resumeV3,
  serveAdminAuthority,
  serveAdminPromotionMatches,
} from "./v3-promote.ts";
import { restoreV3Page } from "./v3-restore.ts";
import { rotateStreamEpoch } from "./stream-store.ts";
import {
  verifyDevice,
  requestDevice,
  redeemDevice,
} from "./serve-device-requests.ts";
export { issueTicket as issueDeviceTicket } from "./serve-device-requests.ts";
import { rotateApproval, forgetApprovals } from "./serve-approvals.ts";
export {
  approve as approveDevice,
  cancelTicket as cancelDeviceTicket,
  deny as denyDevice,
  openApprovals as openDeviceApprovals,
  pending as pendingDevices,
} from "./serve-approvals.ts";
import { signToken, sealOf, type Seal } from "./v3-seal.ts";
import { verifyRestoreV3 } from "./v3-verify-restore.ts";
import {
  isDigest,
  PROMOTE_OPERATION,
  RESUME_OPERATION,
} from "./v3-authority.ts";
import {
  V3_TOKENS,
  COMMITS,
  ROOT,
  assertV3WriteOpen,
  hasV3Root,
  leaseV3,
  provisionV3,
  readV3GlobalControl,
  readV3Value,
  recoverV3,
  unavailable,
  viewV3,
  type V3Image,
} from "./v3-store.ts";
import { changedIds, syncEpoch } from "./v3-push.ts";
import {
  authenticV3Token,
  authorizeV3Token,
  insertV3Token,
  authorizeV3TokenReadOnly,
  liveV3Token,
  renewal,
  issueV3Token,
  prepareV3Token,
  type RetireTokens,
  revokeV3Token,
  revokeV3TokensByApprover,
  tokenInventoryReadOnly,
  V3_MAX_TTL_MS,
} from "./v3-tokens.ts";

const subtle = globalThis.crypto.subtle as unknown as {
  timingSafeEqual?: (a: ArrayBufferView, b: ArrayBufferView) => boolean;
};

function installSubtleTimingSafeEqual(): void {
  if (typeof subtle.timingSafeEqual === "function") return;
  subtle.timingSafeEqual = (a, b) => {
    const left = Buffer.from(a.buffer, a.byteOffset, a.byteLength);
    const right = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    return (
      left.byteLength === right.byteLength && timingSafeEqualBytes(left, right)
    );
  };
}

installSubtleTimingSafeEqual();

export type V3Auth =
  { readonly kind: "admin" } | ({ readonly kind: "device" } & DeviceIdentity);

export interface V3Call {
  readonly project: string;
  readonly route: string;
  readonly state: boolean;
  readonly body: string;
  readonly db: SqlDatabase;
  readonly seal: string;
  readonly auth: V3Auth;
  readonly now: number;
  readonly method: string;
  readonly search: string;
  readonly presented: string | undefined;
  readonly labelOrderHeader?: string;
  readonly manifestDigest?: string;
  readonly holdDevice?: string;
  readonly accept?: string;
}

export interface V3HostOptions {
  readonly prefix?: string;
  readonly env?: unknown;
  readonly commandRateLimit?: CommandRateLimitOptions;
}

export interface SyncPush {
  readonly project: string;
  readonly db: SqlDatabase;
  readonly epoch: string;
  readonly head: number;
  readonly issues: readonly string[];
}

export interface SyncRevoke {
  readonly project: string | undefined;
  readonly db: SqlDatabase;
  readonly replaced?: boolean;
  readonly tokenIds: readonly string[];
}

export type SyncCatchUp =
  | { readonly kind: "current"; readonly epoch: string; readonly head: number }
  | {
      readonly kind: "changed";
      readonly epoch: string;
      readonly head: number;
      readonly issues: readonly string[];
    }
  | { readonly kind: "restored" }
  | { readonly kind: "bad-frame" };

export type SyncTokenState = "live" | "revoked" | "expired" | "missing";

export interface V3Sync {
  info(
    db: SqlDatabase,
    seal: string,
  ): { readonly epoch: string; readonly head: number } | undefined;
  catchUp(
    db: SqlDatabase,
    seal: string,
    project: string,
    hello: { readonly epoch: string; readonly head: number },
  ): SyncCatchUp;
  tokenState(
    db: SqlDatabase,
    seal: string,
    tokenId: string,
    now: number,
  ): SyncTokenState;
  touch(
    db: SqlDatabase,
    seal: string,
    identity: { readonly device: string; readonly session: string | null },
    now: number,
  ): void;
  sweep(db: SqlDatabase, seal: string, now: number): number;
  rotateEpoch(db: SqlDatabase): void;
  onPush(listener: (push: SyncPush) => void): () => void;
  onRevoke(listener: (revoke: SyncRevoke) => void): () => void;
}

export interface V3Host {
  readonly streams: boolean;
  readonly handler: (call: V3Call) => Promise<ServeReply>;
  readonly tokens: DeviceTokenIssuer;
  readonly sync: V3Sync;
  readonly checkpoint: (db: SqlDatabase, seal: string) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

type Presence = ReturnType<typeof createPresence>;

interface SyncHistoryEvent {
  readonly head: number;
  readonly issues: readonly string[];
}

interface HostState {
  image: V3Image | undefined;
  readonly presence: Presence;
  readonly storage: DurableStorage;
  readonly db: SqlDatabase;
  readonly history: SyncHistoryEvent[];
  historyFloor: number | undefined;
  project: string | undefined;
  clearedHead: number | undefined;
  directoryReady: boolean;
}

const SYNC_HISTORY_CAP = 512;
type LiveToken = ReturnType<typeof authorizeV3Token>;

const states = new WeakMap<SqlDatabase, HostState>();

type ServeSeal = Seal & { readonly text: string };

export function sealFor(seal: string): ServeSeal {
  const scope = createHash("sha256").update(seal, "utf8").digest("hex");
  return {
    ...sealOf({ V3_SEAL_KEY: seal }, { toString: () => scope }),
    text: seal,
  };
}

const retireFor =
  (db: SqlDatabase, seal: ServeSeal): RetireTokens =>
  (hashes, now) =>
    forgetApprovals(db, seal.text, hashes, now);

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function numericValue(value: SqlValue): SqlValue {
  if (typeof value !== "bigint") return value;
  if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT)
    throw fail("UNAVAILABLE", "Stored integer is outside the safe range");
  return Number(value);
}

const numericRow = (row: Record<string, SqlValue>): Record<string, SqlValue> =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, numericValue(value)]),
  );

export function savepointTransactions(db: SqlDatabase): SqlDatabase {
  let depth = 0;
  let counter = 0;
  const wrapped: SqlDatabase = {
    exec: (sql) => db.exec(sql),
    run: (sql, params) => db.run(sql, params),
    get: (sql, params) => {
      const row = db.get(sql, params);
      return row === undefined ? undefined : numericRow(row);
    },
    all: (sql, params) => db.all(sql, params).map((row) => numericRow(row)),
    ...(db.prepare === undefined
      ? {}
      : {
          prepare: (sql: string, params: readonly SqlValue[] = []) => {
            const prepared = db.prepare?.(sql, params);
            if (prepared === undefined)
              throw new Error("Prepared statements are unavailable");
            return {
              columnCount: prepared.columnCount,
              all: () => prepared.all().map((row) => numericRow(row)),
              run: () => prepared.run(),
            };
          },
        }),
    transaction: (body) => {
      if (depth === 0) {
        depth = 1;
        try {
          return db.transaction(body);
        } finally {
          depth = 0;
        }
      }
      counter += 1;
      const name = `forge_serve_sp_${counter}`;
      db.exec(`SAVEPOINT ${name}`);
      depth += 1;
      try {
        const result = body();
        db.exec(`RELEASE ${name}`);
        return result;
      } catch (error) {
        try {
          db.exec(`ROLLBACK TO ${name}`);
          db.exec(`RELEASE ${name}`);
        } catch {
          throw error;
        }
        throw error;
      } finally {
        depth -= 1;
      }
    },
  };
  return wrapped;
}

const KV_TABLE = "forge_serve_kv";
export const serveKvSchema = `${KV_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
const SYNC_EPOCH_SALT_KEY = "sync_epoch_salt";

function epochFor(state: HostState, image: Pick<V3Image, "root">): string {
  const base = syncEpoch(image.root);
  const row = state.db.get(`SELECT value FROM ${KV_TABLE} WHERE key=?`, [
    SYNC_EPOCH_SALT_KEY,
  ]);
  if (row === undefined) return base;
  const salt = JSON.parse(String(row.value)) as unknown;
  if (typeof salt !== "string" || salt === "")
    throw fail("UNAVAILABLE", "Sync epoch salt is malformed");
  return `sha256:${createHash("sha256").update(`${base}:${salt}`, "utf8").digest("hex")}`;
}

const rootBodies = new WeakMap<V3Image["root"], string>();

function rootBodyOf({ root }: V3Image): string {
  let body = rootBodies.get(root);
  if (body === undefined) {
    body = canonicalJson(root);
    rootBodies.set(root, body);
  }
  return body;
}

function isDurable(db: SqlDatabase, image: V3Image): boolean {
  try {
    const row = db.get(
      `SELECT (SELECT sequence FROM ${COMMITS} ORDER BY sequence DESC LIMIT 1) AS sequence FROM ${ROOT} WHERE id=1 AND body=?`,
      [rootBodyOf(image)],
    );
    return (
      row !== undefined &&
      Math.max(image.root.coveredHead, Number(row.sequence ?? 0)) === image.head
    );
  } catch {
    return false;
  }
}

function changedIssueIds(
  keys: Iterable<string>,
  prefix: string,
): readonly string[] {
  const ids = new Set<string>(changedIds(keys, prefix));
  for (const key of keys)
    if (key.startsWith("issue:")) {
      const id = key.slice("issue:".length);
      if (id.startsWith(`${prefix}-`)) ids.add(id);
    }
  return [...ids].sort(
    (a, b) => Number(a.split("-").at(-1)) - Number(b.split("-").at(-1)),
  );
}

function storageBinding(
  binding: string | number | null | ArrayBuffer,
): SqlValue {
  return binding instanceof ArrayBuffer ? new Uint8Array(binding) : binding;
}

let eagerExecSavepointCounter = 0;

function isMultiStatement(sql: string): boolean {
  let mode:
    | "code"
    | "single"
    | "double"
    | "backtick"
    | "bracket"
    | "lineComment"
    | "blockComment" = "code";
  let sawSeparator = false;
  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index]!;
    const next = sql[index + 1];
    if (mode === "single") {
      if (char === "'" && next === "'") index += 1;
      else if (char === "'") mode = "code";
      continue;
    }
    if (mode === "double") {
      if (char === '"' && next === '"') index += 1;
      else if (char === '"') mode = "code";
      continue;
    }
    if (mode === "backtick") {
      if (char === "`" && next === "`") index += 1;
      else if (char === "`") mode = "code";
      continue;
    }
    if (mode === "bracket") {
      if (char === "]") mode = "code";
      continue;
    }
    if (mode === "lineComment") {
      if (char === "\n") mode = "code";
      continue;
    }
    if (mode === "blockComment") {
      if (char === "*" && next === "/") {
        mode = "code";
        index += 1;
      }
      continue;
    }
    if (char === "-" && next === "-") {
      mode = "lineComment";
      index += 1;
    } else if (char === "/" && next === "*") {
      mode = "blockComment";
      index += 1;
    } else if (char === ";") {
      sawSeparator = true;
    } else if (sawSeparator && /\s/.test(char) === false) {
      return true;
    } else if (char === "'") {
      mode = "single";
    } else if (char === '"') {
      mode = "double";
    } else if (char === "`") {
      mode = "backtick";
    } else if (char === "[") {
      mode = "bracket";
    }
  }
  return false;
}

function eagerExec(
  db: SqlDatabase,
  sql: string,
  bindings: readonly (string | number | null | ArrayBuffer)[],
): Record<string, unknown>[] {
  const params = bindings.map(storageBinding);
  if (params.length === 0 && isMultiStatement(sql)) {
    eagerExecSavepointCounter += 1;
    const name = `forge_serve_exec_sp_${eagerExecSavepointCounter}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      db.exec(sql);
      db.exec(`RELEASE ${name}`);
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
      } catch {
        throw error;
      }
      throw error;
    }
    return [];
  }
  if (db.prepare !== undefined) {
    const prepared = db.prepare(sql, params);
    if (prepared.columnCount > 0)
      return prepared.all().map((row) => ({ ...row }));
    prepared.run();
    return [];
  }
  return db.all(sql, params).map((row) => ({ ...row }));
}

function jsonText(value: unknown): string {
  const seen = new Set<object>();
  const visit = (item: unknown): void => {
    if (item === null || typeof item === "string" || typeof item === "boolean")
      return;
    if (typeof item === "number") {
      if (!Number.isFinite(item))
        throw new TypeError("value must be a JSON value");
      return;
    }
    if (Array.isArray(item)) {
      if (seen.has(item)) throw new TypeError("value must be a JSON value");
      seen.add(item);
      for (const entry of item) visit(entry);
      seen.delete(item);
      return;
    }
    if (typeof item === "object") {
      const prototype: unknown = Object.getPrototypeOf(item);
      if (
        (prototype !== Object.prototype && prototype !== null) ||
        seen.has(item)
      )
        throw new TypeError("value must be a JSON value");
      seen.add(item);
      for (const entry of Object.values(item)) visit(entry);
      seen.delete(item);
      return;
    }
    throw new TypeError("value must be a JSON value");
  };
  visit(value);
  return JSON.stringify(value);
}

export function serveStorageFor(db: SqlDatabase): DurableStorage {
  return storageState(db).storage;
}

export function checkServeFormat(storage: ReadableStorage, version?: number) {
  const format = checkStoredFormat(storage, version);
  if (!format.ok)
    throw new ForgeFailure({
      code: "UNAVAILABLE",
      message: format.message,
      retry: "safe",
    });
}

function checkFormat(db: SqlDatabase) {
  checkServeFormat({
    sql: {
      exec: (sql, ...bindings) => ({
        toArray: () => eagerExec(db, sql, bindings),
      }),
    },
  });
}

function stateFor(db: SqlDatabase): HostState {
  const state = storageState(db);
  checkServeFormat(state.storage);
  return state;
}

function storageState(db: SqlDatabase): HostState {
  const found = states.get(db);
  if (found !== undefined) return found;
  const wrapped = savepointTransactions(db);
  const storage: DurableStorage = {
    sql: {
      exec: (sql, ...bindings) => {
        const rows = eagerExec(wrapped, sql, bindings);
        return { toArray: () => rows.map((row) => ({ ...row })) };
      },
    },
    transactionSync: (body) => wrapped.transaction(body),
    kv: {
      put(key, value) {
        wrapped.run(
          `INSERT OR REPLACE INTO ${KV_TABLE} (key, value) VALUES (?, ?)`,
          [key, jsonText(value)],
        );
      },
    },
    get(key) {
      const row = wrapped.get(`SELECT value FROM ${KV_TABLE} WHERE key=?`, [
        key,
      ]);
      if (row === undefined) return Promise.resolve(undefined);
      return Promise.resolve(JSON.parse(String(row.value)) as unknown);
    },
    put(key, value) {
      try {
        if (value === undefined)
          wrapped.run(`DELETE FROM ${KV_TABLE} WHERE key=?`, [key]);
        else storage.kv.put(key, value);
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      return Promise.resolve();
    },
    delete(key) {
      const result = wrapped.run(`DELETE FROM ${KV_TABLE} WHERE key=?`, [key]);
      return Promise.resolve(result.changes > 0);
    },
    sync() {
      return Promise.resolve();
    },
  };
  wrapped.exec(`CREATE TABLE IF NOT EXISTS ${serveKvSchema}`);
  const state: HostState = {
    image: undefined,
    presence: createPresence({
      ttlMs: PRESENCE_TTL_MS,
      maxEntries: PRESENCE_MAX_ENTRIES,
    }),
    storage,
    db: wrapped,
    history: [],
    historyFloor: undefined,
    project: undefined,
    clearedHead: undefined,
    directoryReady: false,
  };
  states.set(db, state);
  return state;
}

const checkFor = (db: SqlDatabase) =>
  archivedCheck(db, {
    admit: Project.admitLeaseRequest,
    failure: unavailable,
  });

function adoptRecoveredImage(
  state: HostState,
  image: V3Image,
  previousHeadOverride?: number,
): V3Image {
  const previousHead =
    state.image?.head ?? state.clearedHead ?? previousHeadOverride;
  if (
    previousHead !== undefined &&
    image.head > previousHead &&
    !state.history.some((event) => event.head === image.head)
  ) {
    state.history.length = 0;
    state.historyFloor = image.head;
  }
  state.image = image;
  state.clearedHead = undefined;
  if (state.historyFloor === undefined) state.historyFloor = image.head;
  return image;
}

function imageFor(db: SqlDatabase, seal: Seal, state: HostState): V3Image {
  if (
    state.image === undefined ||
    state.image.stale ||
    !isDurable(db, state.image)
  )
    return adoptRecoveredImage(state, recoverV3(db, seal, checkFor(db)));
  return state.image;
}

function ensureRoot(
  db: SqlDatabase,
  seal: Seal,
  state: HostState,
  binding?: { readonly project: string; readonly identity: string },
): V3Image {
  if (hasV3Root(db)) {
    if (binding !== undefined)
      bindProjectIdentity(db, seal, binding.project, binding.identity);
    return imageFor(db, seal, state);
  }
  state.presence.clear();
  stampFormat(db, WORKER_FORMAT_VERSION);
  state.image = provisionV3(db, seal, false, checkFor(db), binding);
  if (state.historyFloor === undefined) state.historyFloor = state.image.head;
  return state.image;
}

export async function handleDeviceRequest(
  db: SqlDatabase,
  seal: string,
  project: string,
  action: "request" | "redeem",
  input: unknown,
  now: number,
): Promise<
  | { id: string; expiresAt: number; fingerprint: string }
  | { token: string }
  | {
      token: string;
      id: string;
      device: string;
      session: string;
      expiresAt: number;
    }
> {
  if (action === "request") return requestDevice(db, seal, project, input, now);
  const ticket =
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    Object.keys(input).length === 4;
  const issued = await redeemDevice(db, seal, project, input, now, () =>
    prepareServeToken(db, seal),
  );
  return ticket
    ? {
        token: issued.token,
        id: String(issued.id),
        device: String(issued.device),
        session: String(issued.session),
        expiresAt: now + V3_MAX_TTL_MS,
      }
    : { token: issued.token };
}

export async function prepareServeToken(db: SqlDatabase, sealText: string) {
  const seal = sealFor(sealText);
  const prepared = await prepareV3Token();
  return (input: CloudDeviceInput, now: number, publicKey?: string) => {
    const cached = states.has(db);
    try {
      const state = stateFor(db);
      ensureRoot(state.db, seal, state);
      const retire = retireFor(state.db, seal);
      const bind =
        publicKey === undefined
          ? undefined
          : () =>
              JSON.stringify({
                publicKey,
                created: now,
                epoch: epochFor(state, imageFor(state.db, seal, state)),
              });
      return insertV3Token(
        state.db,
        seal,
        prepared,
        input,
        now,
        null,
        retire,
        bind,
      );
    } finally {
      if (!cached) states.delete(db);
    }
  };
}

const summaryOf = (image: V3Image): Record<string, unknown> => ({
  format: image.root.format,
  generation: image.root.generation,
  coveredHead: image.root.coveredHead,
  eventWatermark: image.root.eventWatermark,
  counts: image.root.counts,
  image: { head: image.head, eventWatermark: image.eventWatermark },
});

async function checkpointDb(
  db: SqlDatabase,
  seal: Seal,
  state: HostState,
  minimumBuckets?: number,
) {
  const beforeHead = state.image?.head;
  if (state.image !== undefined && !isDurable(db, state.image)) {
    state.clearedHead = beforeHead;
    state.image = undefined;
  }
  return guardedCheckpoint(state.storage, () =>
    checkpointV3(
      db,
      seal,
      state.storage,
      state.image,
      (image) => {
        if (image === undefined) {
          state.clearedHead = state.image?.head ?? beforeHead;
          state.image = undefined;
          return;
        }
        adoptRecoveredImage(state, image, beforeHead);
      },
      Project.admitLeaseRequest,
      undefined,
      undefined,
      undefined,
      undefined,
      minimumBuckets,
    ),
  );
}

async function maintain(
  db: SqlDatabase,
  seal: ServeSeal,
  state: HostState,
  now: number,
): Promise<void> {
  if (!hasV3Root(db)) return;
  try {
    await maintainV3({
      db,
      seal,
      storage: state.storage,
      image: state.image,
      retire: retireFor(db, seal),
      checkpoint: (options) =>
        checkpointDb(db, seal, state, options?.minimumBuckets),
      now,
    });
  } catch {
    return;
  }
}

export function recordPush(
  state: HostState,
  image: V3Image,
  head: number,
  context: {
    readonly project: string;
    readonly prefix: string;
    readonly db: SqlDatabase;
  },
  emitPush: (push: SyncPush) => void,
): void {
  try {
    if (image.changed.size === 0) return;
    const keys = [...image.changed];
    const issues = changedIssueIds(keys, context.prefix);
    const epoch = epochFor(state, image);
    if (issues.length === 0) {
      for (const key of keys) image.changed.delete(key);
      return;
    }
    if (state.historyFloor === undefined) state.historyFloor = head;
    state.history.push({ head: image.head, issues });
    while (state.history.length > SYNC_HISTORY_CAP) {
      const evicted = state.history.shift();
      if (evicted !== undefined) state.historyFloor = evicted.head;
    }
    for (const key of keys) image.changed.delete(key);
    emitPush({
      project: context.project,
      db: context.db,
      epoch,
      head: image.head,
      issues,
    });
  } catch {
    return;
  }
}

async function afterWrite(
  db: SqlDatabase,
  seal: ServeSeal,
  state: HostState,
  image: V3Image | undefined,
  head: number,
  now: number,
  context:
    | {
        readonly project: string;
        readonly prefix: string;
        readonly db: SqlDatabase;
      }
    | undefined,
  emitPush: (push: SyncPush) => void,
): Promise<void> {
  if (image !== undefined && context !== undefined)
    recordPush(state, image, head, context, emitPush);
  if (image !== undefined && (image.head !== head || upkeepDue(image)))
    await maintain(db, seal, state, now);
}

function object(body: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw fail("INPUT_INVALID", "body must be JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw fail("INPUT_INVALID", "body must be a JSON object");
  return parsed as Record<string, unknown>;
}

function text(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value === "")
    throw fail("INPUT_INVALID", `${key} must be a non-empty string`);
  return value;
}

const PROMOTION_MISMATCH =
  "The activation digest does not match the stored promotion";

function activationDigestOf(body: string): string {
  const input = object(body);
  const value = input.activationDigest;
  if (Object.keys(input).length !== 1 || !isDigest(value))
    throw fail("INPUT_INVALID", "activationDigest must be the only digest");
  return value;
}

function optional(input: Record<string, unknown>, key: string): string | null {
  return input[key] === undefined || input[key] === null
    ? null
    : text(input, key);
}

function approverField(input: Record<string, unknown>): {
  readonly approver?: string;
} {
  if (input.approver === undefined || input.approver === null) return {};
  const approver = text(input, "approver");
  if (!/^[0-9a-f]{64}$/.test(approver))
    throw fail("INPUT_INVALID", "approver must be 64 lowercase hex characters");
  return { approver };
}

function deviceFields(input: Record<string, unknown>): CloudDeviceInput {
  const ttlMs = input.ttlMs;
  if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs <= 0)
    throw fail("INPUT_INVALID", "ttlMs must be a positive safe integer");
  if (ttlMs > V3_MAX_TTL_MS)
    throw fail("INPUT_INVALID", "ttlMs must be within 7 days");
  const device = text(input, "device");
  if (isReservedDevice(device))
    throw fail("INPUT_INVALID", "device label is reserved");
  return {
    device,
    session: text(input, "session"),
    agent: optional(input, "agent"),
    harness: optional(input, "harness"),
    ttlMs,
    ...approverField(input),
  };
}

const REDEMPTION_KEYS: ReadonlySet<string> = new Set([
  "issuer",
  "secret",
  "subject",
]);

function redemptionFields(input: Record<string, unknown>): {
  readonly secret: string;
  readonly issuer: string;
  readonly subject: string;
} {
  const keys = Object.keys(input);
  if (
    keys.length !== REDEMPTION_KEYS.size ||
    keys.some((key) => !REDEMPTION_KEYS.has(key))
  )
    throw fail(
      "INPUT_INVALID",
      "body must contain exactly issuer, secret and subject",
    );
  return {
    secret: text(input, "secret"),
    issuer: text(input, "issuer"),
    subject: text(input, "subject"),
  };
}

async function inviteProjectMatches(
  db: SqlDatabase,
  project: string,
  secret: string,
): Promise<boolean> {
  const row = db.get(`SELECT project FROM ${INVITES} WHERE hash=?`, [
    await sha256(secret),
  ]);
  return row?.project === project;
}

export const prefixFor = (options: V3HostOptions, project: string): string => {
  if (options.prefix !== undefined) return options.prefix;
  const derived = project
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return derived === "" ? "work" : derived;
};

function ensureDirectory(state: HostState): void {
  if (state.directoryReady) return;
  state.db.transaction(() => {
    for (const statement of DIRECTORY_SCHEMA) state.db.run(statement);
  });
  state.directoryReady = true;
}

const DEVICE_REVOCATION_UNAVAILABLE = {
  code: "UNAVAILABLE",
  message: "Device token revocation unavailable",
  retry: "never",
} as const;

const deviceRevocationError = (error: unknown) => ({
  ok: false,
  error:
    error instanceof ForgeFailure ? error.error : DEVICE_REVOCATION_UNAVAILABLE,
});

const okReply = (status: number, value: unknown): ServeReply => ({
  status,
  body: { ok: true, value },
});

const SERVE_MCP_TOOLS = compactProfileTools(PINNED_ALL_MCP_TOOLS);
const SERVE_MCP_READ_TOOLS = SERVE_MCP_TOOLS.filter(
  (tool) => tool.annotations.readOnlyHint,
);
const MCP_WRITE_REFUSAL = {
  code: "AUTH_FORBIDDEN",
  message: "MCP serves read-only tools",
  retry: "never",
} as const satisfies ForgeFailure["error"];

const mcpFailure = (error: ForgeFailure["error"]): Response =>
  Response.json(
    { ok: false, status: "FAIL", error, warnings: [] },
    { status: statusOf(error.code) },
  );

async function mcpServeReply(response: Response): Promise<ServeReply> {
  const text = await response.text();
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return {
    status: response.status,
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
  };
}

async function freshToken(
  call: V3Call,
  db: SqlDatabase,
  seal: Seal,
  now: number,
): Promise<LiveToken> {
  if (call.presented === undefined)
    throw fail("AUTH_FORBIDDEN", "Commands need a device token");
  const parts = await tokenParts(call.presented);
  return authorizeV3Token(db, seal, parts, now);
}

export function listDevices(raw: SqlDatabase, text: string) {
  const db = savepointTransactions(raw);
  const seal = sealFor(text);
  if (!hasV3Root(db)) return [];
  return tokenInventoryReadOnly(db, seal).map(({ fields: t }) => ({
    id: t.id,
    name: t.device,
    created: object(renewal(db, seal, t.id) ?? "{}").created ?? null,
    expires: t.expiresAt,
    revoked: t.revokedAt,
  }));
}
export function createV3Host(options: V3HostOptions = {}): V3Host {
  installSubtleTimingSafeEqual();
  const commandRateLimits = new Map<
    string,
    ReturnType<typeof createCommandRateLimiter>
  >();
  const commandRateLimitFor = (project: string) => {
    const found = commandRateLimits.get(project);
    if (found !== undefined) return found;
    const created = createCommandRateLimiter(options.commandRateLimit ?? {});
    commandRateLimits.set(project, created);
    return created;
  };
  const pushListeners = new Set<(push: SyncPush) => void>();
  const revokeListeners = new Set<(revoke: SyncRevoke) => void>();
  let hostClosed = false;
  const emitPush = (push: SyncPush): void => {
    if (hostClosed) return;
    for (const listener of pushListeners) {
      try {
        listener(push);
      } catch {
        continue;
      }
    }
  };
  const emitRevoke = (revoke: SyncRevoke): void => {
    if (hostClosed) return;
    for (const listener of revokeListeners) {
      try {
        listener(revoke);
      } catch {
        continue;
      }
    }
  };
  const env = (options.env ?? {}) as Record<string, unknown>;
  let ownerApprover: Promise<string> | undefined;
  const configuredOwner = async (approver: string): Promise<boolean> => {
    if (
      typeof env.CLERK_ISSUER !== "string" ||
      env.CLERK_ISSUER === "" ||
      typeof env.FORGE_OWNER_SUBJECT !== "string" ||
      env.FORGE_OWNER_SUBJECT === ""
    )
      return false;
    ownerApprover ??= approverOf({
      issuer: env.CLERK_ISSUER,
      subject: env.FORGE_OWNER_SUBJECT,
    });
    return same(approver, await ownerApprover);
  };
  const grantedRole = (role: MemberRole | undefined): MemberRole => {
    if (role === undefined)
      throw fail(
        "AUTH_FORBIDDEN",
        "Membership is no longer granted for this project",
      );
    return role;
  };
  const assertApproverCurrent = async (
    state: HostState,
    project: string,
    approver: string | null,
  ): Promise<MemberRole | undefined> => {
    if (approver === null) return undefined;
    if (await configuredOwner(approver)) return "owner";
    ensureDirectory(state);
    return grantedRole(approverRole(state.db, project, approver));
  };
  const memberAdmin = async (
    call: V3Call,
    state: HostState,
    seal: Seal,
  ): Promise<{
    readonly role: MemberRole;
    readonly approver?: string;
    readonly recheck: () => void;
  }> => {
    if (call.auth.kind === "admin")
      return { role: "owner", recheck: () => undefined };
    if (call.presented === undefined || !wellFormed(call.presented))
      throw fail(
        "AUTH_FORBIDDEN",
        "Member administration needs a device token",
      );
    const parts = await tokenParts(call.presented);
    const verify = () => authorizeV3Token(state.db, seal, parts, Date.now());
    const checked = verify();
    if (checked.approver === null)
      throw fail("AUTH_FORBIDDEN", "Owner or admin role is required");
    const configured = await configuredOwner(checked.approver);
    const role = configured
      ? "owner"
      : await assertApproverCurrent(state, call.project, checked.approver);
    if (role === undefined || !roleAllows(role, "manage_members"))
      throw fail("AUTH_FORBIDDEN", "Owner or admin role is required");
    return {
      role,
      ...(configured ? {} : { approver: checked.approver }),
      recheck: () => void verify(),
    };
  };
  const tokens: DeviceTokenIssuer = {
    wellFormed: (presented) => wellFormed(presented),
    async issue(db, sealText, input, now) {
      if (
        !Number.isSafeInteger(input.ttlMs) ||
        input.ttlMs <= 0 ||
        input.ttlMs > V3_MAX_TTL_MS
      )
        throw fail("INPUT_INVALID", "ttlMs must be within 7 days");
      const seal = sealFor(sealText);
      const state = stateFor(db);
      ensureRoot(state.db, seal, state);
      if (input.publicKey !== undefined && !strongKey(input.publicKey))
        throw fail("INPUT_INVALID", "Invalid device public key");
      const issued = insertV3Token(
        state.db,
        seal,
        await prepareV3Token(),
        {
          device: input.device,
          session: input.session,
          agent: input.agent ?? null,
          harness: input.harness ?? null,
          ttlMs: input.ttlMs,
        },
        now,
        null,
        retireFor(state.db, seal),
        input.publicKey === undefined
          ? undefined
          : () =>
              JSON.stringify({
                publicKey: input.publicKey,
                created: now,
                epoch: epochFor(state, imageFor(state.db, seal, state)),
              }),
      );
      return {
        id: String(issued.id),
        token: String(issued.token),
        tokenId: String(issued.id),
        device: String(issued.device),
        session: input.session,
        expiresAt: now + input.ttlMs,
      } satisfies IssuedDeviceToken;
    },
    revoke(db, sealText, id, now) {
      if (!hasV3Root(db)) throw fail("INPUT_INVALID", "No such device token");
      const seal = sealFor(sealText);
      const state = stateFor(db);
      revokeV3Token(
        state.db,
        seal,
        id,
        now,
        () => imageFor(state.db, seal, state),
        (device, session) => state.presence.drop(device, session),
        retireFor(state.db, seal),
      );
      emitRevoke({ project: undefined, db, tokenIds: [id] });
      if (state.project !== undefined) {
        const image = imageFor(state.db, seal, state);
        recordPush(
          state,
          image,
          image.head,
          {
            project: state.project,
            prefix: prefixFor(options, state.project),
            db,
          },
          emitPush,
        );
      }
      return { id };
    },
    checkFormat,
    async authorize(db, sealText, presented, now, project) {
      const parts = await tokenParts(presented);
      const readable = states.get(db)?.db ?? savepointTransactions(db);
      const token = authorizeV3TokenReadOnly(
        readable,
        sealFor(sealText),
        parts,
        now,
      );
      if (
        project !== undefined &&
        token.approver !== null &&
        !(await configuredOwner(token.approver))
      )
        grantedRole(approverRoleReadOnly(readable, project, token.approver));
      return {
        tokenId: token.id,
        device: token.device,
        session: token.session,
        expiresAt: token.expiresAt,
      };
    },
  };

  const sync: V3Sync = {
    info(db, sealText) {
      if (!hasV3Root(db)) return undefined;
      const seal = sealFor(sealText);
      const state = stateFor(db);
      const image = imageFor(state.db, seal, state);
      try {
        return { epoch: epochFor(state, image), head: image.head };
      } catch {
        return undefined;
      }
    },
    catchUp(db, sealText, project, hello) {
      if (!hasV3Root(db)) return { kind: "restored" };
      const seal = sealFor(sealText);
      const state = stateFor(db);
      state.project = project;
      const image = imageFor(state.db, seal, state);
      let epoch: string;
      try {
        epoch = epochFor(state, image);
      } catch {
        return { kind: "restored" };
      }
      if (hello.epoch !== "" && hello.epoch !== epoch)
        return { kind: "restored" };
      if (hello.head > image.head) return { kind: "bad-frame" };
      if (hello.head === image.head)
        return { kind: "current", epoch, head: image.head };
      const floor = state.historyFloor ?? image.head;
      if (floor <= hello.head) {
        const missed = new Set<string>();
        for (const event of state.history)
          if (event.head > hello.head)
            for (const issue of event.issues) missed.add(issue);
        return {
          kind: "changed",
          epoch,
          head: image.head,
          issues: [...missed].sort(
            (a, b) => Number(a.split("-").at(-1)) - Number(b.split("-").at(-1)),
          ),
        };
      }
      return {
        kind: "changed",
        epoch,
        head: image.head,
        issues: changedIssueIds(
          [
            ...image.entries.record.keys(),
            ...image.entries.lease.keys(),
            ...image.entries.comment.keys(),
            ...image.entries.link.keys(),
          ],
          prefixFor(options, project),
        ),
      };
    },
    tokenState(db, sealText, tokenId, now) {
      if (!hasV3Root(db)) return "missing";
      const token = authenticV3Token(
        stateFor(db).db,
        sealFor(sealText),
        tokenId,
      );
      if (token === undefined) return "missing";
      if (token.revokedAt !== null) return "revoked";
      if (token.expiresAt <= now) return "expired";
      return "live";
    },
    touch(db, _sealText, identity, now) {
      if (identity.session === null || identity.session === "") return;
      if (!hasV3Root(db)) return;
      stateFor(db).presence.touch(identity.device, identity.session, now);
    },
    sweep(db, _sealText, now) {
      if (!hasV3Root(db)) return 0;
      return stateFor(db).presence.sweep(now);
    },
    rotateEpoch(db) {
      if (!hasV3Root(db)) {
        checkFormat(db);
        rotateStreamEpoch(db);
        return;
      }
      const target = stateFor(db).db;
      target.transaction(() => {
        rotateStreamEpoch(target);
        target.run(
          `INSERT OR REPLACE INTO ${KV_TABLE} (key, value) VALUES (?, ?)`,
          [SYNC_EPOCH_SALT_KEY, JSON.stringify(globalThis.crypto.randomUUID())],
        );
      });
    },
    onPush(listener) {
      if (hostClosed) return () => undefined;
      pushListeners.add(listener);
      return () => {
        pushListeners.delete(listener);
      };
    },
    onRevoke(listener) {
      if (hostClosed) return () => undefined;
      revokeListeners.add(listener);
      return () => {
        revokeListeners.delete(listener);
      };
    },
  };

  const streams = env.FORGE_HOME_STREAMS === "1";
  const handler = async (call: V3Call): Promise<ServeReply> => {
    const { route, body, now } = call;
    if (isStreamRoute(route) && (!streams || call.method !== "POST"))
      return unknownCommand();
    const seal = sealFor(call.seal);
    if (!call.state && route === "hold" && call.method === "GET") {
      if (call.auth.kind !== "admin")
        throw fail("AUTH_INVALID", "An admin token is required");
      const db = savepointTransactions(call.db);
      if (!hasV3Root(db)) throw fail("INPUT_CONFLICT", "A v3 root is required");
      const value = readV3Hold(db, seal);
      return { status: 200, body: { ok: true, value } };
    }
    const state = stateFor(call.db);
    state.project = call.project;
    const db = state.db;
    if (call.state)
      throw fail("UNKNOWN_COMMAND", "Routes are /p/<projectId>/<route>");
    if (route === "token/renew") {
      const invalid = () => fail("AUTH_INVALID", "Token is not valid");
      try {
        if (
          call.method !== "POST" ||
          call.auth.kind !== "device" ||
          !call.presented
        )
          throw invalid();
        const { id, hash } = await tokenParts(call.presented);
        const rate = commandRateLimitFor(call.project).take(id, now, true);
        if (!rate.allowed)
          return mcpServeReply(commandRateLimitResponse(rate.retryAfter));
        const input = object(body);
        const { newHash, time, signature } = input;
        if (
          Object.keys(input).length !== 3 ||
          typeof newHash !== "string" ||
          !/^[a-f0-9]{64}$/.test(newHash) ||
          hash === newHash ||
          typeof time !== "number" ||
          !Number.isSafeInteger(time) ||
          Math.abs(time - now) > 120000
        )
          throw invalid();
        const expiresAt = now + V3_MAX_TTL_MS;
        db.transaction(() => {
          const token = liveV3Token(db, seal, id, now, hash);
          const binding = object(renewal(db, seal, id) ?? "{}");
          if (
            !strongKey(binding.publicKey) ||
            binding.epoch !== epochFor(state, imageFor(db, seal, state))
          )
            throw invalid();
          verifyDevice(
            binding.publicKey,
            signature,
            Buffer.from(
              JSON.stringify([
                "forge/serve/token-renew/v1",
                call.project,
                id,
                hash,
                newHash,
                time,
              ]),
            ),
          );
          const mac = signToken(seal, { ...token, hash: newHash, expiresAt });
          if (
            db.run(
              `UPDATE ${V3_TOKENS} SET hash=?, expires_at=?, mac=? WHERE id=? AND hash=? AND revoked_at IS NULL AND expires_at>?`,
              [newHash, expiresAt, mac, id, hash, now],
            ).changes !== 1
          )
            throw invalid();
          rotateApproval(db, call.seal, hash, newHash, now);
        });
        emitRevoke({
          project: call.project,
          db: call.db,
          tokenIds: [id],
          replaced: true,
        });
        return okReply(200, { id, expiresAt });
      } catch (error) {
        if (
          error instanceof ForgeFailure &&
          (error.error.code.startsWith("AUTH_") ||
            error.error.code === "INPUT_INVALID")
        )
          throw invalid();
        throw new RenewalUnavailable();
      }
    }
    if (isStreamRoute(route)) {
      const token = await freshToken(call, db, seal, now);
      const role = await assertApproverCurrent(
        state,
        call.project,
        token.approver,
      );
      if (
        route === "streams/append" &&
        role !== undefined &&
        !roleAllows(role, "write")
      )
        throw fail("AUTH_FORBIDDEN", "Viewer role is read-only");
      const owner =
        token.approver !== null && (await configuredOwner(token.approver));
      const beforeWrite =
        route === "streams/append"
          ? () => {
              if (hasV3Root(db))
                assertV3WriteOpen(db, seal, imageFor(db, seal, state));
            }
          : undefined;
      return streamReply(db, route, body, token, owner, beforeWrite);
    }
    if (route === "capabilities" && call.method === "GET") {
      const token = await freshToken(call, db, seal, now);
      await assertApproverCurrent(state, call.project, token.approver);
      return okReply(200, {
        epoch: epochFor(state, imageFor(db, seal, state)),
        now,
        expiresAt: token.expiresAt,
      });
    }
    if (route === "sync")
      throw fail("INPUT_INVALID", "Sync requires a WebSocket upgrade");
    if (route === "mcp") {
      if (call.method !== "POST")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /${route}`);
      const url = new URL(
        `http://serve.local/p/${call.project}/mcp${call.search}`,
      );
      if (
        url.searchParams.has("profile") &&
        parseToolListProfile(url) !== "compact"
      )
        throw fail("INPUT_INVALID", "profile must be compact when present");
      const token = await freshToken(call, db, seal, now);
      await assertApproverCurrent(state, call.project, token.approver);
      const run: McpRun = (op, input, toolName) => {
        const tool = PINNED_ALL_MCP_TOOLS.find(
          (candidate) => candidate.op === op && candidate.name === toolName,
        );
        if (tool === undefined || !tool.annotations.readOnlyHint)
          return Promise.resolve(mcpFailure(MCP_WRITE_REFUSAL));
        const text = mcpCommandBody(
          op,
          input,
          `serve-mcp:${token.id}`,
          undefined,
          undefined,
          token.session,
        );
        const rate = commandRateLimitFor(call.project).take(
          token.id,
          now,
          commandKind(text) !== "read",
        );
        if (!rate.allowed)
          return Promise.resolve(commandRateLimitResponse(rate.retryAfter));
        try {
          const host = {
            project: call.project,
            device: token.device,
            session: token.session,
            principal: ["token", token.id, token.device],
            prefix: prefixFor(options, call.project),
            expiresAt: token.expiresAt,
            now,
            approvalConfig: {},
            fillHeldLease: true,
            mcp: true,
            readOnly: true,
          } as const;
          const image = () => imageFor(db, seal, state);
          return Promise.resolve(
            op === "issue.orient"
              ? orientSnapshot(db, seal, image, text, host)
              : commandV3(db, seal, image(), text, host),
          );
        } catch (error) {
          if (error instanceof ForgeFailure)
            return Promise.resolve(mcpFailure(error.error));
          throw error;
        }
      };
      const routed = withCatalogProfile(
        "compact",
        PINNED_ALL_MCP_TOOLS,
        new Map<string, never>(),
        false,
        undefined,
        run,
      );
      const response = await mcpRpc(
        new Request(url.href, { method: "POST", body }),
        routed,
        undefined,
        {
          tools: SERVE_MCP_TOOLS,
          visibleTools: SERVE_MCP_READ_TOOLS,
        },
      );
      return mcpServeReply(response);
    }
    if (route === "command") {
      const token = await freshToken(call, db, seal, now);
      const role = await assertApproverCurrent(
        state,
        call.project,
        token.approver,
      );
      const readOnly = role !== undefined && !roleAllows(role, "write");
      state.presence.touch(token.device, token.session, now);
      let image = imageFor(db, seal, state);
      let head = image.head;
      try {
        const host = {
          project: call.project,
          device: token.device,
          session: token.session,
          principal: ["token", token.id, token.device] as ReceiptPrincipal,
          prefix: prefixFor(options, call.project),
          expiresAt: token.expiresAt,
          now,
          readOnly,
          commandEpoch: (root: V3Image["root"]) => epochFor(state, { root }),
          approvalConfig: { FORGE_HOME_REOPEN: env.FORGE_HOME_REOPEN },
          evidence: {
            ...composeGithub(options.env ?? {}, undefined, call.project),
            signal: new AbortController().signal,
            verifierVersion: "1",
          },
        };
        const closeProof = readOnly
          ? undefined
          : await prepareCloseProof(db, image, body, host);
        let fresh: { now: number; expiresAt: number } | undefined;
        if (closeProof !== undefined) {
          const after = Date.now();
          const renewed = await freshToken(call, db, seal, after);
          fresh = { now: after, expiresAt: renewed.expiresAt };
          image = imageFor(db, seal, state);
          head = image.head;
        }
        const response = commandV3(db, seal, image, body, {
          labelOrderHeader: call.labelOrderHeader,
          ...host,
          ...(fresh === undefined ? {} : fresh),
          ...(closeProof === undefined ? {} : { closeProof }),
        });
        const replyBody: unknown = await response.json();
        return { status: response.status, body: replyBody };
      } finally {
        if (commandKind(body) !== "read")
          await afterWrite(
            db,
            seal,
            state,
            image,
            head,
            Date.now(),
            {
              project: call.project,
              prefix: prefixFor(options, call.project),
              db: call.db,
            },
            emitPush,
          );
      }
    }
    if (route === "claim" || route === "renew" || route === "release") {
      const token = await freshToken(call, db, seal, now);
      const role = await assertApproverCurrent(
        state,
        call.project,
        token.approver,
      );
      if (role !== undefined && !roleAllows(role, "write"))
        throw fail("AUTH_FORBIDDEN", "Viewer role is read-only");
      state.presence.touch(token.device, token.session, now);
      const command = Project.admitLeaseRequest(
        route,
        body,
        token.device,
        token.session,
        ["token", token.id, token.device],
        token.expiresAt,
        now,
      );
      const image = imageFor(db, seal, state);
      const head = image.head;
      try {
        const value = leaseV3(db, seal, image, command, token.expiresAt, now);
        return { status: 200, body: { ok: true, value } };
      } finally {
        await afterWrite(
          db,
          seal,
          state,
          image,
          head,
          Date.now(),
          {
            project: call.project,
            prefix: prefixFor(options, call.project),
            db: call.db,
          },
          emitPush,
        );
      }
    }
    if (route === "holder") {
      const token = await freshToken(call, db, seal, now);
      await assertApproverCurrent(state, call.project, token.approver);
      state.presence.touch(token.device, token.session, now);
      const subject = new URLSearchParams(call.search).get("subject");
      if (subject === null || subject === "")
        throw fail("INPUT_INVALID", "subject is required");
      const value =
        readV3Value(db, imageFor(db, seal, state), "lease", subject) ?? null;
      return { status: 200, body: { ok: true, value } };
    }
    if (route === "provision") {
      if (call.method !== "POST")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /${route}`);
      const claimed = provisionIdentityOf(object(body));
      const image = ensureRoot(
        db,
        seal,
        state,
        claimed === undefined
          ? undefined
          : { project: call.project, identity: claimed },
      );
      return {
        status: 200,
        body: { ok: true, value: summaryOf(image) },
      };
    }
    if (route === "invites/redeem") {
      if (new URLSearchParams(call.search).has("secret"))
        throw fail("INPUT_INVALID", "secret belongs in the JSON body");
      if (call.method !== "POST")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /${route}`);
      const input = redemptionFields(object(body));
      if (
        call.auth.kind !== "device" ||
        call.presented === undefined ||
        !wellFormed(call.presented)
      )
        throw fail(
          "AUTH_FORBIDDEN",
          "Invite redemption needs an attributed device token",
        );
      const token = await freshToken(call, db, seal, now);
      if (token.approver === null)
        throw fail(
          "AUTH_FORBIDDEN",
          "Invite redemption needs an attributed device token",
        );
      const expected = await approverOf({
        issuer: input.issuer,
        subject: input.subject,
      });
      if (!same(token.approver, expected))
        throw fail("AUTH_FORBIDDEN", "Device token identity does not match");
      if (await configuredOwner(token.approver))
        throw fail("AUTH_FORBIDDEN", "The configured owner cannot redeem");
      ensureDirectory(state);
      if (!(await inviteProjectMatches(db, call.project, input.secret)))
        throw fail("AUTH_FORBIDDEN", "Invite is not valid");
      const member = await redeemInvite(
        db,
        input.secret,
        { issuer: input.issuer, subject: input.subject },
        now,
      );
      if (member === undefined || member.project !== call.project)
        throw fail("AUTH_FORBIDDEN", "Invite is not valid");
      return okReply(200, { project: call.project, role: member.role });
    }
    if (route === "invites" || route === "members") {
      const admin = await memberAdmin(call, state, seal);
      ensureDirectory(state);
      if (route === "members") {
        if (call.method !== "GET")
          throw fail(
            "UNKNOWN_COMMAND",
            `No route for ${call.method} /${route}`,
          );
        admin.recheck();
        return okReply(200, {
          members: listMembers(db, call.project, admin.approver),
        });
      }
      if (call.method === "GET") {
        admin.recheck();
        return okReply(200, {
          invites: listInvites(db, call.project, admin.approver),
        });
      }
      if (call.method !== "POST")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /${route}`);
      const input = admitInviteInput(admin.role, object(body));
      admin.recheck();
      const minted = await mintInvite(
        db,
        call.project,
        input.role,
        input.ttlMs ?? DEFAULT_INVITE_TTL_MS,
        now,
        admin.approver,
      );
      return okReply(201, {
        inviteId: minted.inviteId,
        expiresAt: minted.expiresAt,
        url: `/invite#${minted.secret}`,
      });
    }
    if (route === "invites/revoke") {
      if (call.method !== "POST")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /${route}`);
      const admin = await memberAdmin(call, state, seal);
      ensureDirectory(state);
      const input = object(body);
      admin.recheck();
      return okReply(200, {
        revoked: revokeInvite(
          db,
          call.project,
          text(input, "inviteId"),
          now,
          admin.approver,
        ),
      });
    }
    if (route === "members/revoke") {
      if (call.method !== "POST")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /${route}`);
      const admin = await memberAdmin(call, state, seal);
      ensureDirectory(state);
      const input = object(body);
      const issuer = text(input, "issuer");
      const subject = text(input, "subject");
      if (
        admin.approver !== undefined &&
        (await configuredOwner(await approverOf({ issuer, subject })))
      )
        throw fail("AUTH_FORBIDDEN", "Role cannot revoke this member");
      admin.recheck();
      const member = revokeDirectoryMember(
        db,
        call.project,
        issuer,
        subject,
        now,
        admin.approver,
      );
      if (member === undefined) throw fail("NOT_FOUND", "No such member");
      const devices = await handler({
        ...call,
        route: "revoke",
        method: "POST",
        body: JSON.stringify({ approver: member.approver }),
        auth: { kind: "admin" },
      }).then((reply) => reply.body, deviceRevocationError);
      return okReply(200, { member, devices });
    }
    if (route === "devices") {
      if (call.method === "GET") {
        const rows = hasV3Root(db) ? tokenInventoryReadOnly(db, seal) : [];
        return {
          status: 200,
          body: {
            ok: true,
            value: {
              tokens: rows.map(({ fields }) => ({
                id: fields.id,
                device: fields.device,
                session: fields.session,
                agent: fields.agent,
                harness: fields.harness,
                approver: fields.approver,
                expiresAt: fields.expiresAt,
                revokedAt: fields.revokedAt,
              })),
            },
          },
        };
      }
      if (call.method !== "POST")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /${route}`);
      const fields = deviceFields(object(body));
      ensureRoot(db, seal, state);
      const value = await issueV3Token(
        db,
        seal,
        fields,
        now,
        fields.approver ?? null,
        retireFor(db, seal),
      );
      return { status: 200, body: { ok: true, value } };
    }
    if (route === "revoke") {
      const input = object(body);
      const hasId = input.id !== undefined;
      const hasApprover = input.approver !== undefined;
      if (hasId === hasApprover)
        throw fail(
          "INPUT_INVALID",
          "Exactly one of id or approver is required",
        );
      const presentedApprover = input.approver;
      if (
        hasApprover &&
        (typeof presentedApprover !== "string" ||
          !/^[0-9a-f]{64}$/.test(presentedApprover))
      )
        throw fail(
          "INPUT_INVALID",
          "approver must be 64 lowercase hex characters",
        );
      let opened: V3Image | undefined;
      let openedHead = 0;
      const loadImage = (): V3Image => {
        const loaded = imageFor(db, seal, state);
        if (opened === undefined) {
          opened = loaded;
          openedHead = loaded.head;
        }
        return loaded;
      };
      const gone = (device: string, session: string): void => {
        state.presence.drop(device, session);
      };
      try {
        const value =
          typeof input.approver === "string"
            ? {
                revoked: revokeV3TokensByApprover(
                  db,
                  seal,
                  input.approver,
                  now,
                  loadImage,
                  gone,
                  retireFor(db, seal),
                ),
              }
            : revokeV3Token(
                db,
                seal,
                text(input, "id"),
                now,
                loadImage,
                gone,
                retireFor(db, seal),
              );
        emitRevoke({
          project: call.project,
          db: call.db,
          tokenIds:
            typeof input.approver === "string"
              ? (value as { revoked: readonly string[] }).revoked
              : [text(input, "id")],
        });
        return { status: 200, body: { ok: true, value } };
      } finally {
        await afterWrite(
          db,
          seal,
          state,
          opened,
          openedHead,
          Date.now(),
          {
            project: call.project,
            prefix: prefixFor(options, call.project),
            db: call.db,
          },
          emitPush,
        );
      }
    }
    if (route === "hold") {
      if (call.method !== "POST")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /hold`);
      if (!hasV3Root(db)) throw fail("INPUT_CONFLICT", "A v3 root is required");
      const { action, move } = holdRequestOf(object(body));
      const value = setV3Hold(db, seal, action === "hold", move, {
        device: call.holdDevice,
        now,
      });
      return { status: 200, body: { ok: true, value } };
    }
    if (route === "export" && call.method === "POST") {
      if (call.auth.kind !== "admin")
        throw fail("AUTH_INVALID", "An admin token is required");
      const projectIdentity = exportIdentityOf(body);
      const stream = wantsExportStream(call.accept, call.search);
      return {
        status: 200,
        body: undefined,
        headers: {
          "content-type": stream
            ? EXPORT_STREAM_CONTENT_TYPE
            : EXPORT_JSON_CONTENT_TYPE,
        },
        stream: (stream ? createExportNdjsonStream : createExportJsonStream)(
          db,
          seal,
          call.project,
          Project.admitLeaseRequest,
          undefined,
          undefined,
          undefined,
          projectIdentity,
        ),
      };
    }
    if (route === "restore" && call.method === "POST") {
      state.image = undefined;
      state.presence.clear();
      const value = restoreV3Page(
        db,
        seal,
        body,
        call.manifestDigest ?? null,
        false,
        Project.admitLeaseRequest,
        undefined,
        undefined,
        call.project,
      );
      if (value.verified) {
        state.history.length = 0;
        state.historyFloor = undefined;
        sync.rotateEpoch(call.db);
      }
      return { status: 200, body: { ok: true, value } };
    }
    const lifecycleOperation =
      route === "restore/promote"
        ? PROMOTE_OPERATION
        : route === "restore/resume"
          ? RESUME_OPERATION
          : undefined;
    if (lifecycleOperation !== undefined && call.method === "POST") {
      const activationDigest = activationDigestOf(body);
      const image = imageFor(db, seal, state);
      const head = image.head;
      const base = {
        db,
        seal,
        image,
        project: call.project,
        admit: Project.admitLeaseRequest,
        now,
      };
      const authority = (bindingDigest: string) =>
        serveAdminAuthority(
          lifecycleOperation,
          activationDigest,
          bindingDigest,
          now,
        );
      const value =
        lifecycleOperation === PROMOTE_OPERATION
          ? promoteV3({
              ...base,
              authority: authority(activationDigest),
            })
          : db.transaction(() => {
              if (!serveAdminPromotionMatches(db, image, activationDigest))
                throw fail("INPUT_CONFLICT", PROMOTION_MISMATCH);
              return resumeV3({
                ...base,
                authority: authority(
                  digestValue(readV3GlobalControl(db, image)),
                ),
              });
            });
      if (imageFor(db, seal, state).head !== head)
        await maintain(db, seal, state, Date.now());
      return { status: 200, body: { ok: true, value } };
    }
    if (route === "restore/verify" && call.method === "GET")
      return {
        status: 200,
        body: { ok: true, value: verifyRestoreV3(db, seal) },
      };
    if (route === "test-v3") {
      if (call.method === "GET")
        return {
          status: 200,
          body: { ok: true, value: viewV3(imageFor(db, seal, state)) },
        };
      if (Object.keys(object(body)).length)
        throw fail("INPUT_INVALID", "Expected an empty provision body");
      state.presence.clear();
      return {
        status: 200,
        body: { ok: true, value: viewV3(ensureRoot(db, seal, state)) },
      };
    }
    if (route === "test-v3/presence") {
      if (call.method !== "GET")
        throw fail("UNKNOWN_COMMAND", `No route for ${call.method} /${route}`);
      return {
        status: 200,
        body: { ok: true, value: state.presence.list(now) },
      };
    }
    if (route === "test-v3/checkpoint") {
      if (call.method !== "POST" || Object.keys(object(body)).length)
        throw fail("INPUT_INVALID", "Expected an empty checkpoint body");
      const value = await checkpointDb(db, seal, state);
      await maintain(db, seal, state, Date.now());
      return { status: 200, body: { ok: true, value } };
    }
    throw fail(
      "UNKNOWN_COMMAND",
      `No route for ${call.method} /${route.replace(/^test-v3\/?/, "")}`,
    );
  };

  return {
    handler,
    streams,
    tokens,
    sync,
    checkpoint: async (db, sealText) => {
      const seal = sealFor(sealText);
      const state = stateFor(db);
      const value = await checkpointDb(state.db, seal, state);
      await maintain(state.db, seal, state, Date.now());
      return value;
    },
    close: () => {
      hostClosed = true;
      pushListeners.clear();
      revokeListeners.clear();
      return Promise.resolve();
    },
  };
}
