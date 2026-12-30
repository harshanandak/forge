import { applyV3 } from "./v3-apply.ts";
import { inventoryPageV3 } from "./v3-inventory.ts";
import { authorize as authorizePublisher, publisher } from "./v3-publisher.ts";
import { reserved, refused } from "./mirror/index.ts";
// One Durable Object per project: Forge's state owner and lease contract behind four endpoints.
//   POST claim    { subject, holder, ttlMs, requestId }
//   POST renew    { subject, holder, generation, ttlMs, requestId }
//   POST release  { subject, holder, generation, requestId }
//   GET  holder?subject=...
// Request ids: one registry for all routes; a retry never returns a stale lease (see #write).
// The object handles one request at a time and every write below runs without an await, so a
// claim race is decided in arrival order and exactly one caller wins.
import { AsyncLocalStorage } from "node:async_hooks";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  commandRateLimitResponse,
  createCommandRateLimiter,
  mcpRateLimitKey,
  type CommandRateLimitOptions,
  type CommandRateLimiter,
} from "./command-rate-limit.ts";
import { safeErrorLog } from "./safe-log.ts";
import { storageFailure, storageResponse } from "./storage-failure.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import {
  StateOwner,
  WATERMARK_INDEX_PROBE,
} from "../../src/core/state/index.ts";
import type {
  ForgeError,
  LeaseHolder,
  LeaseRecord,
} from "../../src/generated/types.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { validateLeaseHolder } from "../../src/generated/validators.ts";
import {
  assertRestoreCompatible,
  clearStaged,
  DUMP_FORMAT,
  DUMP_MIGRATION,
  IMPORT_MIGRATION,
  RETENTION_MIGRATION,
  REQUEST_AGE_DUMP_MIGRATION,
  CLOUD_USAGE_COLUMNS,
  COMMAND_RECEIPTS,
  EXPORT_STATE,
  dumpOf,
  dumpPage,
  dumpUsage,
  dumpStore,
  DUMP_USAGE_READS,
  limitsFrom,
  parseDump,
  restoreDump,
  restorePage,
  type Limits,
  type Page,
} from "./dump.ts";
import {
  initializePragma,
  writableStore,
  PRAGMA_TABLE,
  readOnlyStore,
  TABLE_PROBE,
  type DurableState,
  type DurableSocket,
  type DurableStorage,
} from "./store.ts";
import {
  checkStoredFormat,
  formatStampedStorage,
  storageFormatRefusal,
  STORAGE_READER_VERSION,
} from "./format-guard.ts";
import {
  deviceCallbackProject,
  deviceProjectOf,
  deviceRoute,
  hasUnsupportedCallbackState,
  isDeviceCallback,
  isDeviceRoute,
  type DeviceBrowserOptions,
} from "./auth/device-browser.ts";
import {
  inviteRoute,
  isInviteCallback,
  isInviteRoute,
} from "./auth/invite-browser.ts";
import * as webLogin from "./auth/login-browser.ts";
import {
  admitInviteInput,
  directoryClient,
  MEMBER_ROLE,
  roleAllows,
  type DirectoryPort,
  type DirectoryIdentity,
  MAX_ROLE_BATCH_PROJECTS,
  memberAllowed,
  type MemberRole,
} from "./auth/directory.ts";
import {
  isLoginRoute,
  MINT_HEADER,
  LIMITS,
  LIMITS_MIGRATION,
  LOGIN,
  LOGIN_MIGRATION,
  loginRoute,
  portalCall,
  PORTAL_HEADER,
  verifyPortalAssertion,
  type LoginEnv,
  type LoginMinter,
} from "./auth/project-login.ts";
import { MAX_FANOUT_PROJECTS } from "../../src/contract/fanout.ts";
import {
  commandProject,
  failed,
  commandKind,
  lazyViews,
  MAX_COMMAND_BODY,
  runCommand,
} from "./issue-commands.ts";
import { readIssue } from "./issue-read.ts";
import { hosted } from "./hosted-registration.ts";
import { feedbackBucketTake } from "./feedback-bucket.ts";
import { feedbackBucketProject, isMcpOp, mcpProject } from "./mcp-project.ts";
import { REPORT_ROUTE, REPORT_UNTIL, renderIssue } from "./report-app.ts";
import { appReply, appUnavailable } from "./report-http.ts";
import {
  guardLegacy,
  receiptScope,
  scopeRequestId,
  type ReceiptPrincipal,
} from "./issue-request-id.ts";
import { checkTtl, MAX_LEASE_MS } from "./lease-ttl.ts";
import {
  type LeaseCommand,
  leaseFingerprint,
  NAMESPACE,
  recordable,
  replayLease,
  requestConflict,
} from "./lease-command.ts";
import {
  expiredReplay,
  RETENTION_MS,
  PRUNE_RECEIPTS,
  withDenialCapacity,
  maintainReceipts,
  receiptMaintenanceDeadline,
} from "./issue-receipts.ts";
import { EVIDENCE_MIGRATION, EVIDENCE_RECEIPTS } from "./evidence-receipts.ts";
import { LaneControlStore } from "./lane-control-store.ts";
import {
  CLEAR_LANE_BROWSER_MIGRATION,
  LANE_APPROVALS,
  LANE_APPROVAL_MIGRATION,
  LANE_BROWSER,
  LANE_BROWSER_MIGRATION,
} from "./lane-approval.ts";
import { ISSUE_INDEX, ISSUE_INDEX_MIGRATION } from "./issue-index.ts";
import { requireTokenSession } from "./token-session.ts";
import { admitState, isStatePath, stateRoute } from "./state-access.ts";
import { parseStateInput } from "./state-input.ts";
import { readState, STATE_EPOCH } from "./state-read.ts";
import { commitState } from "./state-commit.ts";
import {
  approverOf,
  authorize,
  authorizeToken,
  isReservedDevice,
  issueToken,
  revokeToken,
  revokeTokensByApprover,
  TOKEN_APPROVER_PROBE,
  TOKEN_LOOKUP,
  MAX_TTL_MS,
  TOKEN_APPROVER_MIGRATION,
  TOKEN_MIGRATION,
  TOKENS,
  tokenParts,
  sha256,
  carriesPublisher,
  bearer,
  wellFormed,
  ownedToken,
  tokensByApprover,
  same,
  type OwnedDevice,
} from "./tokens.ts";
import {
  authenticV3Token,
  authenticV3Tokens,
  authorizeV3Token,
  issueV3Token,
  revokeV3Token,
  revokeV3TokensByApprover,
  V3_MAX_TTL_MS,
  TOKEN_INVENTORY_READS,
  tokenInventoryReadOnly,
} from "./v3-tokens.ts";
import {
  createPresence,
  PRESENCE_MAX_ENTRIES,
  PRESENCE_TTL_MS,
} from "./v3-presence.ts";

import { stateMigrations } from "../../src/core/state/migrations.ts";
import { requestV3Approval } from "./v3-approvals.ts";
import { promoteV3, resumeV3 } from "./v3-promote.ts";
import {
  isPromoteCallback,
  isPromoteRoute,
  promoteRoute,
} from "./auth/promote-browser.ts";
import { archivedCheck, checkpointV3 } from "./v3-checkpoint.ts";
import { commandV3, prepareCloseProof } from "./v3-commands.ts";
import { mcpCommandV3, orientSnapshot } from "./v3-orient-claim.ts";
import { composeGithub } from "./github-compose.ts";
import {
  V3_ARM_FLOOR_MS,
  checkpointArmAt,
  guardedCheckpoint,
  maintainV3,
  requestV3Growth,
  storageLimitReporter,
  retentionNextAt,
} from "./v3-maintenance.ts";
import { exportV3Stream } from "./v3-export.ts";
import {
  EXPORT_JSON_CONTENT_TYPE,
  createExportJsonResponseStream,
  createExportJsonStream,
} from "./v3-export-stream.ts";
import {
  hasRetainedV3Restore,
  hasV3Restore,
  OBJECT_KEY,
  objectKeyOf,
  restoreV3Page,
  encodePortable,
  readPortableObject,
  restoreV3Object,
  type PortablePage,
} from "./v3-restore.ts";
import { exportIdentityOf } from "./v3-portable.ts";
import { HOLD_DEVICE_HEADER } from "../../src/contract/hold-placement.ts";
import { holdRequestOf, readV3Hold, setV3Hold } from "./v3-hold.ts";
import {
  bindProjectIdentity,
  provisionIdentityOf,
} from "./v3-project-identity.ts";
import { verifyRestoreV3 } from "./v3-verify-restore.ts";
import { isDigest } from "./v3-authority.ts";
import {
  type Seal,
  type TokenFields,
  approvalIdPattern,
  sealKeys,
  sealOf,
} from "./v3-seal.ts";
import {
  admittedProjects,
  idPrefixOf,
  isAdmitted,
  parseV3Projects,
  isLocalSourceProject,
} from "./v3-selector.ts";
import {
  changedFrameText,
  closeSync,
  issueNumberOfKey,
  parseSyncFrame,
  readSyncAttachment,
  SYNC_CHANGED_MAX_ISSUES,
  SYNC_CLOSE,
  SYNC_HISTORY_CAP,
  SYNC_SOCKET_CAP,
  syncEpoch,
  syncPositionFrame,
  type SocketHub,
  type SyncAttachment,
} from "./v3-push.ts";
import {
  appendV3Frames,
  withV3WritePolicy,
  checkLocalSourceWrite,
  hasV2Data,
  hasV3Root,
  leaseV3,
  PROVISIONED,
  provisionV3,
  PAGE_BYTES,
  publishV3,
  readV3GlobalControl,
  readV3Root,
  readV3Value,
  recoverV3,
  ROOT,
  ROSTER_PAGES,
  STAGED,
  bucketFillBytesFrom,
  checkpointBucketsMaxFrom,
  transcriptPagesFrom,
  readPortableBacking,
  BACKING,
  type PortableBackingPages,
  type PortableObjectStore,
  type V3Image,
  unavailable,
  V3_APPROVAL_BROWSER,
  V3_APPROVALS,
  V3_DATA_PROBE,
  V3_TOKENS,
  viewV3,
  withinDepth,
} from "./v3-store.ts";
import { portableObjectStore } from "./portable-object-store.ts";
import { projectKeyWrap } from "./customer-key-wrap.ts";
import { activeDek, DekCache, hasDekRow, rewrapDeks } from "./v3-dek.ts";
import {
  bindStorageRowCipher,
  hasStorageRowCipher,
  rowCipherOf,
} from "./v3-rows.ts";

const portableContext = new AsyncLocalStorage<
  PortableBackingPages | undefined
>();
const portableUnavailable = () =>
  fail(
    "PORTABLE_OBJECT_UNAVAILABLE",
    "Cloud v3 portable object storage is unavailable",
  );

const REQUESTS = "domain_cloud_requests";
const MAX_BODY = 8192;
const EXPORT_BODY_MAX = 256;
// A restore carries a whole project, so its own bound is 8 MiB: far above a device request, and
// about a third of the 128 MB a Worker has to hold the text, parse it and write it. It is enforced
// while the body streams, and over it the request is refused as RESTORE_TOO_LARGE (413).
const MAX_RESTORE_BODY = 8 * 1024 * 1024;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// StateOwner.lease's own statement, the only one the holder view may run.
const LEASE_SELECT =
  "SELECT body FROM state_leases WHERE namespace=? AND subject=?";

// Registers the tables this server adds beside the state owner's own. The digest is checked for its
// shape only; the tables hold no Forge state.
export const domain = {
  namespace: "forge/cloud",
  reviewedDigest: `sha256:${"0".repeat(64)}`,
  usage: CLOUD_USAGE_COLUMNS,
  migrations: [
    {
      id: "001_cloud_requests",
      statements: [
        `CREATE TABLE IF NOT EXISTS ${REQUESTS} (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL, result TEXT NOT NULL)`,
      ],
    },
    TOKEN_MIGRATION,
    LOGIN_MIGRATION,
    LIMITS_MIGRATION,
    DUMP_MIGRATION,
    IMPORT_MIGRATION,
    LANE_APPROVAL_MIGRATION,
    EVIDENCE_MIGRATION,
    LANE_BROWSER_MIGRATION,
    RETENTION_MIGRATION,
    REQUEST_AGE_DUMP_MIGRATION,
    ISSUE_INDEX_MIGRATION,
    CLEAR_LANE_BROWSER_MIGRATION,
    TOKEN_APPROVER_MIGRATION,
  ],
  tables: [
    PRAGMA_TABLE,
    REQUESTS,
    TOKENS,
    LOGIN,
    LIMITS,
    COMMAND_RECEIPTS,
    EXPORT_STATE,
    LANE_APPROVALS,
    EVIDENCE_RECEIPTS,
    LANE_BROWSER,
    ISSUE_INDEX,
  ],
};

const fail = (code: string, message: string): ForgeFailure =>
  new ForgeFailure({ code, message, retry: "never" });
const tokenLive = (expiresAt?: number, now?: number): void => {
  if (
    !Number.isSafeInteger(expiresAt) ||
    !(Number(expiresAt) > (now ?? Date.now()))
  )
    throw fail("AUTH_EXPIRED", "Token expired");
};
export const STATUS: Record<string, number> = {
  INPUT_INVALID: 400,
  CONTEXT_MISSING: 400,
  NOT_FOUND: 404,
  UNKNOWN_COMMAND: 404,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  KMS_UNAVAILABLE: 503,
  QUOTA_EXHAUSTED: 503,
  RATE_LIMITED: 429,
  STORAGE_LIMIT_EXCEEDED: 503,
  BATCH_TOO_LARGE: 413,
  ISSUE_TOO_LARGE: 413,
  INPUT_CONFLICT: 409,
  WRONG_SCOPE: 403,
  APPROVAL_REQUIRED: 409,
  REVISION_CONFLICT: 409,
  STALE_SNAPSHOT: 409,
  DUMP_TOO_LARGE: 413,
  DUMP_CHANGED: 409,
  RESTORE_INVALID_ROW: 400,
  RESTORE_TARGET_NOT_EMPTY: 409,
  RESTORE_TOO_LARGE: 413,
  PORTABLE_OBJECT_UNAVAILABLE: 503,
  AUTH_REQUIRED: 401,
  AUTH_INVALID: 401,
  AUTH_REVOKED: 401,
  AUTH_EXPIRED: 401,
  CUSTOM_BLOCK_LOCAL_ONLY: 400,
  AUTH_DEVICE_MISMATCH: 403,
  AUTH_FORBIDDEN: 403,
  AUTH_CONFIG_UNAVAILABLE: 503,
  RECEIPT_REQUIRED: 400,
  RECEIPT_INVALID: 400,
  RECEIPT_HEAD_MISMATCH: 409,
  PR_NOT_MERGED: 409,
  CLAIM_BLOCKED: 409,
  LEASE_HELD: 409,
  LEASE_STALE: 409,
  LEASE_NOT_HELD: 409,
  LEASE_EXPIRED: 409,
};

const settled = <T>(value: T): T => JSON.parse(canonicalJson(value)) as T;

function text(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value === "")
    throw fail("INPUT_INVALID", `${key} must be a non-empty string`);
  return value;
}
function integer(input: Record<string, unknown>, key: string): number {
  const value = input[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw fail("INPUT_INVALID", `${key} must be a positive safe integer`);
  return value;
}

function optional(input: Record<string, unknown>, key: string): string | null {
  return input[key] === undefined ? null : text(input, key);
}
function deviceFields(input: Record<string, unknown>) {
  const rawApprover = input.approver;
  let approver: string | undefined;
  if (rawApprover !== undefined && rawApprover !== null) {
    if (typeof rawApprover !== "string" || !/^[0-9a-f]{64}$/.test(rawApprover))
      throw fail(
        "INPUT_INVALID",
        "approver must be 64 lowercase hex characters",
      );
    approver = rawApprover;
  }
  const device = text(input, "device");
  if (isReservedDevice(device))
    throw fail("INPUT_INVALID", "device label is reserved");
  return {
    device,
    session: optional(input, "session"),
    agent: optional(input, "agent"),
    harness: optional(input, "harness"),
    ttlMs: integer(input, "ttlMs"),
    ...(approver === undefined ? {} : { approver }),
  };
}
function revokeV2Token(
  db: SqlDatabase,
  owner: StateOwner,
  id: string,
  now: number,
): Record<string, unknown> {
  const token = db.get(TOKEN_LOOKUP, [id]);
  const result = revokeToken(db, id, now);
  if (token === undefined || token.revoked_at !== null) return result;
  const released: string[] = [];
  for (const row of db.all(
    "SELECT body FROM state_leases WHERE namespace=? ORDER BY subject",
    [NAMESPACE],
  )) {
    const lease = JSON.parse(String(row.body)) as LeaseRecord;
    const session = lease.holder.session;
    if (
      session.device !== token.device ||
      (token.session !== null && session.id !== token.session) ||
      lease.releasedAt !== undefined ||
      Date.parse(lease.expiresAt) <= now
    )
      continue;
    if (
      db.get(
        `SELECT id FROM ${TOKENS} WHERE device=? AND (session IS NULL OR session=?) AND revoked_at IS NULL AND expires_at>=?`,
        [String(token.device), session.id, Date.parse(lease.expiresAt)],
      ) !== undefined
    )
      continue;
    owner.release(NAMESPACE, {
      subject: lease.subject,
      holder: lease.holder,
      generation: lease.generation,
    });
    released.push(lease.subject);
  }
  return { ...result, released };
}
function portalDevicesOf(value: unknown): OwnedDevice[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const devices: OwnedDevice[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const row = entry as Record<string, unknown>;
    if (
      typeof row.id !== "string" ||
      typeof row.device !== "string" ||
      typeof row.expiresAt !== "string"
    )
      return undefined;
    const naming = (Array.isArray(row.naming) ? row.naming : []).filter(
      (pair): pair is [string, string] =>
        Array.isArray(pair) &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string",
    );
    devices.push({
      id: row.id,
      device: row.device,
      expiresAt: row.expiresAt,
      naming,
    });
  }
  return devices;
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

// Reads the body up to MAX_BODY bytes and stops there, so a large body is never held in full.
async function bounded(
  request: Request,
  max = MAX_BODY,
  code = "INPUT_INVALID",
): Promise<string> {
  const tooBig = (): ForgeFailure => fail(code, `body is over ${max} bytes`);
  if (Number(request.headers.get("content-length")) > max) throw tooBig();
  const reader = request.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = (await reader.read()) as {
      done: boolean;
      value?: Uint8Array;
    };
    const value = chunk.value;
    if (chunk.done || value === undefined) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  const bytes = await new Blob(chunks).arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw fail("INPUT_INVALID", "body must be valid UTF-8");
  }
}

// A refusal before the body is read drops the body, so nothing reads the stream after the response.
async function discard(request: Request): Promise<void> {
  const body = request.body;
  if (body !== null && !body.locked && !request.bodyUsed)
    await body.cancel().catch(() => undefined);
}

export interface UpgradeReadiness {
  readonly ready: boolean;
  readonly index: boolean;
  readonly pending: readonly string[];
}

/** Validate before the Worker resolves a Project; repeat at the private object boundary. */
export async function validateUpgrade(request: Request): Promise<void> {
  if (
    new URL(request.url).search !== "" ||
    !["GET", "POST"].includes(request.method)
  )
    throw fail(
      "INPUT_INVALID",
      "Upgrade requires GET or POST without query parameters",
    );
  if (
    request.method === "POST" &&
    Object.keys(object(await bounded(request, 64))).length !== 0
  )
    throw fail("INPUT_INVALID", "Upgrade body must be an empty JSON object");
}

const ordinaryCheck = (
  db: SqlDatabase,
  transcriptPages?: number,
  bucketFillBytes?: number,
) =>
  archivedCheck(db, {
    admit: Project.admitLeaseRequest,
    failure: unavailable,
    transcriptPages,
    bucketFillBytes,
    backing: portableContext.getStore(),
  });

const badRestoreStatus = () =>
  fail("UNAVAILABLE", "Cloud v3 restore status is unavailable");

type StagedStatus = {
  readonly staged: number;
  readonly next: number;
  readonly pin: string;
  readonly complete: boolean;
};

function stagedStatus(db: SqlDatabase): StagedStatus | undefined {
  if (!hasV3Restore(db)) return undefined;
  const rows = db.all(
    `SELECT id, pin, manifest, verified FROM cloud_v3_restore ORDER BY id LIMIT ${ROSTER_PAGES + 1}`,
  ) as {
    id: string;
    pin: string | null;
    manifest: string | null;
    verified: number;
  }[];
  const pin = rows[0]?.pin;
  let expected: string[] = [];
  try {
    const manifest: unknown = JSON.parse(rows[0]?.manifest ?? "");
    if (
      typeof manifest === "object" &&
      manifest !== null &&
      Array.isArray((manifest as { pages?: unknown }).pages)
    )
      expected = (manifest as { pages: unknown[] }).pages.map((member) =>
        String((member as { id?: unknown }).id),
      );
  } catch {
    expected = [];
  }
  const positions = new Map((expected ?? []).map((id, index) => [id, index]));
  const indexes = rows
    .map(({ id }) => positions.get(id))
    .sort((a, b) => Number(a) - Number(b));
  const prefix =
    rows.length !== 0 &&
    expected.length >= 3 &&
    rows.length <= expected.length &&
    indexes.every((index, ordinal) => index === ordinal);
  const complete =
    rows.length >= 3 &&
    prefix &&
    rows.length === expected.length &&
    rows.every(
      (row) =>
        row.verified === Number(positions.get(row.id) === expected.length - 1),
    );
  if (
    rows.length === 0 ||
    rows.length > ROSTER_PAGES ||
    !prefix ||
    rows.some(
      (row) =>
        (row.pin !== pin && row.pin !== null) ||
        (row.verified !== 0 && row.verified !== 1),
    ) ||
    typeof pin !== "string"
  )
    throw badRestoreStatus();
  return { staged: rows.length, next: rows.length, pin, complete };
}

const publicStagedStatus = ({ staged, next, pin }: StagedStatus) => ({
  staged,
  next,
  pin,
});

function v3Status(
  db: SqlDatabase,
  seal: () => Seal,
  image: () => V3Image,
  selected: boolean,
) {
  if (hasV3Root(db)) {
    const root = readV3Root(db, seal());
    const staged = stagedStatus(db);
    const activated = root.activationDigest !== undefined;
    const v3 = { coveredHead: root.coveredHead, activated };
    if (!activated && staged === undefined) return { initialized: true, v3 };
    const backing = readPortableBacking(db);
    if (activated && backing?.source === "r2") {
      if (!selected)
        return {
          initialized: true,
          v3,
          restore: { staged: 0, next: 0, pin: backing.manifestHash },
        };
      const stopped = readV3GlobalControl(db, image()).stopAll !== null;
      return {
        initialized: true,
        stopped,
        v3,
        restore: { staged: 0, next: 0, pin: backing.manifestHash },
      };
    }
    if (staged === undefined || !staged.complete || !hasRetainedV3Restore(db))
      throw badRestoreStatus();
    const stopped = readV3GlobalControl(db, image()).stopAll !== null;
    return {
      initialized: true,
      stopped,
      v3,
      restore: publicStagedStatus(staged),
    };
  }
  const staged = stagedStatus(db);
  if (staged?.complete) throw badRestoreStatus();
  return staged === undefined
    ? undefined
    : { initialized: false, restore: publicStagedStatus(staged) };
}

const provisionSummary = (root: V3Image["root"], image: V3Image) => ({
  format: root.format,
  generation: root.generation,
  coveredHead: root.coveredHead,
  eventWatermark: root.eventWatermark,
  counts: root.counts,
  image: { head: image.head, eventWatermark: image.eventWatermark },
});

interface ProjectNamespace {
  readonly idFromName: (
    name: string,
  ) => { toString(): string } | null | undefined;
}
interface LocalPortalDevices {
  list(
    approver: string,
    now: number,
  ): readonly OwnedDevice[] | Promise<readonly OwnedDevice[]>;
  owned(id: string, approver: string): boolean | Promise<boolean>;
  revoke(id: string): unknown;
}
interface V3Selection {
  readonly selected: boolean;
  readonly reason?: string;
}

const V2_REFUSAL = "Cloud v3 projects cannot use v2 routes";
const RESTORE_REFUSAL = "An admin restore is under way";
const FRESH_PROJECT_REFUSAL = "Cloud v3 requires a fresh project";
const V3_CHECKPOINT_TABLES = [
  "cloud_v3_checkpoint",
  "cloud_v3_checkpoint_pages",
  "cloud_v3_retired_pages",
];
const V3_ROOTLESS_TABLES = [
  "cloud_v3_publisher",
  V3_TOKENS,
  V3_APPROVALS,
  V3_APPROVAL_BROWSER,
  ...V3_CHECKPOINT_TABLES,
  BACKING,
];
const STOPPED_REFUSAL = "The restored project is stopped";
const LOGIN_REFUSAL = "Login is not available for this project";
const MEMBER_CACHE_LIMIT = 4096;
const MEMBER_RECHECK_MS = 60_000;
export const ORG_BIND_ROUTE = "org/bind";
const ORG_BIND_BODY_BYTES = 1024;
const ORG_BIND_FIELDS = ["createSlug", "orgId", "expectedGeneration"];
export const ADMIN_ROUTES: ReadonlySet<string> = new Set([
  "devices",
  "revoke",
  "status",
  "dump",
  "export",
  "restore",
  "restore/verify",
  "upgrade",
  "invites",
  "members",
  "invites/revoke",
  "members/revoke",
  "provision",
  "hold",
  "publisher",
  ORG_BIND_ROUTE,
]);

type RuntimeSocketState = DurableState & {
  acceptWebSocket?: (socket: DurableSocket, tags: readonly string[]) => void;
  getWebSockets?: (tag?: string) => readonly DurableSocket[];
  setWebSocketAutoResponse?: (pair: unknown) => void;
};

const runtimeSockets = (ctx: RuntimeSocketState): SocketHub => ({
  accept(socket, tags) {
    if (ctx.acceptWebSocket === undefined) throw unavailable();
    ctx.acceptWebSocket(socket, tags);
  },
  open: (tag) => ctx.getWebSockets?.(tag) ?? [],
  autoResponse(request, response) {
    const Pair = (
      globalThis as {
        WebSocketRequestResponsePair?: new (
          request: string,
          response: string,
        ) => unknown;
      }
    ).WebSocketRequestResponsePair;
    if (ctx.setWebSocketAutoResponse === undefined || Pair === undefined)
      throw unavailable();
    ctx.setWebSocketAutoResponse(new Pair(request, response));
  },
});

function v3SelectionOf(
  env: Readonly<Record<string, unknown>>,
  id: DurableState["id"],
): V3Selection {
  const parsed = parseV3Projects(env.FORGE_V3_PROJECTS);
  if (parsed.reason !== undefined)
    return { selected: false, reason: parsed.reason };
  if (parsed.names.length === 0 || id === undefined) return { selected: false };
  const projects = env.PROJECTS as Partial<ProjectNamespace> | undefined;
  if (typeof projects?.idFromName !== "function")
    return { selected: false, reason: "PROJECTS is not bound" };
  try {
    const objectId = id.toString();
    return {
      selected: parsed.names.some(
        (name) => projects.idFromName?.(name)?.toString() === objectId,
      ),
    };
  } catch {
    return {
      selected: false,
      reason: "PROJECTS could not resolve FORGE_V3_PROJECTS",
    };
  }
}

function ownProjectsOf(
  env: Readonly<Record<string, unknown>>,
  id: DurableState["id"],
): readonly string[] {
  if (id === undefined) return [];
  const projects = env.PROJECTS as Partial<ProjectNamespace> | undefined;
  if (typeof projects?.idFromName !== "function") return [];
  try {
    const objectId = id.toString();
    return admittedProjects(env).filter(
      (name) => projects.idFromName?.(name)?.toString() === objectId,
    );
  } catch {
    return [];
  }
}

export function syncCommitIssues(
  keys: ReadonlySet<string>,
  prefix: string,
): readonly string[] | undefined {
  const numbers = new Set<string>();
  for (const key of keys) {
    const number = issueNumberOfKey(key);
    if (number === undefined) continue;
    if (numbers.size === SYNC_CHANGED_MAX_ISSUES && !numbers.has(number))
      return undefined;
    numbers.add(number);
  }
  return [...numbers]
    .sort((a, b) => Number(a) - Number(b))
    .map((number) => `${prefix}-${number}`);
}

const repliesTyped = (request: Request): boolean =>
  isStatePath(request) ||
  commandProject(request) !== undefined ||
  mcpProject(request) !== undefined ||
  (hosted.submission !== undefined &&
    feedbackBucketProject(request) !== undefined);

export interface ProjectOptions {
  readonly commandRateLimit?: CommandRateLimitOptions;
  readonly clock?: () => number;
}

export class Project {
  readonly #storage: DurableStorage;
  readonly #format: number;
  readonly #commandRateLimit: CommandRateLimiter;
  readonly #clock: () => number;
  #opened: { db: SqlDatabase; owner: StateOwner } | undefined;
  #initialized = false;
  #provisioned = false;
  #v3Root: boolean | undefined;
  #v3Image: V3Image | undefined;
  readonly #dekCache = new DekCache();
  #rowCipherQueue: Promise<void> = Promise.resolve();
  readonly #presence = createPresence({
    ttlMs: PRESENCE_TTL_MS,
    maxEntries: PRESENCE_MAX_ENTRIES,
  });
  #maintenanceAt: number | undefined;
  readonly #limits: Limits;
  readonly #transcriptPages: number;
  readonly #bucketFillBytes: number;
  readonly #checkpointBucketsMax: number;
  readonly #env: LoginEnv;
  readonly #kmsFetch: DurableState["kmsFetch"];
  readonly #browser: DeviceBrowserOptions;
  readonly #testV3: boolean;
  readonly #id: DurableState["id"];
  readonly #selection: V3Selection;
  readonly #ownProjects: readonly string[];
  readonly #memberCache = new Map<
    string,
    {
      until: number;
      role: MemberRole | undefined;
      started: number;
      invalidated: number;
    }
  >();
  #memberSequence = 0;
  readonly #membershipReads = createCommandRateLimiter();
  #configuredOwner: string | undefined;
  #ownerApprover: Promise<string> | undefined;
  #v3Rearm = false;
  #probe:
    | { root: boolean; stage: boolean; backing: boolean; dek: boolean }
    | undefined;
  readonly #sockets: SocketHub;
  readonly #syncAttachments = new WeakMap<DurableSocket, SyncAttachment>();
  readonly #syncHistory: { head: number; issues: readonly string[] }[] = [];
  #pendingRevokes = 0;
  readonly #pendingFrames = new Map<
    DurableSocket,
    { push?: string; hello?: string; ping?: boolean }
  >();

  #syncHistoryFloor: number | undefined;
  readonly #objects: PortableObjectStore | undefined;
  readonly #socketPair: () => readonly [DurableSocket, DurableSocket];
  readonly #socketResponse: (socket: DurableSocket) => Response;

  // The existing parser resolves DUMP_PAGE_BYTES, DUMP_MAX_ROWS and DUMP_MAX_BYTES once.
  constructor(
    ctx: DurableState,
    env?: unknown,
    browser: DeviceBrowserOptions = {},
    options: ProjectOptions = {},
  ) {
    this.#format = ctx.formatVersion ?? STORAGE_READER_VERSION;
    this.#storage = formatStampedStorage(ctx.storage);
    this.#commandRateLimit = createCommandRateLimiter(options.commandRateLimit);
    this.#clock = options.clock ?? (() => Date.now());
    this.#limits = limitsFrom(env);
    this.#transcriptPages = transcriptPagesFrom(env);
    this.#bucketFillBytes = bucketFillBytesFrom(env);
    this.#checkpointBucketsMax = checkpointBucketsMaxFrom(env);
    this.#env = (env ?? {}) as LoginEnv;
    this.#kmsFetch = ctx.kmsFetch;
    this.#objects = portableObjectStore(
      env,
      this.#storage,
      () => this.#dekScope(),
      ctx.kmsFetch,
    );
    this.#browser = browser;
    this.#testV3 = ctx.testV3 === true;
    this.#id = ctx.id;
    this.#selection = v3SelectionOf(this.#env, ctx.id);
    this.#ownProjects = ownProjectsOf(this.#env, ctx.id);
    if (this.#env.FORGE_CLOUD_ID_PREFIXES !== undefined)
      this.#env = {
        ...this.#env,
        FORGE_CLOUD_ID_PREFIX: idPrefixOf(this.#env, this.#ownProjects[0]),
      };
    this.#sockets = ctx.sockets ?? runtimeSockets(ctx);
    this.#socketPair =
      ctx.socketPair ??
      (() => {
        const Pair = (
          globalThis as {
            WebSocketPair?: new () => {
              readonly 0: DurableSocket;
              readonly 1: DurableSocket;
            };
          }
        ).WebSocketPair;
        if (Pair === undefined) throw unavailable();
        const pair = new Pair();
        return [pair[0], pair[1]];
      });
    this.#socketResponse =
      ctx.socketResponse ??
      ((socket) =>
        new Response(null, { status: 101, webSocket: socket } as ResponseInit));
  }

  async alarm(): Promise<void> {
    if (reserved(this.#id?.name)) return;
    this.#probe = undefined;
    try {
      if (!checkStoredFormat(this.#storage, this.#format).ok) return;
      const { root, stage } = this.#v3Data();
      await this.#loadRowCipher(root || stage, true);
      await this.#maintain();
    } finally {
      this.#probe = undefined;
    }
  }

  async #maintain(): Promise<void> {
    const data = this.#v3Data();
    this.#maintenanceAt = undefined;
    if (data.root) {
      if (this.#selection.selected) return await this.#alarmV3();
      this.#closeSockets("restored");
      return;
    }
    if (data.stage) return;
    if (!(await this.#isProvisioned())) return;
    const { db } = this.#openWrite();
    maintainReceipts(db, Date.now());
    const next = receiptMaintenanceDeadline(db);
    if (next !== undefined)
      await this.#armMaintenance(Math.max(Date.now() + 1, next));
  }

  async #alarmV3(): Promise<void> {
    if (!this.#selection.selected) return;
    this.#maintenanceAt = undefined;
    try {
      const now = Date.now();
      for (const socket of this.#sockets.open()) {
        if (socket.readyState !== 1) continue;
        const attachment = this.#readAttachment(socket);
        if (!attachment) this.#closeSyncSocket(socket, "badFrame");
        else if (attachment.expiresAt <= now)
          this.#closeSyncSocket(socket, "expired");
      }
      const { next } = await maintainV3({
        image: this.#v3Image,
        db: writableStore(this.#storage),
        seal: this.#seal(),
        storage: this.#storage,
        checkpoint: async (options) => {
          const backing = await this.#backingPages();
          return portableContext.run(backing, () =>
            this.#checkpoint(options?.minimumBuckets),
          );
        },
        now: Date.now(),
        transcriptPages: this.#transcriptPages,
        bucketFillBytes: this.#bucketFillBytes,
        checkpointBucketsMax: this.#checkpointBucketsMax,
      });
      if (next !== null) await this.#armV3Maintenance(next);
    } catch {
      return;
    }
  }

  async #armV3Maintenance(time: number): Promise<void> {
    if (!this.#storage.setAlarm) return;
    const at = Math.max(Date.now() + 1, time);
    if (this.#maintenanceAt === undefined) {
      const existing = await this.#storage.getAlarm?.();
      this.#maintenanceAt = Math.min(
        this.#maintenanceAt ?? Infinity,
        existing ?? Infinity,
      );
    }
    if (at < this.#maintenanceAt) {
      this.#maintenanceAt = at;
      try {
        await this.#storage.setAlarm(at);
      } catch (error) {
        this.#maintenanceAt = undefined;
        throw error;
      }
    }
  }

  async #armV3WriteMaintenance(): Promise<boolean> {
    try {
      if (!this.#selection.selected || !this.#hasV3Root()) return true;
      const at = await checkpointArmAt({
        db: writableStore(this.#storage),
        seal: this.#seal(),
        storage: this.#storage,
        now: Date.now(),
        bucketFillBytes: this.#bucketFillBytes,
        checkpointBucketsMax: this.#checkpointBucketsMax,
      });
      if (at !== null) await this.#armV3Maintenance(at);
      return true;
    } catch {
      return false;
    }
  }

  readonly #reportStorageLimit = storageLimitReporter();

  async #armV3Refusal(error: ForgeFailure): Promise<void> {
    try {
      if (!this.#selection.selected || !this.#hasV3Root()) return;
    } catch {
      return;
    }
    if (error.error.code !== "STORAGE_LIMIT_EXCEEDED") return;
    const observed = error.error.observed;
    if (!isObject(observed)) return;
    const { dimension, buckets } = observed;
    this.#reportStorageLimit(dimension, observed.limitBytes, Date.now());
    if (
      dimension !== "snapshot" &&
      dimension !== "bucket" &&
      dimension !== "directory"
    )
      return;
    if (
      typeof buckets !== "number" ||
      !Number.isSafeInteger(buckets) ||
      buckets < 1
    )
      return;
    if (buckets >= this.#checkpointBucketsMax) return;
    try {
      await requestV3Growth(this.#storage, buckets);
      await this.#armV3Maintenance(Date.now() + V3_ARM_FLOOR_MS);
    } catch {
      return;
    }
  }

  async #armV3Retention(): Promise<void> {
    try {
      if (!this.#selection.selected || !this.#hasV3Root()) return;
      const next = retentionNextAt(
        writableStore(this.#storage),
        this.#seal(),
        Date.now(),
      );
      if (next !== null) await this.#armV3Maintenance(next);
    } catch {
      return;
    }
  }

  async #checkpoint(
    minimumBuckets?: number,
  ): Promise<{ coveredHead: number; more: boolean }> {
    const db = writableStore(this.#storage);
    const seal = this.#seal();
    return guardedCheckpoint(this.#storage, () =>
      checkpointV3(
        db,
        seal,
        this.#storage,
        this.#v3Image,
        (image) => {
          if (image === undefined || this.#v3Image === undefined)
            this.#v3Image = image;
        },
        Project.admitLeaseRequest,
        this.#transcriptPages,
        this.#bucketFillBytes,
        portableContext.getStore(),
        this.#checkpointBucketsMax,
        minimumBuckets,
      ),
    );
  }

  async #armMaintenance(time: number): Promise<void> {
    if (!this.#storage.setAlarm) return;
    if (this.#maintenanceAt === undefined) {
      const existing = await this.#storage.getAlarm?.();
      this.#maintenanceAt = Math.min(
        this.#maintenanceAt ?? Infinity,
        existing ?? Infinity,
      );
    }
    if (time < this.#maintenanceAt) {
      this.#requireV2();
      this.#maintenanceAt = time;
      try {
        await this.#storage.setAlarm(time);
      } catch (error) {
        this.#maintenanceAt = undefined;
        throw error;
      }
    }
  }

  #refusal(): ForgeFailure {
    if (this.#id?.toString()) return fail("INPUT_CONFLICT", V2_REFUSAL);
    try {
      this.#seal();
    } catch (error) {
      if (error instanceof ForgeFailure) return error;
      throw error;
    }
    return fail("INPUT_CONFLICT", V2_REFUSAL);
  }

  #dekScope() {
    if (this.#ownProjects.length !== 1 || this.#id === undefined)
      return undefined;
    const project = this.#ownProjects[0]!;
    const scope = this.#id.toString();
    return project === "" || scope === "" ? undefined : { project, scope };
  }

  #mintsKey(request: Request): boolean {
    if (request.method !== "POST") return false;
    const segments = new URL(request.url).pathname.split("/");
    const project = segments[1] === "p" ? segments[2] : undefined;
    if (project === undefined || !this.#ownProjects.includes(project))
      return false;
    const route = segments[3] ?? "";
    return (
      segments[4] === undefined &&
      (route === "provision" ||
        route === "restore" ||
        route === "export" ||
        (this.#testV3 && route === "test-v3"))
    );
  }

  #unbindRows(): void {
    bindStorageRowCipher(this.#storage, undefined);
  }

  #plaintextRows(): void {
    bindStorageRowCipher(this.#storage, null);
  }

  async #loadRowCipher(mayMint: boolean, rewrap = false): Promise<void> {
    if (!this.#selection.selected) return this.#unbindRows();
    const run = this.#rowCipherQueue.then(() =>
      this.#loadRowCipherNow(mayMint, rewrap),
    );
    this.#rowCipherQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #loadRowCipherNow(mayMint: boolean, rewrap: boolean): Promise<void> {
    const kms = () =>
      fail(
        "KMS_UNAVAILABLE",
        "The project data key cannot be unwrapped by the configured key",
      );
    const db = writableStore(this.#storage);
    const scope = this.#dekScope();
    const dekRow = this.#v3Data().dek && hasDekRow(db);
    if (scope === undefined) {
      this.#unbindRows();
      if (dekRow) throw kms();
      this.#plaintextRows();
      return;
    }
    let wrap: ReturnType<typeof projectKeyWrap>;
    try {
      wrap = projectKeyWrap(this.#env, scope.project, this.#kmsFetch);
    } catch (error) {
      this.#unbindRows();
      throw error;
    }
    if (wrap === undefined) {
      this.#unbindRows();
      if (dekRow) throw kms();
      this.#plaintextRows();
      return;
    }
    if (!dekRow && !mayMint) {
      this.#plaintextRows();
      return;
    }
    if (!hasStorageRowCipher(this.#storage)) this.#unbindRows();
    try {
      if (rewrap)
        try {
          await rewrapDeks(db, wrap, this.#dekCache, scope);
        } catch (error) {
          safeErrorLog("project.dek_rewrap_failed", error);
        }
      const dek = await activeDek(db, wrap, this.#dekCache, scope, Date.now());
      bindStorageRowCipher(this.#storage, rowCipherOf(scope, dek));
    } catch (error) {
      this.#unbindRows();
      throw error;
    }
  }

  #v3Data(): {
    root: boolean;
    stage: boolean;
    backing: boolean;
    dek: boolean;
  } {
    if (this.#probe !== undefined) return this.#probe;
    const names = writableStore(this.#storage).all(V3_DATA_PROBE);
    const root = names.some((row) => row.name === ROOT);
    this.#v3Root = root;
    this.#probe = {
      root,
      stage: names.some((row) => row.name === "cloud_v3_restore"),
      backing: names.some((row) => row.name === BACKING),
      dek: names.some((row) => row.name === "cloud_v3_dek"),
    };
    return this.#probe;
  }

  #hasV3Root(): boolean {
    return (this.#v3Root ??= hasV3Root(writableStore(this.#storage)));
  }

  #seal(): Seal {
    return sealOf(this.#env, this.#id);
  }

  #auditKey(): Buffer | undefined {
    return sealKeys(this.#env.V3_SEAL_KEY)?.[0].bytes;
  }

  #image(db: SqlDatabase, seal: Seal): V3Image {
    if (this.#v3Image === undefined || this.#v3Image.stale)
      this.#v3Image = recoverV3(
        db,
        seal,
        ordinaryCheck(db, this.#transcriptPages, this.#bucketFillBytes),
      );
    return this.#v3Image;
  }

  #requireV2(): void {
    const data = this.#v3Data();
    if (data.root) throw fail("INPUT_CONFLICT", V2_REFUSAL);
    if (data.stage) throw fail("INPUT_CONFLICT", RESTORE_REFUSAL);
  }

  #directory(): DirectoryPort {
    const directory = this.#browser.directory;
    if (directory === undefined)
      throw fail(
        "AUTH_CONFIG_UNAVAILABLE",
        "The member directory is not configured",
      );
    return directory;
  }

  async #isConfiguredOwner(approver: string): Promise<boolean> {
    const issuer = this.#env.CLERK_ISSUER,
      subject = this.#env.FORGE_OWNER_SUBJECT;
    if (
      typeof issuer !== "string" ||
      issuer === "" ||
      typeof subject !== "string" ||
      subject === ""
    )
      return false;
    this.#ownerApprover ??= approverOf({ issuer, subject });
    this.#configuredOwner = await this.#ownerApprover;
    return same(approver, this.#configuredOwner);
  }

  #revokeApprover(project: string, input: Record<string, unknown>) {
    const hasId = input.id !== undefined,
      hasApprover = input.approver !== undefined;
    if (hasId === hasApprover)
      throw fail("INPUT_INVALID", "Exactly one of id or approver is required");
    const presented = input.approver;
    if (
      hasApprover &&
      (typeof presented !== "string" || !/^[0-9a-f]{64}$/.test(presented))
    )
      throw fail(
        "INPUT_INVALID",
        "approver must be 64 lowercase hex characters",
      );
    if (typeof presented === "string")
      this.#invalidateMember(project, presented);
    return presented;
  }

  #invalidateMember(project: string, approver: string): void {
    const entry = this.#memberCache.get(`${project}\0${approver}`);
    if (entry) {
      entry.invalidated = this.#memberSequence;
      entry.role = undefined;
      entry.until = 0;
    }
  }

  #cachedReadOnly(
    project: string,
    approver: string | null | undefined,
  ): boolean | undefined {
    if (approver == null || approver === this.#configuredOwner) return false;
    const entry = this.#memberCache.get(`${project}\0${approver}`);
    if (entry?.role === undefined || Date.now() >= entry.until)
      return undefined;
    return !roleAllows(entry.role, "write");
  }

  #currentReadOnly(
    project: string,
    approver: string | null | undefined,
  ): boolean {
    const current = this.#cachedReadOnly(project, approver);
    if (current === undefined) throw this.#membershipExpired();
    return current;
  }
  #membershipExpired() {
    return new ForgeFailure({
      code: "UNAVAILABLE",
      message: "Membership check expired. Try again.",
      retry: "safe",
    });
  }

  async #assertApproverCurrent(
    project: string,
    approver: string | null | undefined,
    fresh = false,
  ): Promise<MemberRole | undefined> {
    if (approver === null || approver === undefined) return undefined;
    if (await this.#isConfiguredOwner(approver)) return "owner";
    const directory = directoryClient(this.#env) ?? this.#browser.directory;
    if (directory === undefined)
      throw fail(
        "AUTH_FORBIDDEN",
        "Membership is no longer granted for this project",
      );
    const cacheKey = `${project}\0${approver}`;
    const cached = fresh ? undefined : this.#memberCache.get(cacheKey);
    if (cached?.role !== undefined && Date.now() < cached.until)
      return cached.role;
    if (
      directory.approverRole === undefined &&
      directory.isApproverMember === undefined
    )
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: "The member directory is unavailable",
        retry: "safe",
      });
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!this.#membershipReads.take(cacheKey, Date.now(), false).allowed)
        throw this.#membershipExpired();
      let entry = this.#memberCache.get(cacheKey);
      if (!entry) {
        if (this.#memberCache.size >= MEMBER_CACHE_LIMIT) {
          const oldest = this.#memberCache.keys().next();
          if (!oldest.done) this.#memberCache.delete(oldest.value);
        }
        entry = { until: 0, role: undefined, started: 0, invalidated: 0 };
        this.#memberCache.set(cacheKey, entry);
      }
      const started = ++this.#memberSequence;
      let role: MemberRole | undefined;
      try {
        role =
          directory.approverRole !== undefined
            ? await directory.approverRole(project, approver)
            : (await directory.isApproverMember!(project, approver))
              ? MEMBER_ROLE
              : undefined;
      } catch {
        throw new ForgeFailure({
          code: "UNAVAILABLE",
          message: "The member directory is unavailable",
          retry: "safe",
        });
      }
      if (
        this.#memberCache.get(cacheKey) !== entry ||
        started <= entry.invalidated
      )
        continue;
      if (started > entry.started) {
        entry.started = started;
        entry.role = role;
        entry.until = Date.now() + MEMBER_RECHECK_MS;
      }
      if (entry.role === undefined)
        throw fail(
          "AUTH_FORBIDDEN",
          "Membership is no longer granted for this project",
        );
      if (Date.now() < entry.until) return entry.role;
    }
    throw this.#membershipExpired();
  }

  #requireCurrentWriter(
    project: string,
    approver: string | null | undefined,
  ): void {
    if (this.#currentReadOnly(project, approver))
      throw fail("AUTH_FORBIDDEN", "Viewer role is read-only");
  }

  #requireRole(
    role: MemberRole | undefined,
    action: "write" | "owner_admin" | "manage_members",
    message: string,
  ): void {
    if (role !== undefined && !roleAllows(role, action))
      throw fail("AUTH_FORBIDDEN", message);
  }

  async #memberAdmin(
    request: Request,
    project: string,
  ): Promise<{
    readonly role: MemberRole;
    readonly approver: string | undefined;
    readonly recheck: () => void;
  }> {
    const presented = bearer(request);
    if (presented === undefined || !wellFormed(presented))
      return { role: "owner", approver: undefined, recheck: () => undefined };
    const parts = await tokenParts(presented);
    const v3 = this.#selection.selected && this.#hasV3Root();
    const verify = () => {
      if (v3)
        return authorizeV3Token(
          writableStore(this.#storage),
          this.#seal(),
          parts,
          Date.now(),
        );
      const db = readOnlyStore(this.#storage, TOKENS, [TOKEN_LOOKUP]);
      if (db === undefined) throw fail("AUTH_INVALID", "Token is not valid");
      return authorizeToken(db, parts, Date.now(), this.#auditKey());
    };
    if (!v3 && !(await this.#isProvisioned()))
      throw fail("AUTH_INVALID", "Token is not valid");
    const checked = verify();
    if (checked.approver === null)
      throw fail("AUTH_FORBIDDEN", "Owner or admin role is required");
    const configuredOwner = await this.#isConfiguredOwner(checked.approver);
    const role = configuredOwner
      ? "owner"
      : await this.#assertApproverCurrent(project, checked.approver, true);
    if (role === undefined || !roleAllows(role, "manage_members"))
      throw fail("AUTH_FORBIDDEN", "Owner or admin role is required");
    return {
      role,
      approver: configuredOwner ? undefined : checked.approver,
      recheck: () => void verify(),
    };
  }

  async #revokeDevices(
    project: string,
    approver: string,
  ): Promise<
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: unknown }
  > {
    const response = await this.#serve(
      new Request(
        `https://project.internal/p/${encodeURIComponent(project)}/revoke`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ approver }),
        },
      ),
    );
    const envelope = (await response.json().catch(() => undefined)) as
      { ok?: boolean; value?: unknown; error?: unknown } | undefined;
    return response.ok && envelope?.ok === true
      ? { ok: true, value: envelope.value }
      : { ok: false, error: envelope?.error ?? { code: "UNAVAILABLE" } };
  }

  // Forgets a half-finished paged restore: its staged rows and its place in the page order.
  async #abandon(): Promise<void> {
    clearStaged(this.#open().db);
    await this.#storage.delete(STAGED);
  }

  // A cached public handle must not suppress later admitted initialization.
  #open(): { db: SqlDatabase; owner: StateOwner } {
    if (this.#opened === undefined) {
      const db = writableStore(this.#storage);
      const owner = new StateOwner(db, { now: () => Date.now() });
      this.#opened = { db, owner };
    }
    return this.#opened;
  }

  #openWrite(stagedRestore = false): { db: SqlDatabase; owner: StateOwner } {
    this.#requireV2();
    const opened = this.#open();
    if (!this.#initialized) {
      opened.db.transaction(() => {
        initializePragma(this.#storage);
        opened.owner.initialize([domain], stagedRestore);
      });
      this.#initialized = true;
    }
    return opened;
  }

  #public(...tables: string[]): { db: SqlDatabase; owner: StateOwner } {
    for (const table of tables)
      if (readOnlyStore(this.#storage, table, []) === undefined)
        throw fail("UNAVAILABLE", "Project maintenance is required");
    return this.#open();
  }

  #v3LoginMinter(db: SqlDatabase, seal: Seal): LoginMinter {
    return async ({ device, session, approver }) => {
      const token = await issueV3Token(
        db,
        seal,
        {
          device,
          session,
          agent: null,
          harness: null,
          ttlMs: V3_MAX_TTL_MS,
        },
        Date.now(),
        approver,
      );
      await this.#armV3Retention();
      return {
        id: String(token.id),
        token: String(token.token),
        device: String(token.device),
        expiresAt: String(token.expiresAt),
        revoke: () => {
          let opened: V3Image | undefined;
          let openedHead = 0;
          const image = () => {
            const loaded = this.#image(db, seal);
            if (opened === undefined) {
              opened = loaded;
              openedHead = loaded.head;
            }
            return loaded;
          };
          try {
            revokeV3Token(
              db,
              seal,
              String(token.id),
              Date.now(),
              image,
              (goneDevice, goneSession) =>
                this.#presence.drop(goneDevice, goneSession),
            );
            void this.#armV3Retention();
          } finally {
            this.#closeSockets("revoked", `token:${String(token.id)}`);
            if (opened !== undefined)
              void this.#afterCommit(opened, openedHead).catch(() => undefined);
          }
        },
      };
    };
  }

  #v2PortalDevices(db: SqlDatabase): LocalPortalDevices {
    return {
      list: (approver, now) => tokensByApprover(db, approver, now),
      owned: (id, approver) => ownedToken(db, id, approver) !== undefined,
      revoke: (id) => this.#revokeOwnedDevice(id),
    };
  }

  #v3PortalDevices(db: SqlDatabase, seal: Seal): LocalPortalDevices {
    let opened: V3Image | undefined;
    let openedHead = 0;
    const image = () => {
      const loaded = this.#image(db, seal);
      if (opened === undefined) {
        opened = loaded;
        openedHead = loaded.head;
      }
      return loaded;
    };
    return {
      list: (approver, now) =>
        tokenInventoryReadOnly(db, seal)
          .filter(
            ({ fields }) =>
              fields.approver === approver &&
              fields.revokedAt === null &&
              fields.expiresAt > now,
          )
          .map(({ fields }) => {
            const naming: [string, string][] = [];
            for (const [name, value] of [
              ["session", fields.session],
              ["agent", fields.agent],
              ["harness", fields.harness],
            ] as const)
              if (typeof value === "string") naming.push([name, value]);
            return {
              id: fields.id,
              device: fields.device,
              expiresAt: new Date(fields.expiresAt).toISOString(),
              naming,
            } satisfies OwnedDevice;
          }),
      owned: (id, approver) => {
        const token = authenticV3Token(db, seal, id);
        return (
          token !== undefined &&
          token.revokedAt === null &&
          typeof token.approver === "string" &&
          same(token.approver, approver)
        );
      },
      revoke: async (id) => {
        try {
          revokeV3Token(db, seal, id, Date.now(), image, (device, session) =>
            this.#presence.drop(device, session),
          );
          await this.#armV3Retention();
        } finally {
          this.#closeSockets("revoked", `token:${id}`);
          if (opened !== undefined) await this.#afterCommit(opened, openedHead);
        }
      },
    };
  }

  #isBootstrapProject(): boolean {
    const bootstrap = this.#env.FORGE_CLOUD_PROJECT;
    if (
      typeof bootstrap !== "string" ||
      bootstrap === "" ||
      this.#id === undefined
    )
      return false;
    const projects = this.#env.PROJECTS as
      Partial<ProjectNamespace> | undefined;
    if (typeof projects?.idFromName !== "function") return false;
    try {
      const id = this.#id.toString();
      return id !== "" && projects.idFromName(bootstrap)?.toString() === id;
    } catch {
      return false;
    }
  }

  #portalDevices(local: LocalPortalDevices): webLogin.WebLoginDevices {
    const own =
      this.#ownProjects[0] ??
      (typeof this.#env.FORGE_CLOUD_PROJECT === "string"
        ? this.#env.FORGE_CLOUD_PROJECT
        : "");
    const admitted = admittedProjects(this.#env);
    const projects =
      admitted.includes(own) || own === "" ? admitted : [own, ...admitted];
    const stale = (project: string): webLogin.PortalProject => ({
      project,
      stale: true,
      devices: [],
    });
    const allowedProjects = async (
      approver: string,
      identity: DirectoryIdentity,
    ): Promise<readonly string[]> => {
      if (await this.#isConfiguredOwner(approver)) return projects;
      const directory = this.#browser.directory;
      if (directory?.memberRoles === undefined)
        return (await memberAllowed(directory, own, identity)) ? [own] : [];
      const asked = [
        own,
        ...projects.filter((project) => project !== own),
      ].slice(0, MAX_ROLE_BATCH_PROJECTS);
      try {
        const roles = await directory.memberRoles(
          asked,
          identity.issuer,
          identity.subject,
        );
        return projects.filter((project) => roles.has(project));
      } catch {
        return [];
      }
    };
    const listProjects = async (
      approver: string,
      now: number,
      allowed: readonly string[],
    ): Promise<readonly webLogin.PortalProject[]> => {
      const out: webLogin.PortalProject[] = [];
      let calls = 0;
      for (const project of allowed) {
        if (project !== own && calls >= MAX_FANOUT_PROJECTS) {
          out.push(stale(project));
          continue;
        }
        if (project !== own) calls++;
        try {
          const devices =
            project === own
              ? await local.list(approver, now)
              : await portalCall(
                  this.#env,
                  project,
                  "portallist",
                  { approver },
                  ["portal-list", project, approver],
                ).then(({ ok, body }) =>
                  ok && body?.ok === true
                    ? portalDevicesOf(body.devices)
                    : undefined,
                );
          out.push(
            devices === undefined
              ? stale(project)
              : { project, stale: false, devices },
          );
        } catch {
          out.push(stale(project));
        }
      }
      return out;
    };
    const revokeIn = async (
      project: string,
      id: string,
      approver: string,
      allowed: readonly string[],
    ): Promise<webLogin.PortalRevokeStatus> => {
      if (!allowed.includes(project)) return "refused";
      if (project === own) {
        try {
          if (!(await local.owned(id, approver))) return "refused";
          await local.revoke(id);
          return "revoked";
        } catch {
          return "failed";
        }
      }
      try {
        const { ok, body } = await portalCall(
          this.#env,
          project,
          "portalrevoke",
          { id, approver },
          ["portal-revoke", project, id, approver],
        );
        if (!ok || body?.ok !== true) return "failed";
        return body.revoked === true ? "revoked" : "refused";
      } catch {
        return "stale";
      }
    };
    return {
      ownProject: own,
      allowedProjects,
      listProjects,
      revokeIn,
      revokeAll: async (approver, allowed) => {
        const out: webLogin.PortalRevokeOutcome[] = [];
        for (const entry of await listProjects(approver, Date.now(), allowed)) {
          if (entry.stale) {
            out.push({ project: entry.project, status: "stale", count: 0 });
            continue;
          }
          let count = 0;
          let status: webLogin.PortalRevokeStatus = "revoked";
          for (const device of entry.devices) {
            const result = await revokeIn(
              entry.project,
              device.id,
              approver,
              allowed,
            );
            if (result === "revoked") count++;
            else status = result;
          }
          out.push({ project: entry.project, status, count });
        }
        return out;
      },
    };
  }

  #revokeOwnedDevice(id: string): Record<string, unknown> {
    const { db, owner } = this.#openWrite();
    return db.transaction(() => revokeV2Token(db, owner, id, Date.now()));
  }

  #hasTokenApprover(): boolean {
    return this.#storage.sql.exec(TOKEN_APPROVER_PROBE).toArray().length === 1;
  }

  async #organization(project: string) {
    try {
      const org = await this.#directory().projectOrg?.(project);
      if (org === undefined) return { state: "unavailable" };
      return org === null ? { state: "unbound" } : { state: "bound", ...org };
    } catch {
      return { state: "unavailable" };
    }
  }

  async #isProvisioned(): Promise<boolean> {
    if (!this.#provisioned)
      this.#provisioned = (await this.#storage.get(PROVISIONED)) === true;
    return this.#provisioned;
  }

  async #v2Data(db: SqlDatabase): Promise<boolean> {
    const [provisioned, staged] = await Promise.all([
      this.#storage.get(PROVISIONED),
      this.#storage.get(STAGED),
    ]);
    return hasV2Data(db, provisioned, staged);
  }

  #readiness(): UpgradeReadiness {
    const ledger = "SELECT id FROM state_migrations ORDER BY id";
    const version = `SELECT value FROM ${PRAGMA_TABLE} WHERE name='user_version'`;
    const db = readOnlyStore(this.#storage, "state_migrations", [
      ledger,
      version,
      WATERMARK_INDEX_PROBE,
    ]);
    if (
      !db ||
      !readOnlyStore(this.#storage, PRAGMA_TABLE, []) ||
      db.get(version)?.value !== 0
    )
      throw fail("INPUT_CONFLICT", "Project schema is not compatible");
    const known = [...stateMigrations, ...domain.migrations].map((m) => m.id);
    const applied = new Set(db.all(ledger).map((row) => String(row.id)));
    const index = db.get(WATERMARK_INDEX_PROBE) !== undefined;
    if (
      [...applied].some((id) => !known.includes(id)) ||
      (applied.has("005_state_events_namespace_index") && !index)
    )
      throw fail("INPUT_CONFLICT", "Project schema is not compatible");
    const pending = known.filter((id) => !applied.has(id));
    return { ready: index && pending.length === 0, index, pending };
  }

  // The stored lease as is, read through a view of the lease table: a read never sets up storage, and no table is no lease.
  async #holder(subject: string): Promise<LeaseRecord | undefined> {
    if (!(await this.#isProvisioned())) return undefined;
    const db = readOnlyStore(this.#storage, "state_leases", [LEASE_SELECT]);
    return db === undefined
      ? undefined
      : new StateOwner(db, { now: () => Date.now() }).lease(NAMESPACE, subject);
  }

  async #sync(request: Request, url: URL): Promise<Response> {
    if (request.method !== "GET")
      return Response.json(
        {
          ok: false,
          error: {
            code: "INPUT_INVALID",
            message: "Sync requires GET",
            retry: "never",
          },
        },
        { status: 405, headers: { Allow: "GET" } },
      );
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket")
      throw fail("INPUT_INVALID", "Sync requires a WebSocket upgrade");
    if (url.search !== "")
      throw fail("INPUT_INVALID", "Sync takes no query parameters");
    if (
      request.headers.has("origin") ||
      request.headers.has("X-Forge-Owner") ||
      request.headers.has("X-Forge-Owner-Expires")
    )
      throw fail("AUTH_FORBIDDEN", "Sync needs a device token");
    const presented = bearer(request);
    if (presented === undefined)
      throw fail("AUTH_REQUIRED", "A device token is required");
    if (!wellFormed(presented))
      throw fail("AUTH_FORBIDDEN", "Sync needs a device token");
    const parts = await tokenParts(presented);
    if (!this.#hasV3Root() && !(await this.#isProvisioned()))
      throw fail("AUTH_INVALID", "Token is not valid");
    if (!this.#hasV3Root()) {
      const view = readOnlyStore(this.#storage, TOKENS, [TOKEN_LOOKUP]);
      if (view === undefined) throw fail("AUTH_INVALID", "Token is not valid");
      authorize(view, parts, Date.now(), this.#auditKey());
      throw fail("INPUT_CONFLICT", "Sync requires a selected v3 project");
    }
    const seal = this.#seal();
    const db = writableStore(this.#storage);
    const checked = authorizeV3Token(db, seal, parts, Date.now());
    await this.#assertApproverCurrent(
      url.pathname.split("/")[2]!,
      checked.approver,
    );
    const token = authorizeV3Token(db, seal, parts, Date.now());
    if (!this.#selection.selected || !this.#hasV3Root())
      throw fail("INPUT_CONFLICT", "Sync requires a selected v3 project");
    const tag = `token:${token.id}`;
    const own = this.#sockets
      .open(tag)
      .filter((socket) => socket.readyState === 1).length;
    const open =
      this.#sockets.open().filter((socket) => socket.readyState === 1).length -
      own;
    if (open >= SYNC_SOCKET_CAP)
      return Response.json(
        {
          ok: false,
          error: {
            code: "STORAGE_LIMIT_EXCEEDED",
            message: "This project has too many sync sockets",
            retry: "never",
          },
        },
        { status: 429 },
      );
    for (const socket of this.#sockets.open(tag))
      this.#closeSyncSocket(socket, "replaced");
    const [client, server] = this.#socketPair();
    const image = this.#image(db, seal);
    const attachment: SyncAttachment = {
      tokenId: token.id,
      expiresAt: token.expiresAt,
      epoch: syncEpoch(image.root),
      helloed: false,
    };
    this.#sockets.accept(server, [tag]);
    server.serializeAttachment(attachment);
    this.#syncAttachments.set(server, attachment);
    return this.#socketResponse(client);
  }

  #readAttachment(socket: DurableSocket): SyncAttachment | undefined {
    const cached = this.#syncAttachments.get(socket);
    if (cached !== undefined) return cached;
    const attachment = readSyncAttachment(socket);
    if (attachment !== undefined) this.#syncAttachments.set(socket, attachment);
    return attachment;
  }

  #closeSyncSocket(
    socket: DurableSocket,
    reason: keyof typeof SYNC_CLOSE,
  ): void {
    this.#syncAttachments.delete(socket);
    closeSync(socket, reason);
  }

  #send(socket: DurableSocket, text: string): void {
    try {
      socket.send(text);
    } catch {
      this.#syncAttachments.delete(socket);
      try {
        socket.close();
      } catch {
        return;
      }
    }
  }

  #closeSockets(reason: "restored" | "revoked", tag?: string): void {
    for (const socket of this.#sockets.open(tag))
      this.#closeSyncSocket(socket, reason);
  }

  #clearSyncHistory(): void {
    this.#syncHistory.length = 0;
    this.#syncHistoryFloor = undefined;
  }

  #pendingFor(socket: DurableSocket) {
    const pending = this.#pendingFrames.get(socket) ?? {};
    this.#pendingFrames.set(socket, pending);
    return pending;
  }

  #flushFrames(): void {
    for (const [socket, pending] of this.#pendingFrames) {
      this.#pendingFrames.delete(socket);
      if (socket.readyState !== 1) continue;
      if (pending.push && this.#liveAttachment(socket))
        this.#send(socket, pending.push);
      if (socket.readyState === 1 && pending.hello !== undefined)
        this.webSocketMessage(socket, pending.hello);
      if (socket.readyState === 1 && pending.ping)
        this.webSocketMessage(socket, "ping");
    }
  }

  #pushChanged(image: V3Image, headBefore?: number): void {
    if (image.changed.size === 0) return;
    const prefix =
      (this.#env as { FORGE_CLOUD_ID_PREFIX?: string }).FORGE_CLOUD_ID_PREFIX ??
      "work";
    const issues = syncCommitIssues(image.changed, prefix);
    image.changed.clear();
    if (issues === undefined) {
      this.#clearSyncHistory();
      this.#syncHistoryFloor = image.head;
    } else if (issues.length > 0) {
      if (this.#syncHistoryFloor === undefined)
        this.#syncHistoryFloor = headBefore ?? image.head;
      this.#syncHistory.push({ head: image.head, issues });
      while (this.#syncHistory.length > SYNC_HISTORY_CAP) {
        const evicted = this.#syncHistory.shift();
        if (evicted !== undefined) this.#syncHistoryFloor = evicted.head;
      }
    }
    const open = this.#sockets
      .open()
      .filter((socket) => socket.readyState === 1);
    if (open.length === 0) return;
    const epoch = syncEpoch(image.root);
    const text =
      (issues === undefined
        ? undefined
        : changedFrameText(epoch, image.head, issues)) ??
      syncPositionFrame("resync", epoch, image.head);
    if (this.#pendingRevokes > 0) {
      for (const socket of open) {
        const pending = this.#pendingFor(socket);
        pending.push =
          pending.push === undefined
            ? text
            : syncPositionFrame("resync", epoch, image.head);
      }
      return;
    }
    const live: { socket: DurableSocket; attachment: SyncAttachment }[] = [];
    for (const socket of open) {
      const attachment = this.#readAttachment(socket);
      if (attachment === undefined) this.#closeSyncSocket(socket, "badFrame");
      else live.push({ socket, attachment });
    }
    if (live.length === 0) return;
    const db = writableStore(this.#storage);
    if (
      !hasStorageRowCipher(this.#storage) &&
      this.#v3Data().dek &&
      hasDekRow(db)
    ) {
      for (const { socket } of live) this.#closeSyncSocket(socket, "restored");
      return;
    }
    let tokens: Map<string, TokenFields | "corrupt">;
    try {
      tokens = authenticV3Tokens(
        db,
        this.#seal(),
        live.map(({ attachment }) => attachment.tokenId),
      );
    } catch {
      for (const { socket } of live) this.#closeSyncSocket(socket, "badFrame");
      return;
    }
    const now = Date.now();
    for (const { socket, attachment } of live) {
      const token = tokens.get(attachment.tokenId);
      if (token === "corrupt") this.#closeSyncSocket(socket, "badFrame");
      else if (token === undefined || token.revokedAt !== null)
        this.#closeSyncSocket(socket, "revoked");
      else if (token.expiresAt <= now || attachment.expiresAt <= now)
        this.#closeSyncSocket(socket, "expired");
      else this.#send(socket, text);
    }
  }

  async #afterCommit(image: V3Image, head: number): Promise<void> {
    try {
      this.#pushChanged(image, head);
    } finally {
      if (image.head !== head) await this.#armV3WriteMaintenance();
    }
  }

  #liveAttachment(
    socket: DurableSocket,
  ): ReturnType<typeof readSyncAttachment> {
    const attachment = this.#readAttachment(socket);
    if (attachment === undefined) {
      this.#closeSyncSocket(socket, "badFrame");
      return undefined;
    }
    const db = writableStore(this.#storage);
    if (
      !hasStorageRowCipher(this.#storage) &&
      this.#v3Data().dek &&
      hasDekRow(db)
    ) {
      this.#closeSyncSocket(socket, "restored");
      return undefined;
    }
    let token: ReturnType<typeof authenticV3Token>;
    try {
      token = authenticV3Token(db, this.#seal(), attachment.tokenId);
    } catch {
      this.#closeSyncSocket(socket, "badFrame");
      return undefined;
    }
    const now = Date.now();
    if (token === undefined || token.revokedAt !== null) {
      this.#closeSyncSocket(socket, "revoked");
      return undefined;
    }
    if (token.expiresAt <= now || attachment.expiresAt <= now) {
      this.#closeSyncSocket(socket, "expired");
      return undefined;
    }
    return attachment;
  }

  webSocketMessage(socket: DurableSocket, message: unknown): void {
    if (reserved(this.#id?.name)) return;
    if (!checkStoredFormat(this.#storage, this.#format).ok) {
      this.#closeSyncSocket(socket, "superseded");
      return;
    }
    if (this.#pendingRevokes > 0) {
      const pending = this.#pendingFor(socket);
      const frame = parseSyncFrame(message);
      if (frame === "ping") pending.ping = true;
      else if (frame === undefined || pending.hello !== undefined)
        this.#closeSyncSocket(socket, "badFrame");
      else
        pending.hello = JSON.stringify({
          type: "hello",
          epoch: frame.epoch,
          head: frame.head,
        });
      return;
    }
    const attachment = this.#liveAttachment(socket);
    if (attachment === undefined) return;
    const db = writableStore(this.#storage);
    const frame = parseSyncFrame(message);
    if (frame === undefined) {
      this.#closeSyncSocket(socket, "badFrame");
      return;
    }
    if (frame === "ping") {
      this.#send(socket, "pong");
      return;
    }
    if (attachment.helloed) {
      this.#closeSyncSocket(socket, "badFrame");
      return;
    }
    const next: SyncAttachment = { ...attachment, helloed: true };
    try {
      socket.serializeAttachment(next);
    } catch {
      this.#closeSyncSocket(socket, "badFrame");
      return;
    }
    this.#syncAttachments.set(socket, next);
    let epoch: string;
    let head: number;
    try {
      const image = this.#image(db, this.#seal());
      epoch = syncEpoch(image.root);
      head = image.head;
    } catch {
      this.#closeSyncSocket(socket, "restored");
      return;
    }
    if (
      attachment.epoch !== epoch ||
      (frame.epoch !== "" && frame.epoch !== epoch)
    ) {
      this.#closeSyncSocket(socket, "restored");
      return;
    }
    if (frame.head > head) {
      this.#closeSyncSocket(socket, "badFrame");
      return;
    }
    if (frame.head === head) {
      this.#send(socket, syncPositionFrame("ok", epoch, head, true));
      return;
    }
    if ((this.#syncHistoryFloor ?? head) > frame.head) {
      this.#send(socket, syncPositionFrame("resync", epoch, head, true));
      return;
    }
    const missed = new Set<string>();
    for (const event of this.#syncHistory)
      if (event.head > frame.head)
        for (const issue of event.issues) missed.add(issue);
    const issues = [...missed].sort(
      (a, b) => Number(a.split("-").at(-1)) - Number(b.split("-").at(-1)),
    );
    this.#send(
      socket,
      changedFrameText(epoch, head, issues, true) ??
        syncPositionFrame("resync", epoch, head, true),
    );
  }

  webSocketClose(socket: DurableSocket): void {
    this.#syncAttachments.delete(socket);
    try {
      socket.close();
    } catch {
      return;
    }
  }

  webSocketError(socket: DurableSocket): void {
    this.webSocketClose(socket);
  }

  async #backingPages(): Promise<PortableBackingPages | undefined> {
    if (!this.#selection.selected) return undefined;
    const data = this.#v3Data();
    if (!data.root || !data.backing) return undefined;
    const db = writableStore(this.#storage);
    const stored = readPortableBacking(db);
    if (stored === undefined || stored.source !== "r2") return undefined;
    const seal = this.#seal();
    if (stored.rootHash !== digestValue(readV3Root(db, seal)))
      throw portableUnavailable();
    if (this.#objects === undefined) throw portableUnavailable();
    const bytes = await this.#objects.get(stored.r2Key);
    if (bytes === null) throw portableUnavailable();
    try {
      const portable = readPortableObject(seal, stored.r2Key, bytes);
      if (
        portable.pin !== stored.manifestHash ||
        portable.pins.size !== stored.pins.size ||
        [...portable.pins].some(([id, hash]) => stored.pins.get(id) !== hash)
      )
        throw portableUnavailable();
      return portable;
    } catch {
      throw portableUnavailable();
    }
  }

  #formatRefusal(request: Request): Response | undefined {
    try {
      return storageFormatRefusal(request, this.#storage, this.#format);
    } catch (error) {
      const reply = repliesTyped(request)
        ? undefined
        : storageResponse(error, false, undefined, STATUS);
      if (reply === undefined) throw error;
      void request.body?.cancel().catch(() => undefined);
      return reply;
    }
  }

  async fetch(request: Request): Promise<Response> {
    const route = new URL(request.url).pathname.split("/")[3];
    const response =
      carriesPublisher(request) &&
      !(route === "inventory" && request.method === "GET") &&
      !(route === "apply" && request.method === "POST")
        ? Response.json(
            failed(fail("AUTH_FORBIDDEN", "Publisher token refused").error),
            { status: 403 },
          )
        : await this.#fetchProject(request);
    if (route === "publisher" || route === "inventory" || route === "apply")
      response.headers.set("Cache-Control", "no-store");
    return response;
  }

  async #fetchProject(request: Request): Promise<Response> {
    if (
      reserved(this.#id?.name) ||
      /^\/p\/(?:~|%7e)/i.test(new URL(request.url).pathname)
    )
      return refused();
    const segments = new URL(request.url).pathname.split("/");
    const routeName = segments[3] ?? "";
    const deferRowCipher =
      request.method === "POST" &&
      routeName === "publisher" &&
      segments[1] === "p" &&
      Boolean(segments[2]) &&
      segments.length === 4;
    const revoking = request.method === "POST" && routeName === "revoke";
    if (revoking) this.#pendingRevokes++;
    this.#probe = undefined;
    try {
      let localSource: string | undefined;
      let backing: PortableBackingPages | undefined;
      const readingHold = request.method === "GET" && routeName === "hold";
      const sqlOnly =
        routeName === "publisher" ||
        readingHold ||
        (request.method === "GET" && routeName === "devices");
      try {
        const formatRefusal = this.#formatRefusal(request);
        if (formatRefusal !== undefined) return formatRefusal;
        const project =
          this.#ownProjects.length === 1 ? this.#ownProjects[0] : undefined;
        if (isLocalSourceProject(this.#env, project)) localSource = project;
        if (!deferRowCipher) await this.#loadRowCipher(this.#mintsKey(request));
        backing = sqlOnly ? undefined : await this.#backingPages();
      } catch (caught) {
        const error = storageFailure(caught) ?? caught;
        await discard(request);
        if (!(error instanceof ForgeFailure)) {
          safeErrorLog("project.internal_error", error);
          return Response.json(
            {
              ok: false,
              error: {
                code: "INTERNAL",
                message: "Server error",
                retry: "safe",
              },
            },
            { status: 500 },
          );
        }
        return Response.json(failed(error.error, error.reasonId), {
          status: STATUS[error.error.code] ?? 500,
        });
      }
      return await portableContext.run(backing, async () => {
        const response = await withV3WritePolicy({ localSource }, () =>
          this.#serve(request),
        );
        if (
          response.status < 400 &&
          routeName !== "publisher" &&
          routeName !== "inventory" &&
          !readingHold &&
          !this.#v3Rearm &&
          new URL(request.url).pathname.split("/")[3] !== "test-v3" &&
          this.#v3Data().root
        ) {
          if (await this.#armV3WriteMaintenance()) this.#v3Rearm = true;
        }
        return response;
      });
    } finally {
      this.#probe = undefined;
      if (revoking && --this.#pendingRevokes === 0) this.#flushFrames();
    }
  }

  async #serve(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const segments = url.pathname.split("/");
      const route = segments[3] ?? "";
      const subroute =
        segments[4] === undefined ? route : `${route}/${segments[4]}`;
      const data = this.#v3Data();
      if ((data.root || data.stage) && !this.#selection.selected)
        this.#closeSockets("restored");
      const pathProject = segments[1] === "p" ? segments[2] : undefined;
      if (
        pathProject !== undefined &&
        this.#ownProjects.length > 0 &&
        !this.#ownProjects.includes(pathProject)
      ) {
        const refusal = fail(
          "AUTH_FORBIDDEN",
          "The requested project does not match this object",
        );
        if (repliesTyped(request))
          return Response.json(failed(refusal.error), { status: 403 });
        throw refusal;
      }
      if (route === "inventory" || route === "apply") {
        const method = route === "apply" ? "POST" : "GET";
        if (request.method !== method || segments.length !== 4 || !pathProject)
          throw fail("UNKNOWN_COMMAND", `Unknown ${route} route`);
        const project =
          this.#ownProjects.length === 1 ? this.#ownProjects[0] : undefined;
        const prefix = idPrefixOf(this.#env, project);
        if (
          !project ||
          !data.root ||
          !this.#selection.selected ||
          typeof prefix !== "string" ||
          !prefix
        )
          throw fail("INPUT_CONFLICT", "A selected v3 project is required");
        const token = bearer(request);
        if (!token) throw fail("AUTH_REQUIRED", "A bearer token is required");
        if (!token.startsWith("fpt_") || token === this.#env.ADMIN_TOKEN)
          throw fail("AUTH_FORBIDDEN", "Publisher login required");
        const db = writableStore(this.#storage);
        const seal = this.#seal();
        const source = request.headers.get("X-Forge-Publisher-Source") ?? "";
        const authorize = () =>
          authorizePublisher(db, seal, project, source, token, Date.now());
        authorize();
        if (route === "apply") {
          if (!isLocalSourceProject(this.#env, project))
            throw fail(
              "INPUT_CONFLICT",
              "This project is not published from a local Forge store",
            );
          const input = object(
            await bounded(request, PAGE_BYTES, "BATCH_TOO_LARGE"),
          );
          const image = this.#image(db, seal);
          const head = image.head;
          const now = this.#clock();
          const host = { project, source, prefix, now, authorize };
          try {
            const value = applyV3(db, seal, image, input, host);
            return Response.json({ ok: true, value: settled(value) });
          } finally {
            if (image.head !== head) await this.#afterCommit(image, head);
          }
        }
        const value = inventoryPageV3(
          db,
          this.#image(db, seal),
          prefix,
          url.searchParams,
        );
        return Response.json({ ok: true, value });
      }
      if (route === "publisher" && pathProject && segments.length === 4) {
        if (!data.root) throw fail("INPUT_CONFLICT", "A v3 root is required");
        if (request.method !== "POST" && request.method !== "GET")
          throw fail("UNKNOWN_COMMAND", "Unknown publisher method");
        const token = bearer(request);
        const forbidden = fail("AUTH_FORBIDDEN", "Configured owner required");
        if (!token) throw forbidden;
        const db = writableStore(this.#storage);
        const seal = this.#seal();
        const secret = this.#env.ADMIN_TOKEN;
        let recheck: () => string | undefined;
        if (
          typeof secret === "string" &&
          secret &&
          same(await sha256(secret), await sha256(token))
        ) {
          recheck = () => undefined;
        } else {
          const parts = await tokenParts(token);
          const { approver } = authorizeV3Token(db, seal, parts, Date.now());
          if (!approver || !(await this.#isConfiguredOwner(approver)))
            throw forbidden;
          recheck = () => {
            if (
              authorizeV3Token(db, seal, parts, Date.now()).approver !==
              approver
            )
              throw forbidden;
            return approver;
          };
        }
        const input =
          request.method === "POST"
            ? object(await bounded(request))
            : undefined;
        if (request.method === "POST" && input?.action !== "revoke")
          await this.#loadRowCipher(false);
        const value = db.transaction(() => {
          const approver = recheck();
          if (!approver && input?.action !== "revoke") throw forbidden;
          return publisher(db, seal, pathProject, approver, input, Date.now());
        });
        return Response.json({ ok: true, value });
      }
      if (route === "sync") return await this.#sync(request, url);
      if (data.root || data.stage) {
        if (!this.#selection.selected) {
          if (!(request.method === "GET" && route === "status")) {
            const publicRoute =
              url.pathname === REPORT_ROUTE ||
              isLoginRoute(request) ||
              isDeviceRoute(request) ||
              url.pathname === "/callback";
            if (publicRoute) throw fail("AUTH_FORBIDDEN", LOGIN_REFUSAL);
            if (ADMIN_ROUTES.has(subroute) || !this.#id?.toString()) {
              const refusal = this.#refusal();
              if (repliesTyped(request))
                return Response.json(failed(refusal.error), {
                  status: STATUS[refusal.error.code] ?? 500,
                });
              throw refusal;
            }
          }
        } else {
          if (url.pathname === REPORT_ROUTE)
            throw fail(
              "INPUT_CONFLICT",
              data.root ? V2_REFUSAL : RESTORE_REFUSAL,
            );
        }
      }
      if (url.pathname === REPORT_ROUTE) {
        if (request.method !== "GET") return appReply(405, { Allow: "GET" });
        try {
          const until = Number(request.headers.get(REPORT_UNTIL));
          if (
            !Number.isSafeInteger(until) ||
            until <= Date.now() ||
            !(await this.#isProvisioned()) ||
            until <= Date.now()
          )
            return appReply(401);
          const { FORGE_CLOUD_ID_PREFIX: prefix } = this.#env as {
            FORGE_CLOUD_ID_PREFIX: string;
          };
          const issue = readIssue(
            lazyViews(this.#storage),
            { id: url.searchParams.get("issue") },
            Date.now(),
            prefix,
          );
          const reply = await renderIssue(issue);
          return until > Date.now() ? reply : appReply(401);
        } catch (error) {
          if (error instanceof ForgeFailure && error.error.code === "NOT_FOUND")
            return appReply(404);
          if (
            error instanceof ForgeFailure &&
            error.error.code === "INPUT_INVALID"
          )
            return appReply(400);
          return appUnavailable();
        }
      }
      if (
        this.#testV3 &&
        request.method === "GET" &&
        /^\/p\/[^/]+\/test-v3\/presence$/.test(url.pathname) &&
        !url.search
      )
        return Response.json({
          ok: true,
          value: this.#presence.list(Date.now()),
        });
      const probe =
        this.#testV3 &&
        /^\/p\/[^/]+\/test-v3(?:\/(checkpoint|commits|command|claim|renew|release))?$/.exec(
          url.pathname,
        );
      if (probe && !url.search) {
        const seal = this.#seal();
        const db = writableStore(this.#storage);
        if (!probe[1] && request.method === "GET")
          return Response.json({
            ok: true,
            value: viewV3(this.#image(db, seal)),
          });
        if (probe[1] === "checkpoint" && request.method === "POST") {
          if (Object.keys(object(await bounded(request))).length)
            throw fail("INPUT_INVALID", "Expected an empty checkpoint body");
          const value = await this.#checkpoint();
          return Response.json({ ok: true, value });
        }
        if (request.method === "POST") {
          const lease = probe[1] !== "commits" && probe[1];
          const owner = request.headers.get("X-Forge-Owner");
          if (lease && owner === null)
            throw fail("AUTH_REQUIRED", "A device token is required");
          const typed = probe[1] === "command";
          const limit = typed ? MAX_COMMAND_BODY : MAX_BODY;
          const body = await bounded(request, limit);
          if (lease && owner !== null) {
            const expiresAt = Number(
              request.headers.get("X-Forge-Owner-Expires"),
            );
            const now = Date.now();
            if (typed) {
              tokenLive(expiresAt, now);
              const image = this.#image(db, seal);
              const head = image.head;
              try {
                return commandV3(db, seal, image, body, {
                  project: url.pathname.split("/")[2]!,
                  device: owner,
                  principal: ["owner", owner, owner],
                  prefix: (this.#env as { FORGE_CLOUD_ID_PREFIX?: string })
                    .FORGE_CLOUD_ID_PREFIX!,
                  expiresAt,
                  now,
                  approvalConfig: this.#env,
                });
              } finally {
                if (image.head !== head) await this.#afterCommit(image, head);
              }
            }
            const command = Project.admitLeaseRequest(
              probe[1] as "claim" | "renew" | "release",
              body,
              owner,
              null,
              undefined,
              expiresAt,
              now,
            );
            const image = this.#image(db, seal);
            const head = image.head;
            try {
              const value = leaseV3(db, seal, image, command, expiresAt, now);
              return Response.json({ ok: true, value });
            } finally {
              if (image.head !== head) await this.#afterCommit(image, head);
            }
          }
          const input = object(body);
          if (probe[1]) {
            let image: V3Image | undefined;
            let head = 0;
            const value = appendV3Frames(db, seal, input.frames, () => {
              image = this.#image(db, seal);
              head = image.head;
              return image;
            });
            if (image === undefined) throw unavailable();
            publishV3(image);
            await this.#afterCommit(image, head);
            return Response.json({ ok: true, value });
          }
          if (Object.keys(input).length)
            throw fail("INPUT_INVALID", "Expected an empty provision body");
          const legacy = await this.#v2Data(db);
          this.#presence.clear();
          this.#v3Image = provisionV3(
            db,
            seal,
            legacy || hasV3Restore(db),
            ordinaryCheck(db, this.#transcriptPages, this.#bucketFillBytes),
          );
          this.#clearSyncHistory();
          this.#v3Root = true;
          this.#probe = undefined;
          return Response.json({ ok: true, value: viewV3(this.#v3Image) });
        }
      }
      if (route === "hold" && this.#selection.selected) {
        if (request.method === "GET" && segments[4] === undefined) {
          const db = writableStore(this.#storage);
          if (!hasV3Root(db))
            throw fail("INPUT_CONFLICT", "A v3 root is required");
          const value = readV3Hold(db, this.#seal());
          return Response.json({ ok: true, value });
        }
        if (request.method !== "POST")
          throw fail("UNKNOWN_COMMAND", `No route for ${request.method} /hold`);
        if (!this.#hasV3Root())
          throw fail("INPUT_CONFLICT", "A v3 root is required");
        const { action, move } = holdRequestOf(object(await bounded(request)));
        const value = setV3Hold(
          writableStore(this.#storage),
          this.#seal(),
          action === "hold",
          move,
          { device: request.headers.get(HOLD_DEVICE_HEADER) },
        );
        return Response.json({ ok: true, value });
      }
      if (
        route === "export" &&
        request.method === "POST" &&
        this.#selection.selected &&
        this.#hasV3Root()
      ) {
        const projectIdentity = exportIdentityOf(
          await bounded(request, EXPORT_BODY_MAX),
        );
        if (this.#objects === undefined)
          return new Response(
            createExportJsonStream(
              writableStore(this.#storage),
              this.#seal(),
              String(this.#id),
              Project.admitLeaseRequest,
              this.#transcriptPages,
              this.#bucketFillBytes,
              portableContext.getStore(),
              projectIdentity,
            ),
            {
              status: 200,
              headers: { "content-type": EXPORT_JSON_CONTENT_TYPE },
            },
          );
        const exported = exportV3Stream(
          writableStore(this.#storage),
          this.#seal(),
          String(this.#id),
          Project.admitLeaseRequest,
          this.#transcriptPages,
          this.#bucketFillBytes,
          portableContext.getStore(),
          projectIdentity,
        );
        const bytes = encodePortable(
          exported.manifest,
          exported.pages,
          exported.pin,
        );
        const key = objectKeyOf(this.#seal(), exported.manifest.format, bytes);
        let stored = hasStorageRowCipher(this.#storage)
          ? null
          : await this.#objects.get(key);
        if (stored === null) {
          await this.#objects.put(key, bytes);
          stored = await this.#objects.get(key);
        }
        if (stored === null || digestBytes(stored) !== digestBytes(bytes))
          throw portableUnavailable();
        let portable: ReturnType<typeof readPortableObject>;
        try {
          portable = readPortableObject(this.#seal(), key, stored);
        } catch {
          throw portableUnavailable();
        }
        if (
          portable.pin !== exported.pin ||
          portable.manifest.head !== exported.manifest.head ||
          portable.manifest.eventWatermark !==
            exported.manifest.eventWatermark ||
          portable.manifest.recordFloor !== exported.manifest.recordFloor ||
          portable.manifest.publicDigest !== exported.manifest.publicDigest ||
          portable.manifest.members.length !== exported.manifest.pages.length
        )
          throw portableUnavailable();
        const portablePages: Iterable<PortablePage> = {
          *[Symbol.iterator]() {
            for (const { id } of portable.manifest.members) {
              const body =
                portable.streamReader?.read(id) ?? portable.pages.get(id);
              if (body === undefined) throw portableUnavailable();
              yield { id, body };
            }
          },
        };
        return new Response(
          createExportJsonResponseStream(
            exported.manifest,
            exported.pin,
            portablePages,
            key,
          ),
          {
            status: 200,
            headers: { "content-type": EXPORT_JSON_CONTENT_TYPE },
          },
        );
      }
      if (
        subroute === "restore/verify" &&
        request.method === "GET" &&
        this.#selection.selected
      )
        return Response.json({
          ok: true,
          value: verifyRestoreV3(
            writableStore(this.#storage),
            this.#seal(),
            portableContext.getStore(),
          ),
        });
      if (
        route === "provision" &&
        request.method === "POST" &&
        this.#selection.selected
      ) {
        const claimed = provisionIdentityOf(object(await bounded(request)));
        const db = writableStore(this.#storage);
        const seal = this.#seal();
        if (this.#hasV3Root()) {
          const root = readV3Root(db, seal);
          if (root.activationDigest !== undefined)
            throw fail("INPUT_CONFLICT", STOPPED_REFUSAL);
          if (claimed !== undefined)
            bindProjectIdentity(db, seal, seal.scope, claimed);
          return Response.json({
            ok: true,
            value: provisionSummary(root, this.#image(db, seal)),
          });
        }
        if (hasV3Restore(db)) throw fail("INPUT_CONFLICT", RESTORE_REFUSAL);
        if (
          V3_ROOTLESS_TABLES.some(
            (table) => db.get(TABLE_PROBE, [table]) !== undefined,
          )
        )
          throw unavailable();
        if (await this.#v2Data(db))
          throw fail("INPUT_CONFLICT", FRESH_PROJECT_REFUSAL);
        this.#presence.clear();
        const image = provisionV3(
          db,
          seal,
          false,
          ordinaryCheck(db, this.#transcriptPages, this.#bucketFillBytes),
          claimed === undefined
            ? undefined
            : { project: seal.scope, identity: claimed },
        );
        this.#clearSyncHistory();
        this.#v3Image = image;
        this.#v3Root = true;
        this.#probe = undefined;
        await this.#armV3WriteMaintenance();
        return Response.json({
          ok: true,
          value: provisionSummary(image.root, image),
        });
      }
      if (
        route === "restore" &&
        request.method === "POST" &&
        this.#selection.selected &&
        (data.root ||
          data.stage ||
          !(await this.#v2Data(writableStore(this.#storage))))
      ) {
        const seal = this.#seal();
        const db = writableStore(this.#storage);
        if (
          this.#hasV3Root() &&
          readV3Root(db, seal).activationDigest === undefined
        )
          this.#requireV2();
        const body = await bounded(
          request,
          2 * 1024 * 1024,
          "RESTORE_TOO_LARGE",
        );
        const legacy = await this.#v2Data(db);
        this.#v3Root = this.#v3Image = undefined;
        this.#probe = undefined;
        this.#presence.clear();

        let reference:
          { readonly pin: string; readonly r2Key: string } | undefined;
        try {
          const parsed = JSON.parse(body) as unknown;
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            !Array.isArray(parsed) &&
            (parsed as { format?: unknown }).format ===
              "forge-cloud-portable-r2/1"
          ) {
            const input = parsed as { pin?: unknown; r2Key?: unknown };
            if (
              Object.keys(parsed).length !== 3 ||
              typeof input.pin !== "string" ||
              !isDigest(input.pin) ||
              typeof input.r2Key !== "string" ||
              !OBJECT_KEY.test(input.r2Key)
            )
              throw fail(
                "RESTORE_INVALID_ROW",
                "Cloud v3 portable restore could not be verified",
              );
            reference = { pin: input.pin, r2Key: input.r2Key };
          }
        } catch (error) {
          if (error instanceof ForgeFailure) throw error;
        }
        const value =
          reference === undefined
            ? restoreV3Page(
                db,
                seal,
                body,
                request.headers.get("X-Forge-Manifest-Digest"),
                legacy,
                Project.admitLeaseRequest,
                this.#transcriptPages,
                this.#bucketFillBytes,
                seal.scope,
              )
            : await (async () => {
                if (this.#objects === undefined) throw portableUnavailable();
                const bytes = await this.#objects.get(reference.r2Key);
                if (bytes === null) throw portableUnavailable();
                const portable = readPortableObject(
                  seal,
                  reference.r2Key,
                  bytes,
                );
                if (portable.pin !== reference.pin)
                  throw fail(
                    "RESTORE_INVALID_ROW",
                    "Cloud v3 portable restore could not be verified",
                  );
                return restoreV3Object(
                  db,
                  seal,
                  portable,
                  Project.admitLeaseRequest,
                  this.#transcriptPages,
                  this.#bucketFillBytes,
                  seal.scope,
                );
              })();
        if (value.verified) {
          this.#clearSyncHistory();
          this.#closeSockets("restored");
        }
        return Response.json({ ok: true, value });
      }
      if (
        this.#selection.selected &&
        request.method === "GET" &&
        route === "devices" &&
        this.#hasV3Root()
      ) {
        const view = readOnlyStore(
          this.#storage,
          "cloud_v3_tokens",
          TOKEN_INVENTORY_READS,
        );
        const rows =
          view === undefined ? [] : tokenInventoryReadOnly(view, this.#seal());
        return Response.json({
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
        });
      }
      if (
        this.#selection.selected &&
        request.method === "POST" &&
        (route === "devices" || route === "revoke") &&
        this.#hasV3Root()
      ) {
        const seal = this.#seal();
        const input = object(await bounded(request));
        const db = writableStore(this.#storage);
        let opened: V3Image | undefined;
        let openedHead = 0;
        const image = () => {
          const loaded = this.#image(db, seal);
          if (opened === undefined) {
            opened = loaded;
            openedHead = loaded.head;
          }
          return loaded;
        };
        if (route === "revoke") {
          const gone = (device: string, session: string) =>
            this.#presence.drop(device, session);
          const presented = this.#revokeApprover(segments[2]!, input);
          let value:
            | { revoked: string[] }
            | ReturnType<typeof revokeV3Token>
            | undefined;
          try {
            value =
              typeof presented === "string"
                ? {
                    revoked: revokeV3TokensByApprover(
                      db,
                      seal,
                      presented,
                      Date.now(),
                      image,
                      gone,
                    ),
                  }
                : revokeV3Token(
                    db,
                    seal,
                    text(input, "id"),
                    Date.now(),
                    image,
                    gone,
                  );
            await this.#armV3Retention();
            return Response.json({ ok: true, value });
          } finally {
            if (typeof presented === "string") {
              let ids: string[];
              try {
                ids =
                  value !== undefined && "revoked" in value
                    ? value.revoked
                    : tokenInventoryReadOnly(db, seal)
                        .filter(
                          ({ fields }) =>
                            fields.approver === presented &&
                            fields.revokedAt !== null,
                        )
                        .map(({ fields }) => fields.id);
              } catch {
                this.#closeSockets("revoked");
                ids = [];
              }
              for (const id of ids)
                this.#closeSockets("revoked", `token:${id}`);
            } else if (typeof input.id === "string") {
              let close = true;
              if (value === undefined) {
                try {
                  close =
                    authenticV3Token(db, seal, input.id)?.revokedAt !== null;
                } catch {
                  close = true;
                }
              }
              if (close) this.#closeSockets("revoked", `token:${input.id}`);
            }
            if (opened !== undefined)
              await this.#afterCommit(opened, openedHead);
          }
        }
        const fields = deviceFields(input);
        const value = await issueV3Token(
          db,
          seal,
          fields,
          Date.now(),
          fields.approver ?? null,
        );
        await this.#armV3Retention();
        return Response.json({ ok: true, value });
      }
      if (
        request.method === "POST" &&
        (/^\/p\/[^/]+\/promote$/.test(url.pathname) ||
          /^\/p\/[^/]+\/resume$/.test(url.pathname)) &&
        !url.search &&
        this.#selection.selected &&
        this.#hasV3Root()
      )
        return await this.#lifecycle(
          request,
          url.pathname.split("/")[2]!,
          url.pathname.endsWith("promote") ? "promote" : "resume",
        );
      if (
        this.#selection.selected &&
        request.method === "POST" &&
        /^\/p\/[^/]+\/promotion$/.test(url.pathname) &&
        this.#hasV3Root()
      )
        return await this.#requestApproval(
          request,
          url.pathname.split("/")[2]!,
        );
      if (
        this.#selection.selected &&
        (isPromoteRoute(request, url) || isPromoteCallback(request)) &&
        this.#hasV3Root()
      ) {
        const db = writableStore(this.#storage);
        const seal = this.#seal();
        const response = await promoteRoute(
          db,
          seal,
          () => this.#image(db, seal),
          this.#env,
          request,
          url,
          this.#browser,
          () => bounded(request, 2048),
        );
        await this.#armV3Retention();
        return response;
      }
      if (
        route === "upgrade" ||
        route === "devices" ||
        route === "restore" ||
        route === "dump" ||
        route === "revoke"
      )
        this.#requireV2();
      if (isStatePath(request)) return await this.#state(request);
      if (route === "upgrade") {
        await validateUpgrade(request);
        if (!(await this.#isProvisioned()))
          throw fail(
            "INPUT_CONFLICT",
            "Upgrade requires a provisioned project",
          );
        const before = this.#readiness();
        if (request.method === "GET")
          return Response.json({ ok: true, value: before });
        if (!before.ready) this.#openWrite();
        const readiness = this.#readiness();
        return Response.json({
          ok: true,
          value: {
            ...readiness,
            outcome: before.ready ? "already ready" : "upgraded",
          },
        });
      }
      if (
        request.method === "POST" &&
        (route === "portallist" || route === "portalrevoke")
      ) {
        const project = segments[2] ?? "";
        if (!isAdmitted(this.#env, project))
          throw fail(
            "AUTH_FORBIDDEN",
            "Portal is not available for this project",
          );
        const input = object(await bounded(request));
        const approver = input.approver;
        if (typeof approver !== "string" || !/^[0-9a-f]{64}$/.test(approver))
          throw fail(
            "INPUT_INVALID",
            "approver must be 64 lowercase hex characters",
          );
        const id = typeof input.id === "string" ? input.id : "";
        if (route === "portalrevoke" && !/^[0-9a-f]{16}$/.test(id))
          throw fail("INPUT_INVALID", "id must be 16 lowercase hex characters");
        const v3 = this.#selection.selected && this.#hasV3Root();
        if (!v3 && !(await this.#isProvisioned()))
          throw fail(
            "AUTH_FORBIDDEN",
            "Sign-in is not available for this project",
          );
        const db = v3
          ? writableStore(this.#storage)
          : this.#public(LOGIN, LIMITS).db;
        const parts =
          route === "portallist"
            ? ["portal-list", project, approver]
            : ["portal-revoke", project, id, approver];
        if (
          !(await verifyPortalAssertion(
            db,
            this.#env,
            parts,
            request.headers.get(PORTAL_HEADER),
          ))
        )
          throw fail("AUTH_FORBIDDEN", "The portal assertion was refused");
        const local = v3
          ? this.#v3PortalDevices(db, this.#seal())
          : this.#v2PortalDevices(db);
        if (route === "portallist")
          return Response.json({
            ok: true,
            devices: await local.list(approver, Date.now()),
          });
        if (!(await local.owned(id, approver)))
          return Response.json({ ok: true, revoked: false });
        await local.revoke(id);
        return Response.json({ ok: true, revoked: true });
      }
      // Login is public: the capability is the device code, and nothing here approves or mints for a caller.
      if (isLoginRoute(request)) {
        const v3 = this.#selection.selected && this.#hasV3Root();
        if (!v3 && !(await this.#isProvisioned()))
          throw fail(
            "AUTH_FORBIDDEN",
            "Login is not available for this project",
          );
        const input = object(await bounded(request));
        if (
          v3 &&
          route === "loginstart" &&
          input.session === undefined &&
          input.homeStart === undefined
        )
          throw fail("INPUT_INVALID", "session is required");
        const db = v3 ? writableStore(this.#storage) : this.#public(LOGIN).db;
        if (!v3 && !this.#hasTokenApprover())
          throw fail("UNAVAILABLE", "Project maintenance is required");
        const seal = v3 ? this.#seal() : undefined;
        const incarnation = seal ? readV3Root(db, seal).incarnation : undefined;
        return await loginRoute(
          db,
          this.#env,
          route as "loginstart" | "loginpoll" | "loginmint",
          input,
          request.headers.get("CF-Connecting-IP"),
          url.pathname.split("/")[2] ?? "",
          seal ? this.#v3LoginMinter(db, seal) : undefined,
          request.headers.get(MINT_HEADER),
          typeof incarnation === "string" ? incarnation : undefined,
        );
      }
      if (
        !hasUnsupportedCallbackState(url) &&
        (webLogin.isWebLoginRoute(request) ||
          webLogin.isWebLoginCallback(request))
      ) {
        const bootstrapAdmitted = isAdmitted(
          this.#env,
          this.#env.FORGE_CLOUD_PROJECT,
        );
        const recovery =
          !bootstrapAdmitted &&
          this.#isBootstrapProject() &&
          webLogin.isRecoveryRoute(request);
        if (
          !bootstrapAdmitted &&
          webLogin.isRecoveryPath(url.pathname) &&
          (!recovery ||
            !(await webLogin.hasLiveWebSession(
              readOnlyStore(this.#storage, LOGIN, [webLogin.LOGIN_SELECT]),
              request,
            )))
        )
          throw fail(
            "AUTH_FORBIDDEN",
            "Sign-in is not available for this project",
          );
        const v3 = (recovery || this.#selection.selected) && this.#hasV3Root();
        if (!v3 && !(await this.#isProvisioned()))
          throw fail(
            "AUTH_FORBIDDEN",
            "Sign-in is not available for this project",
          );
        const db = v3
          ? writableStore(this.#storage)
          : this.#public(LOGIN, LIMITS).db;
        return await webLogin.webLoginRoute(
          db,
          this.#env,
          request,
          this.#browser,
          request.method === "POST" ? await bounded(request, 2048) : "",
          this.#portalDevices(
            v3
              ? this.#v3PortalDevices(db, this.#seal())
              : this.#v2PortalDevices(db),
          ),
        );
      }
      if (
        !hasUnsupportedCallbackState(url) &&
        (isInviteRoute(request) || isInviteCallback(request))
      ) {
        const v3 = this.#selection.selected && this.#hasV3Root();
        if (!v3 && !(await this.#isProvisioned()))
          throw fail(
            "AUTH_FORBIDDEN",
            "Invites are not available for this project",
          );
        const db = v3
          ? writableStore(this.#storage)
          : this.#public(LOGIN, LIMITS).db;
        return await inviteRoute(
          db,
          this.#env,
          request,
          this.#browser,
          request.method === "POST" ? await bounded(request, 2048) : "",
          (project, approver) => this.#invalidateMember(project, approver),
        );
      }
      // The owner's browser pages: public, and every decision still needs the Clerk proof of the exact owner.
      if (
        !hasUnsupportedCallbackState(url) &&
        (isDeviceRoute(request) || isDeviceCallback(request))
      ) {
        const v3 = this.#selection.selected && this.#hasV3Root();
        if (!v3 && !(await this.#isProvisioned()))
          throw fail(
            "AUTH_FORBIDDEN",
            "Login is not available for this project",
          );
        const db = v3
          ? writableStore(this.#storage)
          : request.method === "GET" && isDeviceRoute(request)
            ? this.#open().db
            : this.#public(LOGIN, LIMITS).db;
        return await deviceRoute(
          db,
          this.#env,
          request,
          deviceProjectOf(url.pathname) ??
            deviceCallbackProject(request) ??
            (this.#ownProjects.length === 1
              ? this.#ownProjects[0]
              : undefined) ??
            (typeof this.#env.FORGE_CLOUD_PROJECT === "string"
              ? this.#env.FORGE_CLOUD_PROJECT
              : undefined) ??
            this.#ownProjects[0] ??
            "",
          this.#browser,
          request.method === "POST" ? await bounded(request, 2048) : "",
          v3 && !(request.method === "GET" && isDeviceRoute(request))
            ? String(readV3Root(db, this.#seal()).incarnation)
            : undefined,
        );
      }
      if (commandProject(request) !== undefined)
        return await this.#command(request);
      if (mcpProject(request) !== undefined)
        return await this.#mcpCommand(request);
      if (
        hosted.submission !== undefined &&
        feedbackBucketProject(request) !== undefined
      )
        return await this.#feedbackBucket(request);
      // The Worker has already checked the admin token before it forwards these two routes.
      if (request.method === "POST" && route === "devices") {
        const input = object(await bounded(request));
        const deviceInput = deviceFields(input);
        if (deviceInput.ttlMs > MAX_TTL_MS)
          throw fail("INPUT_INVALID", "ttlMs is over 90 days");
        // Issuing a token provisions the project, so staged rows are cleared first: they were never checked.
        if ((await this.#storage.get(STAGED)) !== undefined)
          await this.#abandon();
        const db = this.#openWrite().db;
        const epoch = await this.#storage.get(STATE_EPOCH);
        if (typeof epoch !== "string" || epoch.length === 0)
          await this.#storage.put(STATE_EPOCH, crypto.randomUUID());
        await this.#storage.put(PROVISIONED, true);
        this.#provisioned = true;
        const value = await issueToken(db, deviceInput, Date.now());
        return Response.json({ ok: true, value });
      }
      if (request.method === "POST" && route === "revoke") {
        const input = object(await bounded(request));
        if (!(await this.#isProvisioned()))
          throw fail("INPUT_INVALID", "No such device token");
        const presented = this.#revokeApprover(segments[2]!, input);
        const hasId = input.id !== undefined;
        const id = hasId ? text(input, "id") : undefined;
        const { db, owner } = this.#openWrite(),
          now = Date.now();
        const value = db.transaction(() => {
          if (typeof presented === "string") {
            const revoked = revokeTokensByApprover(db, presented, now);
            const released: string[] = [];
            for (const row of db.all(
              "SELECT body FROM state_leases WHERE namespace=? ORDER BY subject",
              [NAMESPACE],
            )) {
              const lease = JSON.parse(String(row.body)) as LeaseRecord;
              const session = lease.holder.session;
              const token = revoked.find(
                (candidate) =>
                  session.device === candidate.device &&
                  (candidate.session === undefined ||
                    session.id === candidate.session),
              );
              if (
                token === undefined ||
                lease.releasedAt !== undefined ||
                Date.parse(lease.expiresAt) <= now
              )
                continue;
              if (
                db.get(
                  `SELECT id FROM ${TOKENS} WHERE device=? AND (session IS NULL OR session=?) AND revoked_at IS NULL AND expires_at>=?`,
                  [
                    String(token.device),
                    session.id,
                    Date.parse(lease.expiresAt),
                  ],
                ) !== undefined
              )
                continue;
              owner.release(NAMESPACE, {
                subject: lease.subject,
                holder: lease.holder,
                generation: lease.generation,
              });
              released.push(lease.subject);
            }
            return { revoked, released };
          }
          return revokeV2Token(db, owner, id!, now);
        });
        return Response.json({ ok: true, value });
      }
      if (subroute === "invites" || subroute === "members") {
        const project = segments[2]!;
        const admin = await this.#memberAdmin(request, project);
        if (request.method === "GET" && subroute === "members")
          return Response.json({
            ok: true,
            value: {
              members: await this.#directory().listMembers(
                project,
                admin.approver,
              ),
            },
          });
        if (request.method === "GET")
          return Response.json({
            ok: true,
            value: {
              invites: await this.#directory().listInvites(
                project,
                admin.approver,
              ),
            },
          });
        if (request.method === "POST" && subroute === "invites") {
          const { role, ttlMs } = admitInviteInput(
            admin.role,
            object(await bounded(request)),
          );
          admin.recheck();
          const minted = await this.#directory().mintInvite(
            project,
            role,
            ttlMs,
            admin.approver,
          );
          return Response.json(
            {
              ok: true,
              value: {
                inviteId: minted.inviteId,
                url: `${url.origin}/invite#${minted.secret}`,
                expiresAt: minted.expiresAt,
              },
            },
            { status: 201, headers: { "Cache-Control": "no-store" } },
          );
        }
      }
      if (request.method === "POST" && subroute === ORG_BIND_ROUTE) {
        if (!this.#hasV3Root() && !(await this.#isProvisioned()))
          throw fail("NOT_FOUND", "No such project on this server");
        const input = object(await bounded(request, ORG_BIND_BODY_BYTES));
        if (Object.keys(input).some((key) => !ORG_BIND_FIELDS.includes(key)))
          throw fail(
            "INPUT_INVALID",
            "Expected createSlug or orgId, and expectedGeneration",
          );
        const value = await this.#directory().assignFirstOrg?.({
          expectedGeneration: input.expectedGeneration,
          createSlug: input.createSlug,
          orgId: input.orgId,
          project: segments[2],
        });
        if (value === undefined) throw unavailable();
        return Response.json({ ok: true, value });
      }
      if (request.method === "POST" && subroute === "invites/revoke") {
        const project = segments[2]!;
        const admin = await this.#memberAdmin(request, project);
        const inviteId = text(object(await bounded(request)), "inviteId");
        admin.recheck();
        return Response.json({
          ok: true,
          value: {
            revoked: await this.#directory().revokeInvite(
              project,
              inviteId,
              admin.approver,
            ),
          },
        });
      }
      if (request.method === "POST" && subroute === "members/revoke") {
        const project = segments[2]!;
        const admin = await this.#memberAdmin(request, project);
        const input = object(await bounded(request));
        const issuer = text(input, "issuer"),
          subject = text(input, "subject");
        if (
          admin.approver !== undefined &&
          (await this.#isConfiguredOwner(await approverOf({ issuer, subject })))
        )
          throw fail("AUTH_FORBIDDEN", "Role cannot revoke this member");
        admin.recheck();
        const member = await this.#directory().revokeMember(
          project,
          issuer,
          subject,
          admin.approver,
        );
        this.#invalidateMember(project, member.approver);
        return Response.json({
          ok: true,
          value: {
            member,
            devices: await this.#revokeDevices(project, member.approver),
          },
        });
      }
      if (request.method === "GET" && route === "dump") {
        const db = (await this.#isProvisioned())
          ? dumpStore(this.#storage)
          : undefined;
        const cursor = url.searchParams.get("cursor");
        return Response.json({
          ok: true,
          value:
            cursor === null
              ? dumpOf(db, this.#limits)
              : dumpPage(db, cursor, this.#limits),
        });
      }
      if (request.method === "POST" && route === "restore") {
        // Compatibility refusal precedes both restore writes and the refusal cleanup.
        if (!(await this.#isProvisioned()))
          assertRestoreCompatible(this.#storage);
        try {
          return await this.#restore(request);
        } catch (error) {
          // Any refusal of a restore into an unprovisioned project, whatever its cause, ends the session:
          // nothing stays staged. A provisioned project is never touched.
          if (
            !(await this.#isProvisioned()) &&
            (await this.#storage.get(STAGED)) !== undefined
          )
            await this.#abandon();
          throw error;
        }
      }
      if (request.method === "GET" && route === "status") {
        const v3 = v3Status(
          writableStore(this.#storage),
          () => this.#seal(),
          () => this.#image(writableStore(this.#storage), this.#seal()),
          this.#selection.selected,
        );
        if (v3 !== undefined)
          return Response.json({
            ok: true,
            value: {
              ...v3,
              selected: this.#selection.selected,
              ...(this.#selection.reason === undefined
                ? {}
                : { selectionReason: this.#selection.reason }),
              organization: await this.#organization(segments[2]!),
            },
          });
        try {
          const initialized = await this.#isProvisioned();
          const db = initialized
            ? readOnlyStore(this.#storage, "state_records", DUMP_USAGE_READS)
            : undefined;
          if (initialized && db === undefined)
            throw new Error("Missing dump tables");
          return Response.json({
            ok: true,
            value: {
              initialized,
              dump: dumpUsage(db, this.#limits, true),
              organization: await this.#organization(segments[2]!),
            },
          });
        } catch (error) {
          const refusal = storageFailure(error);
          if (refusal) throw refusal;
          const missing =
            error instanceof Error &&
            /no such table|^Missing dump tables$/i.test(error.message);
          throw fail(
            "UNAVAILABLE",
            missing
              ? "Dump usage is unavailable; upgrade the project with POST /p/<project>/upgrade"
              : "Dump usage is unavailable",
          );
        }
      }
      const reads = request.method === "GET" && route === "holder";
      const writes =
        request.method === "POST" &&
        (route === "claim" || route === "renew" || route === "release");
      if (!reads && !writes)
        throw fail(
          "UNKNOWN_COMMAND",
          `No route for ${request.method} /${route}`,
        );
      if (this.#selection.selected && this.#hasV3Root()) {
        if (
          request.headers.has("X-Forge-Owner") ||
          request.headers.has("X-Forge-Owner-Expires") ||
          !isAdmitted(this.#env, url.pathname.split("/")[2])
        )
          throw fail(
            "AUTH_FORBIDDEN",
            "Commands are for a device token on the admitted project",
          );
        const presentedV3 = bearer(request);
        if (presentedV3 === undefined)
          throw fail("AUTH_REQUIRED", "A device token is required");
        if (!wellFormed(presentedV3))
          throw fail("AUTH_FORBIDDEN", "Commands need a device token");
        const partsV3 = await tokenParts(presentedV3);
        const sealV3 = this.#seal();
        const dbV3 = writableStore(this.#storage);
        const checkedV3 = authorizeV3Token(dbV3, sealV3, partsV3, Date.now());
        const project = url.pathname.split("/")[2]!;
        const roleV3 = await this.#assertApproverCurrent(
          project,
          checkedV3.approver,
        );
        if (!reads)
          this.#requireRole(roleV3, "write", "Viewer role is read-only");
        if (reads) {
          const nowV3 = Date.now();
          const tokenV3 = authorizeV3Token(dbV3, sealV3, partsV3, nowV3);
          this.#presence.touch(tokenV3.device, tokenV3.session, nowV3);
          const subject = url.searchParams.get("subject");
          if (subject === null || subject === "")
            throw fail("INPUT_INVALID", "subject is required");
          const lease = readV3Value(
            dbV3,
            this.#image(dbV3, sealV3),
            "lease",
            subject,
          );
          return Response.json({ ok: true, value: lease ?? null });
        }
        const bodyV3 = await bounded(request);
        await this.#assertApproverCurrent(project, checkedV3.approver);
        this.#requireCurrentWriter(project, checkedV3.approver);
        const nowV3 = Date.now();
        const tokenV3 = authorizeV3Token(dbV3, sealV3, partsV3, nowV3);
        this.#presence.touch(tokenV3.device, tokenV3.session, nowV3);
        const leaseCommand = Project.admitLeaseRequest(
          route as "claim" | "renew" | "release",
          bodyV3,
          tokenV3.device,
          tokenV3.session,
          ["token", tokenV3.id, tokenV3.device],
          tokenV3.expiresAt,
          nowV3,
        );
        const imageV3 = this.#image(dbV3, sealV3);
        const headV3 = imageV3.head;
        try {
          const valueV3 = leaseV3(
            dbV3,
            sealV3,
            imageV3,
            leaseCommand,
            tokenV3.expiresAt,
            nowV3,
          );
          return Response.json({ ok: true, value: valueV3 });
        } finally {
          await this.#afterCommit(imageV3, headV3);
        }
      }
      // The device is checked before the body is read, and again right before the write: nothing
      // awaits between that second check and the write, so a revoke cannot land between them.
      // The private binding receives this only after the Worker strips outside headers and authorizes.
      const owner = request.headers.get("X-Forge-Owner");
      const presented = bearer(request);
      if (
        owner !== null &&
        (admittedProjects(this.#env).length > 0 ||
          (typeof this.#env.FORGE_V3_PROJECTS === "string" &&
            this.#env.FORGE_V3_PROJECTS !== "")) &&
        !isAdmitted(this.#env, url.pathname.split("/")[2])
      )
        throw fail(
          "AUTH_FORBIDDEN",
          "Commands are for a device token on the admitted project",
        );
      if (owner === null && presented === undefined)
        throw fail("AUTH_REQUIRED", "A device token is required");
      const parts = owner === null ? await tokenParts(presented!) : undefined;
      if (parts !== undefined && !(await this.#isProvisioned()))
        throw fail("AUTH_INVALID", "Token is not valid");
      // Checked through a read-only view of the token table: a refused token must not set up or migrate storage.
      const view =
        parts === undefined
          ? undefined
          : readOnlyStore(this.#storage, TOKENS, [TOKEN_LOOKUP]);
      if (parts !== undefined) {
        if (view === undefined)
          throw fail("AUTH_INVALID", "Token is not valid");
        authorize(view, parts, Date.now(), this.#auditKey());
      }
      const body = writes ? await bounded(request) : "";
      let requireArm = () => {};
      if (writes)
        try {
          await this.#armMaintenance(
            Math.min(
              Date.now() + RETENTION_MS,
              parts === undefined
                ? Number(request.headers.get("X-Forge-Owner-Expires"))
                : authorizeToken(view!, parts, Date.now(), this.#auditKey())
                    .expiresAt,
            ),
          );
        } catch (error) {
          requireArm = () => {
            throw error;
          };
        }
      if (
        owner !== null &&
        writes &&
        (await this.#storage.get(STAGED)) !== undefined
      )
        throw fail("INPUT_CONFLICT", "An admin restore is under way");
      const checked =
        parts === undefined
          ? undefined
          : authorizeToken(view!, parts, Date.now(), this.#auditKey());
      if (checked !== undefined) {
        const roleV2 = await this.#assertApproverCurrent(
          url.pathname.split("/")[2]!,
          checked.approver,
        );
        if (!reads)
          this.#requireRole(roleV2, "write", "Viewer role is read-only");
      }
      const token =
        parts === undefined
          ? undefined
          : authorizeToken(view!, parts, Date.now(), this.#auditKey());
      const device = token?.device ?? owner!;
      if (reads) {
        const subject = url.searchParams.get("subject");
        if (subject === null || subject === "")
          throw fail("INPUT_INVALID", "subject is required");
        return Response.json({
          ok: true,
          value: (await this.#holder(subject)) ?? null,
        });
      }
      // Nothing awaits between the check above and the first writable opening in #write.
      const value = this.#write(
        route as "claim" | "renew" | "release",
        body,
        device,
        token?.session ?? null,
        token === undefined
          ? ["owner", owner!, device]
          : ["token", token.id, device],
        () => {
          if (parts !== undefined)
            authorize(view!, parts, Date.now(), this.#auditKey());
        },
        requireArm,
        token?.expiresAt ??
          Number(request.headers.get("X-Forge-Owner-Expires")),
      );
      return Response.json({ ok: true, value });
    } catch (caught) {
      const reconcile =
        request.method !== "GET" ||
        isDeviceCallback(request) ||
        isPromoteCallback(request) ||
        isInviteCallback(request) ||
        webLogin.isWebLoginCallback(request);
      const error = storageFailure(caught, reconcile) ?? caught;
      await discard(request);
      if (!(error instanceof ForgeFailure)) {
        safeErrorLog("project.internal_error", error);
        return Response.json(
          {
            ok: false,
            error: { code: "INTERNAL", message: "Server error", retry: "safe" },
          },
          { status: 500 },
        );
      }
      const failure = error.error;
      if (failure.code === "UNAVAILABLE" && isLoginRoute(request))
        return Response.json(
          {
            ok: false,
            error: {
              ...failure,
              message:
                "Device login temporarily unavailable. Start a new login.",
              retry: "reconcile_first",
            },
          },
          { status: 503, headers: { "Cache-Control": "no-store" } },
        );
      await this.#armV3Refusal(error);
      return Response.json(
        { ok: false, error: failure },
        { status: STATUS[failure.code] ?? 500 },
      );
    }
  }

  async #state(request: Request): Promise<Response> {
    try {
      const route = stateRoute(request);
      if (route === undefined || request.method !== "POST")
        throw fail("UNKNOWN_COMMAND", "No such state route");
      if (
        !isAdmitted(this.#env, route.project) ||
        request.headers.has("X-Forge-Owner") ||
        request.headers.has("X-Forge-Owner-Expires")
      )
        throw fail(
          "AUTH_FORBIDDEN",
          "State routes need a device token on the admitted project",
        );
      const presented = bearer(request);
      if (presented === undefined)
        throw fail("AUTH_REQUIRED", "A device token is required");
      if (!wellFormed(presented))
        throw fail("AUTH_FORBIDDEN", "State routes need a device token");
      const parts = await tokenParts(presented);
      if (!(await this.#isProvisioned()))
        throw fail("AUTH_INVALID", "Token is not valid");
      const db = readOnlyStore(this.#storage, TOKENS, [TOKEN_LOOKUP]);
      if (db === undefined) throw fail("AUTH_INVALID", "Token is not valid");
      const checked = authorizeToken(db, parts, Date.now(), this.#auditKey());
      const stateRole = await this.#assertApproverCurrent(
        route.project,
        checked.approver,
      );
      if (route.kind === "commit")
        this.#requireRole(stateRole, "write", "Viewer role is read-only");
      const body = await bounded(request, MAX_COMMAND_BODY);
      // Recheck after the stream; no writable owner is opened by admission.
      const token = authorizeToken(db, parts, Date.now(), this.#auditKey());
      const input = parseStateInput(body);
      if (input.kind !== route.kind)
        throw fail("INPUT_INVALID", "State route and kind must agree");
      const admission = admitState(
        input,
        { ...token, project: route.project },
        (this.#env as { FORGE_STATE_NAMESPACES?: unknown })
          .FORGE_STATE_NAMESPACES,
      );
      if (input.kind === "read") {
        const epoch = await this.#storage.get(STATE_EPOCH);
        authorizeToken(db, parts, Date.now(), this.#auditKey());
        return readState(
          this.#storage,
          input,
          route.project,
          admission.policyRevision,
          epoch,
        );
      }
      const epoch = await this.#storage.get(STATE_EPOCH);
      await this.#assertApproverCurrent(route.project, checked.approver);
      return commitState(input, {
        ...token,
        project: route.project,
        principal: ["token", token.id, token.device],
        epoch,
        config: () =>
          (this.#env as { FORGE_STATE_NAMESPACES?: unknown })
            .FORGE_STATE_NAMESPACES,
        recheck: () => {
          this.#requireCurrentWriter(route.project, checked.approver);
          authorizeToken(db, parts, Date.now(), this.#auditKey());
        },
        open: () => this.#openWrite(),
      });
    } catch (caught) {
      const error = storageFailure(caught) ?? caught;
      if (!(error instanceof ForgeFailure)) throw error;
      await discard(request);
      return Response.json(failed(error.error), {
        status: STATUS[error.error.code] ?? 500,
      });
    }
  }

  async #requestApproval(request: Request, project: string): Promise<Response> {
    if (
      !isAdmitted(this.#env, project) ||
      request.headers.has("X-Forge-Owner") ||
      request.headers.has("X-Forge-Owner-Expires")
    )
      throw fail(
        "AUTH_FORBIDDEN",
        "Approval requests are for the admitted project and a device token",
      );
    const presented = bearer(request);
    if (presented === undefined)
      throw fail("AUTH_REQUIRED", "A device token is required");
    if (!wellFormed(presented))
      throw fail("AUTH_FORBIDDEN", "Approval requests need a device token");
    const parts = await tokenParts(presented);
    const seal = this.#seal();
    const db = writableStore(this.#storage);
    const checked = authorizeV3Token(db, seal, parts, Date.now());
    this.#requireRole(
      await this.#assertApproverCurrent(project, checked.approver),
      "owner_admin",
      "Owner role is required",
    );
    const body = await bounded(request);
    const now = Date.now();
    const token = authorizeV3Token(db, seal, parts, now);
    this.#presence.touch(token.device, token.session, now);
    if (Object.keys(object(body)).length)
      throw fail("INPUT_INVALID", "Expected an empty approval request body");
    const policyIdentity = this.#ownerPolicyIdentity();
    const value = requestV3Approval(
      db,
      seal,
      project,
      token,
      policyIdentity,
      now,
      () => this.#image(db, seal),
    );
    await this.#armV3Retention();
    return Response.json({ ok: true, value });
  }

  #ownerPolicyIdentity(): string {
    return digestValue([
      this.#env.CLERK_ISSUER,
      this.#env.FORGE_OWNER_SUBJECT,
      this.#env.CLERK_CLIENT_ID,
    ]);
  }

  async #lifecycle(
    request: Request,
    project: string,
    route: "promote" | "resume",
  ): Promise<Response> {
    if (
      !isAdmitted(this.#env, project) ||
      request.headers.has("X-Forge-Owner") ||
      request.headers.has("X-Forge-Owner-Expires")
    )
      throw fail(
        "AUTH_FORBIDDEN",
        "Promotion is for the admitted project and a device token",
      );
    const presented = bearer(request);
    if (presented === undefined)
      throw fail("AUTH_REQUIRED", "A device token is required");
    if (!wellFormed(presented))
      throw fail("AUTH_FORBIDDEN", "Promotion needs a device token");
    const parts = await tokenParts(presented);
    const seal = this.#seal();
    const db = writableStore(this.#storage);
    const checked = authorizeV3Token(db, seal, parts, Date.now());
    this.#requireRole(
      await this.#assertApproverCurrent(project, checked.approver),
      "owner_admin",
      "Owner role is required",
    );
    const input = object(await bounded(request, 2048));
    if (
      Object.keys(input).length !== 1 ||
      typeof input.approval !== "string" ||
      !approvalIdPattern.test(input.approval)
    )
      throw fail("INPUT_INVALID", "Expected { approval: <approval id> }");
    const now = Date.now();
    const token = authorizeV3Token(db, seal, parts, now);
    this.#presence.touch(token.device, token.session, now);
    const lifecycleImage = this.#image(db, seal);
    const lifecycleHead = lifecycleImage.head;
    const value =
      route === "promote"
        ? promoteV3({
            db,
            seal,
            image: lifecycleImage,
            project,
            token,
            policyIdentity: this.#ownerPolicyIdentity(),
            approval: input.approval,
            admit: Project.admitLeaseRequest,
            now,
            backing: portableContext.getStore(),
          })
        : resumeV3({
            db,
            seal,
            image: lifecycleImage,
            project,
            token,
            policyIdentity: this.#ownerPolicyIdentity(),
            approval: input.approval,
            admit: Project.admitLeaseRequest,
            now,
            backing: portableContext.getStore(),
          });
    await this.#afterCommit(this.#image(db, seal), lifecycleHead);
    await this.#armV3Retention();
    return Response.json({ ok: true, value });
  }

  async #feedbackBucket(request: Request): Promise<Response> {
    try {
      const project = feedbackBucketProject(request)!;
      const owner = request.headers.get("X-Forge-Owner");
      const expiresAt = Number(request.headers.get("X-Forge-Owner-Expires"));
      if (
        request.method !== "POST" ||
        owner === null ||
        request.headers.has("authorization") ||
        !isAdmitted(this.#env, project)
      )
        throw fail("AUTH_FORBIDDEN", "Not available on this route");
      tokenLive(expiresAt);
      const input = object(await bounded(request, 2048));
      const subject = input.subject;
      if (typeof subject !== "string" || subject === "" || subject.length > 256)
        throw fail("INPUT_INVALID", "subject must be a bounded string");
      const approver = owner.startsWith("oauth-owner:")
        ? owner.slice("oauth-owner:".length)
        : owner;
      await this.#assertApproverCurrent(project, approver);
      this.#requireCurrentWriter(project, approver);
      const now = this.#clock();
      tokenLive(expiresAt, now);
      const rate = this.#commandRateLimit.take(
        mcpRateLimitKey(approver),
        now,
        true,
      );
      if (!rate.allowed) return commandRateLimitResponse(rate.retryAfter);
      const allowed = feedbackBucketTake(
        writableStore(this.#storage),
        subject,
        now,
      );
      return Response.json({ ok: true, value: { allowed } });
    } catch (caught) {
      const error = storageFailure(caught) ?? caught;
      if (!(error instanceof ForgeFailure)) throw error;
      await discard(request);
      return Response.json(failed(error.error, error.reasonId), {
        status: STATUS[error.error.code] ?? 500,
      });
    }
  }

  async #mcpCommand(request: Request): Promise<Response> {
    try {
      const project = mcpProject(request)!;
      const owner = request.headers.get("X-Forge-Owner");
      const expiresAt = Number(request.headers.get("X-Forge-Owner-Expires"));
      if (
        request.method !== "POST" ||
        owner === null ||
        request.headers.has("authorization") ||
        !isAdmitted(this.#env, project)
      )
        throw fail("AUTH_FORBIDDEN", "Not available on this route");
      if (!this.#selection.selected)
        throw fail(
          "INPUT_CONFLICT",
          "MCP commands require a selected v3 project",
        );
      if (!this.#hasV3Root())
        throw fail(
          "INPUT_CONFLICT",
          "MCP commands require a provisioned v3 project",
        );
      tokenLive(expiresAt);
      const approver = owner.startsWith("oauth-owner:")
        ? owner.slice("oauth-owner:".length)
        : owner;
      await this.#assertApproverCurrent(project, approver);
      const body = await bounded(request, MAX_COMMAND_BODY);
      await this.#assertApproverCurrent(project, approver);
      const mcpReadOnly = this.#currentReadOnly(project, approver);
      let op: unknown;
      try {
        op = (JSON.parse(body) as { op?: unknown }).op;
      } catch {
        throw fail("INPUT_INVALID", "body must be JSON");
      }
      if (!isMcpOp(op)) {
        if (op === "issue.link" || op === "issue.renew")
          checkLocalSourceWrite();
        throw fail("UNKNOWN_COMMAND", "No such MCP command");
      }
      const now = this.#clock();
      tokenLive(expiresAt, now);
      const rate = this.#commandRateLimit.take(
        mcpRateLimitKey(approver),
        now,
        commandKind(body) !== "read",
      );
      if (!rate.allowed) return commandRateLimitResponse(rate.retryAfter);
      const seal = this.#seal();
      const db = writableStore(this.#storage);
      const host = {
        project,
        device: owner,
        principal: ["owner", owner, owner],
        prefix: (this.#env as { FORGE_CLOUD_ID_PREFIX?: string })
          .FORGE_CLOUD_ID_PREFIX!,
        expiresAt: now + MAX_LEASE_MS,
        now,
        approvalConfig: this.#env,
        fillHeldLease: true,
        mcp: true,
        readOnly: mcpReadOnly,
      } as const;
      if (op === "issue.orient")
        return orientSnapshot(
          db,
          seal,
          () => this.#image(db, seal),
          body,
          host,
        );
      const image = this.#image(db, seal);
      const head = image.head;
      try {
        return await mcpCommandV3(db, seal, image, body, host);
      } finally {
        if (image.head !== head) await this.#afterCommit(image, head);
      }
    } catch (caught) {
      const error = storageFailure(caught) ?? caught;
      if (!(error instanceof ForgeFailure)) throw error;
      await discard(request);
      await this.#armV3Refusal(error);
      return Response.json(failed(error.error, error.reasonId), {
        status: STATUS[error.error.code] ?? 500,
      });
    }
  }

  // A typed command, for a device token only: never the owner-forward path, never an admin token.
  // Every refusal is a FAIL envelope. The token is checked before the body is read and again, with
  // no await before the command would run, so a revoke or expiry during the read ends it.
  async #command(request: Request): Promise<Response> {
    try {
      if (request.method !== "POST")
        throw fail(
          "UNKNOWN_COMMAND",
          `No route for ${request.method} /command`,
        );
      if (
        request.headers.has("X-Forge-Owner") ||
        request.headers.has("X-Forge-Owner-Expires") ||
        !isAdmitted(this.#env, new URL(request.url).pathname.split("/")[2])
      )
        throw fail(
          "AUTH_FORBIDDEN",
          "Commands are for a device token on the admitted project",
        );
      const presented = bearer(request);
      if (presented === undefined)
        throw fail("AUTH_REQUIRED", "A device token is required");
      if (!wellFormed(presented))
        throw fail("AUTH_FORBIDDEN", "Commands need a device token");
      const parts = await tokenParts(presented);
      if (this.#selection.selected && this.#hasV3Root()) {
        const seal = this.#seal();
        const db = writableStore(this.#storage);
        const checked = authorizeV3Token(db, seal, parts, Date.now());
        const project = commandProject(request)!;
        await this.#assertApproverCurrent(project, checked.approver);
        const body = await bounded(request, MAX_COMMAND_BODY);
        await this.#assertApproverCurrent(project, checked.approver);
        const readOnly = this.#currentReadOnly(project, checked.approver);
        const now = this.#clock();
        const token = authorizeV3Token(db, seal, parts, now);
        const kind = commandKind(body);
        const rate = this.#commandRateLimit.take(
          token.id,
          now,
          kind !== "read",
          kind === "stop",
        );
        if (!rate.allowed) return commandRateLimitResponse(rate.retryAfter);
        this.#presence.touch(token.device, token.session, now);
        let image = this.#image(db, seal);
        let head = image.head;
        try {
          const host = {
            project: commandProject(request)!,
            device: token.device,
            session: token.session,
            principal: ["token", token.id, token.device] as ReceiptPrincipal,
            prefix: (this.#env as { FORGE_CLOUD_ID_PREFIX?: string })
              .FORGE_CLOUD_ID_PREFIX!,
            expiresAt: token.expiresAt,
            now,
            approvalConfig: this.#env,
            readOnly,
            evidence: {
              ...composeGithub(this.#env, undefined, commandProject(request)),
              signal: request.signal,
              verifierVersion: "1",
            },
          };
          const closeProof = readOnly
            ? undefined
            : await prepareCloseProof(db, image, body, host);
          let fresh: { now: number; expiresAt: number } | undefined;
          const refreshed =
            this.#cachedReadOnly(project, checked.approver) === undefined;
          if (refreshed)
            await this.#assertApproverCurrent(project, checked.approver);
          const currentReadOnly = this.#currentReadOnly(
            project,
            checked.approver,
          );
          if (refreshed || closeProof !== undefined) {
            const after = Date.now();
            const token = authorizeV3Token(db, seal, parts, after);
            fresh = { now: after, expiresAt: token.expiresAt };
            image = this.#image(db, seal);
            head = image.head;
          }
          return commandV3(db, seal, image, body, {
            labelOrderHeader:
              request.headers.get("x-forge-label-order") ?? undefined,
            ...host,
            readOnly: currentReadOnly,
            ...(fresh === undefined ? {} : fresh),
            ...(closeProof === undefined ? {} : { closeProof }),
          });
        } finally {
          if (image.head !== head) await this.#afterCommit(image, head);
        }
      }
      if (!(await this.#isProvisioned()))
        throw fail("AUTH_INVALID", "Token is not valid");
      // Checked through a read-only view: a refusal must not create a table or run a migration.
      // The view runs only the token lookup; nothing from the request names a statement.
      const db = readOnlyStore(this.#storage, TOKENS, [TOKEN_LOOKUP]);
      if (db === undefined) throw fail("AUTH_INVALID", "Token is not valid");
      const checked = authorizeToken(db, parts, Date.now(), this.#auditKey());
      const project = commandProject(request)!;
      await this.#assertApproverCurrent(project, checked.approver);
      const body = await bounded(request, MAX_COMMAND_BODY);
      await this.#assertApproverCurrent(project, checked.approver);
      const v2ReadOnly = this.#currentReadOnly(project, checked.approver);
      // Synchronous commands stay current; PR verification rechecks inside its commit transaction.
      const now = this.#clock();
      const token = authorizeToken(db, parts, now, this.#auditKey());
      const kind = commandKind(body);
      const rate = this.#commandRateLimit.take(
        token.id,
        now,
        kind !== "read",
        kind === "stop",
      );
      if (!rate.allowed) return commandRateLimitResponse(rate.retryAfter);
      let writable = false;
      try {
        return await runCommand(body, {
          ...token,
          approvalConfig: this.#env,
          principal: ["token", token.id, token.device],
          project: commandProject(request)!,
          storage: this.#storage,
          idPrefix: (this.#env as { FORGE_CLOUD_ID_PREFIX?: unknown })
            .FORGE_CLOUD_ID_PREFIX,
          now,
          recheck: () => {
            authorize(db, parts, Date.now(), this.#auditKey());
            const readOnly = this.#currentReadOnly(project, checked.approver);
            if (kind !== "read" && readOnly)
              throw fail(
                "AUTH_FORBIDDEN",
                "Write permission is no longer current",
              );
          },
          open: () => {
            if (v2ReadOnly)
              throw fail("AUTH_FORBIDDEN", "Viewer role is read-only");
            writable = true;
            return this.#openWrite();
          },
        });
      } finally {
        if (writable)
          try {
            await this.#armMaintenance(
              Math.min(Date.now() + RETENTION_MS, token.expiresAt),
            );
          } catch (error) {
            safeErrorLog("project.maintenance_alarm_failed", error);
          }
      }
    } catch (caught) {
      const error = storageFailure(caught) ?? caught;
      if (!(error instanceof ForgeFailure)) throw error;
      await discard(request);
      await this.#armV3Refusal(error);
      return Response.json(failed(error.error, error.reasonId), {
        status: STATUS[error.error.code] ?? 500,
      });
    }
  }

  #restoreStop(db: SqlDatabase, owner: StateOwner, project: string): void {
    const at = new Date(Date.now()).toISOString();
    owner = new StateOwner(db, { now: () => Date.parse(at) });
    const control = new LaneControlStore(owner, project),
      label = "cloud-restore";
    const reply = control.stop({ all: true }, label, label, at);
    if (!reply.ok) throw new ForgeFailure(reply.error);
    if (reply.result.stopped !== true || reply.result.scope !== "all")
      throw fail("UNAVAILABLE", "Restore did not establish the global stop");
    db.run(`DELETE FROM ${LANE_APPROVALS}`);
    db.run(`DELETE FROM ${LANE_BROWSER}`);
  }
  // One restore request: a whole dump, or one page of a paged restore.
  async #restore(request: Request): Promise<Response> {
    const began = Date.now();
    const project = new URL(request.url).pathname.split("/")[2]!;
    const dump = parseDump(
      await bounded(request, MAX_RESTORE_BODY, "RESTORE_TOO_LARGE"),
    );
    if (await this.#isProvisioned())
      throw new ForgeFailure({
        code: "RESTORE_TARGET_NOT_EMPTY",
        message: "A dump restores only into an empty project",
        retry: "never",
      });
    const staged = (await this.#storage.get(STAGED)) as
      { next: number; format: string } | undefined;
    let value: Record<string, unknown>;
    if (dump.format === DUMP_FORMAT) {
      if (staged !== undefined) await this.#abandon();
      const { db, owner } = this.#openWrite();
      const finish = () => this.#restoreStop(db, owner, project);
      value = { restored: restoreDump(db, owner, dump, this.#limits, finish) };
    } else {
      const page = dump as Page;
      // Page 0 starts again; any other page must be the one the last accepted page named.
      if (
        page.page !== 0 &&
        (page.page !== staged?.next || page.format !== staged?.format)
      )
        throw fail(
          "INPUT_INVALID",
          staged === undefined
            ? "No restore is under way: send page 0 first"
            : page.format !== staged.format
              ? "Restore page version changed; send page 0 to start again"
              : `Expected page ${staged.next}, or page 0 to start again`,
        );
      const { db, owner } = this.#openWrite(staged !== undefined);
      const finish = () => this.#restoreStop(db, owner, project);
      value = {
        restored: restorePage(db, owner, page, this.#limits, finish),
        page: page.page,
        done: page.last,
      };
      if (!page.last) {
        await this.#storage.put(STAGED, {
          next: page.page + 1,
          format: page.format,
        });
        return Response.json({ ok: true, value });
      }
      await this.#storage.delete(STAGED);
    }
    await this.#storage.put(STATE_EPOCH, crypto.randomUUID());
    await this.#storage.put(PROVISIONED, true);
    this.#provisioned = true;
    value.stopWindow = [began, Date.now()];
    return Response.json({ ok: true, value });
  }

  #write(
    route: "claim" | "renew" | "release",
    body: string,
    device: string,
    tokenSession: string | null,
    principal: ReceiptPrincipal,
    recheck: () => void,
    requireArm: () => void,
    expiresAt?: number,
  ): LeaseRecord {
    const checkExpiry = () => {
      recheck();
      tokenLive(expiresAt);
    };
    recheck();
    return this.#lease(
      Project.admitLeaseRequest(
        route,
        body,
        device,
        tokenSession,
        principal,
        expiresAt,
      ),
      checkExpiry,
      principal[0] === "owner" && !this.#provisioned,
      requireArm,
      expiresAt,
    );
  }

  static admitLeaseRequest(
    this: void,
    route: "claim" | "renew" | "release",
    body: string,
    device: unknown,
    tokenSession: string | null,
    principal: ReceiptPrincipal | undefined,
    expiresAt?: number,
    now?: number,
  ): LeaseCommand {
    tokenLive(expiresAt, now);
    const bytes =
      Buffer.byteLength(body) - 2 * (body.match(/\ufffd/g)?.length ?? 0);
    if (bytes > MAX_BODY)
      throw fail("INPUT_INVALID", `body is over ${MAX_BODY} bytes`);
    const input = object(body);
    const subject = text(input, "subject");
    const rawId = text(input, "requestId");
    if (!REQUEST_ID.test(rawId))
      throw fail("INPUT_INVALID", "requestId has an invalid shape");
    const checked = validateLeaseHolder(input.holder);
    if (!checked.ok)
      throw fail(
        "INPUT_INVALID",
        "holder must be { actor: { kind, id }, session: { id, device?, agent?, harness? } }",
      );
    // A device token acts only as its own device: the server sets the holder's device from the token.
    const named = checked.value.session.device;
    if (typeof device !== "string")
      throw fail("INPUT_INVALID", "Lease holder has an invalid device");
    if (named !== undefined && named !== device)
      throw fail(
        "AUTH_DEVICE_MISMATCH",
        `Token is for device ${device} but the request names device ${named}`,
      );
    // A token bound to a session acts only as it: refused before any receipt lookup, lease read or write.
    requireTokenSession(tokenSession, checked.value.session.id);
    const holder: LeaseHolder = {
      ...checked.value,
      session: { ...checked.value.session, device },
    };
    const ttlMs =
      route === "release" ? null : ((input.ttlMs ?? null) as number);
    const generation = route === "claim" ? null : integer(input, "generation");

    if (principal === undefined && !validateLeaseHolder(holder).ok)
      throw fail("INPUT_INVALID", "Lease holder has an invalid device");
    const identity = principal ?? ["owner", device, device];
    const requestId = scopeRequestId("lease", identity, rawId);
    const command = {
      route,
      subject,
      holder,
      ttlMs,
      generation,
      rawId,
      requestId,
      scope: receiptScope(identity),
    };
    if (principal === undefined && !withinDepth(command))
      throw fail("INPUT_INVALID", "Lease input is nested too deeply");
    return command;
  }

  #lease(
    command: LeaseCommand,
    checkExpiry: () => void,
    provision: boolean,
    requireArm: () => void,
    expiresAt?: number,
  ): LeaseRecord {
    const { route, subject, holder, ttlMs, generation } = command;
    const { rawId, requestId } = command;
    this.#openWrite();
    guardLegacy(this.#open().db, rawId, requestId);
    const fingerprint = leaseFingerprint(command);
    const prior = this.#open().db.get(
      `SELECT json_remove(fingerprint,'$.retryUntil') AS fingerprint, outcome, result, created_at FROM ${REQUESTS} WHERE request_id=? AND COALESCE(json_extract(fingerprint,'$.retryUntil'),9007199254740991)>?`,
      [requestId, Date.now()],
    );
    if (prior !== undefined) {
      checkExpiry();
      if (Date.now() >= Number(prior.created_at) + RETENTION_MS)
        expiredReplay(prior.outcome !== "ok");
      if (prior.fingerprint !== fingerprint) throw requestConflict();
      if (provision) {
        this.#storage.kv.put(PROVISIONED, true);
        this.#provisioned = true;
      }
      return replayLease(
        command,
        prior.outcome,
        JSON.parse(String(prior.result)),
        () => this.#open().owner.lease(NAMESPACE, subject),
        Date.now(),
        expiresAt,
      );
    }
    requireArm();
    const commit = <T>(work: () => T) => {
      const result = withDenialCapacity(
        this.#open().db,
        expiresAt,
        checkExpiry,
        () => {
          const value = work();
          if (provision) this.#storage.kv.put(PROVISIONED, true);
          return value;
        },
      );
      if (provision) this.#provisioned = true;
      return result;
    };
    try {
      // The change and its receipt commit together: if the receipt insert fails, the change rolls
      // back, so a retry after the 500 starts from the state the caller last saw.
      return commit(() => {
        if (route !== "release") {
          checkTtl(ttlMs, expiresAt);
        }
        const fence = { subject, holder, generation: generation ?? 0 };
        const lease =
          route === "claim"
            ? this.#open().owner.acquire(
                NAMESPACE,
                subject,
                holder,
                ttlMs!,
                requestId,
              )
            : route === "renew"
              ? this.#open().owner.renew(NAMESPACE, fence, ttlMs!)
              : this.#open().owner.release(NAMESPACE, fence);
        this.#record(requestId, fingerprint, "ok", lease, expiresAt);
        return route === "release" ? lease : settled(lease);
      });
    } catch (error) {
      // A refusal changed no lease state (its transaction rolled back), so its receipt is one insert.
      if (recordable(error))
        commit(() => {
          this.#record(
            requestId,
            fingerprint,
            error.error.code,
            error.error,
            expiresAt,
          );
        });
      throw error;
    }
  }

  #record(
    requestId: string,
    fingerprint: string,
    outcome: string,
    result: LeaseRecord | ForgeError,
    expiresAt: number | undefined,
  ): void {
    if (
      typeof expiresAt !== "number" ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now()
    )
      throw fail(
        "AUTH_EXPIRED",
        "Token expired before recording the lease request",
      );
    this.#open().db.run(
      `DELETE FROM ${REQUESTS} WHERE request_id IN (SELECT request_id FROM ${REQUESTS} WHERE json_extract(fingerprint,'$.retryUntil')<=? ORDER BY json_extract(fingerprint,'$.retryUntil'),request_id LIMIT ?)`,
      [Date.now(), PRUNE_RECEIPTS],
    );
    const stored = this.#open().db.run(
      `INSERT INTO ${REQUESTS} (request_id, fingerprint, outcome, result, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(request_id) DO UPDATE SET fingerprint=excluded.fingerprint,outcome=excluded.outcome,result=excluded.result,created_at=excluded.created_at WHERE json_extract(fingerprint,'$.retryUntil')<=excluded.created_at`,
      [
        requestId,
        canonicalJson({
          ...(JSON.parse(fingerprint) as Record<string, unknown>),
          retryUntil: expiresAt,
        }),
        outcome,
        JSON.stringify(result),
        Date.now(),
      ],
    );
    if (stored.changes !== 1)
      throw fail("INTERNAL", "Lease request witness was not recorded");
  }
}
