import { digestValue } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { storageFailure } from "./storage-failure.ts";
import { TABLE_PROBE } from "./store.ts";
import { same } from "./tokens.ts";
import {
  isDigest,
  PROMOTE_OPERATION,
  RESUME_OPERATION,
} from "./v3-authority.ts";
import { authenticV3Token } from "./v3-tokens.ts";
import {
  type ApprovalFields,
  approvalHashPattern,
  approvalPayloadDigest,
  type BrowserFields,
  browserTokenPattern,
  type Seal,
  signApproval,
  signBrowserRow,
  type TokenFields,
  verifyApproval,
  verifyBrowserRow,
} from "./v3-seal.ts";
import {
  fail,
  readV3GlobalControl,
  readV3Root,
  V3_APPROVALS,
  V3_APPROVAL_BROWSER,
  type V3Image,
} from "./v3-store.ts";

const LIFETIME = 600_000;
const MAX_APPROVALS = 8;
const LAST_TIME = 8_640_000_000_000_000;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPERATIONS = [PROMOTE_OPERATION, RESUME_OPERATION] as const;
const CREATE = `CREATE TABLE IF NOT EXISTS ${V3_APPROVALS} (id TEXT PRIMARY KEY, project TEXT NOT NULL, incarnation TEXT NOT NULL, restore_epoch TEXT NOT NULL, activation_digest TEXT NOT NULL, operation TEXT NOT NULL, operation_digest TEXT NOT NULL, token_id TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL, control_epoch INTEGER NOT NULL, policy_identity TEXT NOT NULL, status TEXT NOT NULL, requested_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decider_issuer TEXT, decider_subject TEXT, spent_at INTEGER, mac TEXT NOT NULL) WITHOUT ROWID`;

const approvalText = (name: string, min = 1, max = 8192, optional = false) =>
  [
    name,
    `(${optional ? `${name} IS NULL OR ` : ""}(typeof(${name})='text' AND length(CAST(${name} AS BLOB)) BETWEEN ${min} AND ${max}))`,
  ] as const;
const approvalTime = (name: string, optional = false) =>
  [
    name,
    `(${optional ? `${name} IS NULL OR ` : ""}(typeof(${name})='integer' AND ${name} BETWEEN 0 AND ${LAST_TIME}))`,
  ] as const;

export type StoredApproval = ApprovalFields & { mac: string };
const SHAPES = {
  id: approvalText("id", 36, 36),
  project: approvalText("project"),
  incarnation: approvalText("incarnation"),
  restoreEpoch: approvalText("restore_epoch"),
  activationDigest: approvalText("activation_digest", 71, 71),
  operation: approvalText("operation"),
  operationDigest: approvalText("operation_digest", 71, 71),
  tokenId: approvalText("token_id", 16, 16),
  device: approvalText("device"),
  session: approvalText("session"),
  controlEpoch: approvalTime("control_epoch"),
  policyIdentity: approvalText("policy_identity", 71, 71),
  status: approvalText("status"),
  requestedAt: approvalTime("requested_at"),
  expiresAt: approvalTime("expires_at"),
  decidedAt: approvalTime("decided_at", true),
  deciderIssuer: approvalText("decider_issuer", 1, 8192, true),
  deciderSubject: approvalText("decider_subject", 1, 8192, true),
  spentAt: approvalTime("spent_at", true),
  mac: approvalText("mac", 81, 81),
} satisfies Record<keyof StoredApproval, readonly [string, string]>;
const COLUMNS = Object.entries(SHAPES) as [
  keyof StoredApproval,
  readonly [string, string],
][];
const IDS = `SELECT CASE WHEN ${SHAPES.id[1]} THEN id END AS id FROM ${V3_APPROVALS} ORDER BY ${V3_APPROVALS}.id LIMIT ${MAX_APPROVALS + 1}`;
const READ = `SELECT (${COLUMNS.map(([, [, guard]]) => guard).join(" AND ")}) AS shape_ok, ${COLUMNS.map(([field, [column, guard]]) => `CASE WHEN ${guard} THEN ${column} END AS ${field}`).join(", ")} FROM ${V3_APPROVALS} WHERE id=?`;
const INSERT = `INSERT INTO ${V3_APPROVALS} (${COLUMNS.map(([, [column]]) => column).join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`;
const approvalUnavailable = () =>
  fail("UNAVAILABLE", "Cloud v3 approval storage is unavailable");

function coherentApproval(row: ApprovalFields): boolean {
  const {
    status,
    requestedAt,
    expiresAt,
    decidedAt,
    deciderIssuer,
    deciderSubject,
    spentAt,
  } = row;
  if (expiresAt !== requestedAt + LIFETIME) return false;
  if (status === "pending")
    return (
      decidedAt === null &&
      deciderIssuer === null &&
      deciderSubject === null &&
      spentAt === null
    );
  if (
    decidedAt === null ||
    decidedAt < requestedAt ||
    deciderIssuer === null ||
    deciderSubject === null
  )
    return false;
  if (status === "spent")
    return spentAt !== null && decidedAt <= spentAt && spentAt < expiresAt;
  return (
    (status === "approved" || status === "denied") &&
    decidedAt < expiresAt &&
    spentAt === null
  );
}

function readApproval(db: SqlDatabase, seal: Seal, id: string): StoredApproval {
  const row = db.get(READ, [id]);
  if (row?.shape_ok !== 1 || row.id !== id || !UUID.test(id))
    throw approvalUnavailable();
  const approval = row as unknown as StoredApproval;
  const resume = approval.operation === RESUME_OPERATION;
  if (
    !OPERATIONS.includes(approval.operation) ||
    !isDigest(approval.activationDigest) ||
    !isDigest(approval.policyIdentity) ||
    !/^[0-9a-f]{16}$/.test(approval.tokenId) ||
    (resume ? approval.controlEpoch < 1 : approval.controlEpoch !== 1) ||
    approval.operationDigest !==
      digestValue([approval.operation, approval.activationDigest]) ||
    !coherentApproval(approval) ||
    !verifyApproval(seal, approval, approval.mac)
  )
    throw approvalUnavailable();
  return approval;
}

function approvalInventory(db: SqlDatabase, seal: Seal): StoredApproval[] {
  try {
    if (!db.get(TABLE_PROBE, [V3_APPROVALS])) return [];
    const ids = db.all(IDS).map(({ id }) => id);
    if (ids.length > MAX_APPROVALS || new Set(ids).size !== ids.length)
      throw approvalUnavailable();
    return ids.map((id) => {
      if (typeof id !== "string") throw approvalUnavailable();
      return readApproval(db, seal, id);
    });
  } catch (error) {
    throw storageFailure(error, true) ?? approvalUnavailable();
  }
}

const retentionPlan = <Row extends { readonly expiresAt: number }>(
  rows: Row[],
  now: number,
): { live: Row[]; due: Row[]; next: number | null } => {
  const due = rows.filter(({ expiresAt }) => expiresAt <= now);
  const live = rows.filter(({ expiresAt }) => expiresAt > now);
  const next = live.reduce<number | null>(
    (earliest, { expiresAt }) =>
      earliest === null || expiresAt < earliest ? expiresAt : earliest,
    null,
  );
  return { live, due, next };
};

export function approvalRetentionPlan(
  db: SqlDatabase,
  seal: Seal,
  now: number,
) {
  if (!db.get(TABLE_PROBE, [V3_APPROVALS]))
    return retentionPlan<StoredApproval>([], now);
  return retentionPlan(approvalInventory(db, seal), now);
}

export function purgeExpiredApprovals(
  db: SqlDatabase,
  seal: Seal,
  now: number,
): { purged: number; kept: number; next: number | null } {
  return db.transaction(() => {
    readV3Root(db, seal);
    const { live, due, next } = approvalRetentionPlan(db, seal, now);
    for (const { id, mac } of due)
      if (
        db.run(`DELETE FROM ${V3_APPROVALS} WHERE id=? AND mac=?`, [id, mac])
          .changes !== 1
      )
        throw approvalUnavailable();
    return { purged: due.length, kept: live.length, next };
  });
}

export function requestV3Approval(
  db: SqlDatabase,
  seal: Seal,
  project: string,
  token: Pick<TokenFields, "id" | "device" | "session">,
  policyIdentity: string,
  now: number,
  image: () => V3Image,
) {
  return db.transaction(() => {
    const root = readV3Root(db, seal);
    const control = readV3GlobalControl(db, image());
    const resume = root.activationDigest === undefined;
    if (resume && (root.generation < 2 || control.stopAll === null))
      throw fail(
        "INPUT_CONFLICT",
        "The restored project is not awaiting promotion",
      );
    const boundDigest = resume ? digestValue(control) : root.activationDigest;
    const operation = resume ? RESUME_OPERATION : PROMOTE_OPERATION;
    const row: ApprovalFields = {
      id: crypto.randomUUID(),
      project,
      incarnation: root.incarnation as string,
      restoreEpoch: root.restoreEpoch as string,
      activationDigest: boundDigest,
      operation,
      operationDigest: digestValue([operation, boundDigest]),
      tokenId: token.id,
      device: token.device,
      session: token.session,
      controlEpoch: resume ? control.epoch : 1,
      policyIdentity,
      status: "pending",
      requestedAt: now,
      expiresAt: now + LIFETIME,
      decidedAt: null,
      deciderIssuer: null,
      deciderSubject: null,
      spentAt: null,
    };
    approvalBinding(
      { db, seal, project, image, policyIdentity: () => policyIdentity },
      row,
      now,
    );
    const plan = approvalRetentionPlan(db, seal, now);
    if (plan.live.length >= MAX_APPROVALS)
      throw fail("INPUT_CONFLICT", "Too many open promotion requests");
    purgeExpiredApprovals(db, seal, now);
    db.exec(CREATE);
    const stored = { ...row, mac: signApproval(seal, row) };
    db.run(
      INSERT,
      COLUMNS.map(([field]) => stored[field]),
    );
    return {
      approval: row.id,
      expiresAt: row.expiresAt,
      url: `/promote-approval?id=${row.id}`,
    };
  });
}

const MAX_BROWSER_ROWS = 24;
const MAX_APPROVAL_CONTEXTS = 3;
const CREATE_BROWSER = `CREATE TABLE IF NOT EXISTS ${V3_APPROVAL_BROWSER} (state_hash TEXT PRIMARY KEY, bind_hash TEXT NOT NULL, project TEXT NOT NULL, approval_id TEXT NOT NULL, payload_digest TEXT NOT NULL, action TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE, verifier TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, mac TEXT NOT NULL) WITHOUT ROWID`;

type StoredBrowser = BrowserFields & { mac: string };
const BROWSER_SHAPES = {
  stateHash: approvalText("state_hash", 64, 64),
  bindHash: approvalText("bind_hash", 64, 64),
  project: approvalText("project"),
  approvalId: approvalText("approval_id", 36, 36),
  payloadDigest: approvalText("payload_digest", 71, 71),
  action: approvalText("action", 4, 7),
  nonce: approvalText("nonce", 43, 43),
  verifier: approvalText("verifier", 43, 43),
  createdAt: approvalTime("created_at"),
  expiresAt: approvalTime("expires_at"),
  usedAt: approvalTime("used_at", true),
  mac: approvalText("mac", 81, 81),
} satisfies Record<keyof StoredBrowser, readonly [string, string]>;
const BROWSER_COLUMNS = Object.entries(BROWSER_SHAPES) as [
  keyof StoredBrowser,
  readonly [string, string],
][];
const BROWSER_IDS = `SELECT CASE WHEN ${BROWSER_SHAPES.stateHash[1]} THEN state_hash END AS state_hash FROM ${V3_APPROVAL_BROWSER} ORDER BY ${V3_APPROVAL_BROWSER}.state_hash LIMIT ${MAX_BROWSER_ROWS + 1}`;
const READ_BROWSER = `SELECT (${BROWSER_COLUMNS.map(([, [, guard]]) => guard).join(" AND ")}) AS shape_ok, ${BROWSER_COLUMNS.map(([field, [column, guard]]) => `CASE WHEN ${guard} THEN ${column} END AS ${field}`).join(", ")} FROM ${V3_APPROVAL_BROWSER} WHERE state_hash=?`;
const INSERT_BROWSER = `INSERT INTO ${V3_APPROVAL_BROWSER} (${BROWSER_COLUMNS.map(([, [column]]) => column).join(", ")}) VALUES (${BROWSER_COLUMNS.map(() => "?").join(", ")})`;

export interface ApprovalContext {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly project: string;
  readonly image: () => V3Image;
  readonly policyIdentity: () => string;
}

const approvalRequired = () =>
  fail("APPROVAL_REQUIRED", "A pending promotion approval is required");
export const invalidBrowser = () =>
  fail("AUTH_INVALID", "Invalid promotion approval browser request");

function selectedRows(
  db: SqlDatabase,
  table: string,
  key: string,
  value: string,
) {
  if (!db.get(TABLE_PROBE, [table])) return 0;
  const rows = db.all(`SELECT 1 FROM ${table} WHERE ${key}=? LIMIT 2`, [value]);
  if (rows.length > 1) throw approvalUnavailable();
  return rows.length;
}

const BINDING_CHANGED = "Lane control or authorization binding changed";

export function approvalBinding(
  context: ApprovalContext,
  row: ApprovalFields,
  now: number,
): void {
  const { db, seal, project, image, policyIdentity } = context;
  const root = readV3Root(db, seal);
  const control = readV3GlobalControl(db, image());
  const token = authenticV3Token(db, seal, row.tokenId);
  const resume = row.operation === RESUME_OPERATION;
  const bound = resume
    ? root.activationDigest === undefined &&
      root.generation >= 2 &&
      digestValue(control) === row.activationDigest &&
      control.epoch === row.controlEpoch
    : row.activationDigest === root.activationDigest &&
      row.controlEpoch === 1 &&
      control.epoch === 1;
  if (
    row.project !== project ||
    row.incarnation !== root.incarnation ||
    row.restoreEpoch !== root.restoreEpoch ||
    !bound ||
    control.incarnation !== root.incarnation ||
    control.stopAll === null ||
    (resume &&
      row.decidedAt !== null &&
      row.decidedAt < Date.parse(control.stopAll)) ||
    row.policyIdentity !== policyIdentity() ||
    token === undefined ||
    token.revokedAt !== null ||
    token.expiresAt <= now ||
    token.device !== row.device ||
    token.session !== row.session
  )
    throw fail("INPUT_CONFLICT", BINDING_CHANGED);
}

export function liveApproval(
  context: ApprovalContext,
  id: string,
  now: number,
  payloadDigest?: string,
): StoredApproval {
  const { db, seal } = context;
  let row: StoredApproval;
  try {
    if (!selectedRows(db, V3_APPROVALS, "id", id)) throw approvalRequired();
    row = readApproval(db, seal, id);
  } catch (error) {
    throw storageFailure(error, true) ?? approvalUnavailable();
  }
  if (row.status !== "pending" || now >= row.expiresAt)
    throw approvalRequired();
  approvalBinding(context, row, now);
  if (
    payloadDigest !== undefined &&
    payloadDigest !== approvalPayloadDigest(seal, row)
  )
    throw fail("INPUT_CONFLICT", BINDING_CHANGED);
  return row;
}

const promotionRequired = () =>
  fail("APPROVAL_REQUIRED", "An approved promotion is required");

export function findApproval(
  db: SqlDatabase,
  seal: Seal,
  id: string,
): StoredApproval | undefined {
  try {
    if (!selectedRows(db, V3_APPROVALS, "id", id)) return undefined;
    return readApproval(db, seal, id);
  } catch (error) {
    throw storageFailure(error, true) ?? approvalUnavailable();
  }
}

export function approvedApproval(
  context: ApprovalContext,
  id: string,
  now: number,
  activatedAt: number,
): StoredApproval {
  const row = findApproval(context.db, context.seal, id);
  if (row === undefined) throw promotionRequired();
  const { decidedAt, deciderIssuer, deciderSubject, expiresAt, status } = row;
  if (
    status !== "approved" ||
    decidedAt === null ||
    deciderIssuer === null ||
    deciderSubject === null ||
    decidedAt < activatedAt ||
    decidedAt > now ||
    now >= expiresAt ||
    expiresAt - decidedAt > LIFETIME
  )
    throw promotionRequired();
  approvalBinding(context, row, now);
  return row;
}

export function spendApproval(
  db: SqlDatabase,
  seal: Seal,
  row: StoredApproval,
  now: number,
): void {
  const spent: ApprovalFields = { ...row, status: "spent", spentAt: now };
  const { changes } = db.run(
    `UPDATE ${V3_APPROVALS} SET status=?, spent_at=?, mac=? WHERE id=? AND status='approved' AND mac=?`,
    [spent.status, spent.spentAt, signApproval(seal, spent), row.id, row.mac],
  );
  if (changes !== 1) throw approvalUnavailable();
}

function coherentBrowserRow(row: BrowserFields): boolean {
  const { createdAt, expiresAt, usedAt } = row;
  return (
    createdAt < expiresAt &&
    expiresAt - createdAt <= LIFETIME &&
    (usedAt === null || (usedAt >= createdAt && usedAt < expiresAt))
  );
}

function readBrowserRow(
  db: SqlDatabase,
  seal: Seal,
  stateHash: string,
): StoredBrowser {
  const raw = db.get(READ_BROWSER, [stateHash]);
  if (
    raw?.shape_ok !== 1 ||
    raw.stateHash !== stateHash ||
    !approvalHashPattern.test(stateHash)
  )
    throw approvalUnavailable();
  const row = raw as unknown as StoredBrowser;
  if (
    !approvalHashPattern.test(row.bindHash) ||
    !UUID.test(row.approvalId) ||
    !isDigest(row.payloadDigest) ||
    (row.action !== "approve" && row.action !== "deny") ||
    !browserTokenPattern.test(row.nonce) ||
    !browserTokenPattern.test(row.verifier) ||
    !coherentBrowserRow(row) ||
    !verifyBrowserRow(seal, row, row.mac)
  )
    throw approvalUnavailable();
  return row;
}

function browserInventory(db: SqlDatabase, seal: Seal): StoredBrowser[] {
  try {
    if (!db.get(TABLE_PROBE, [V3_APPROVAL_BROWSER])) return [];
    const ids = db.all(BROWSER_IDS).map(({ state_hash }) => state_hash);
    if (ids.length > MAX_BROWSER_ROWS || new Set(ids).size !== ids.length)
      throw approvalUnavailable();
    return ids.map((id) => {
      if (typeof id !== "string") throw approvalUnavailable();
      return readBrowserRow(db, seal, id);
    });
  } catch (error) {
    throw storageFailure(error, true) ?? approvalUnavailable();
  }
}

export function browserRetentionPlan(db: SqlDatabase, seal: Seal, now: number) {
  if (!db.get(TABLE_PROBE, [V3_APPROVAL_BROWSER]))
    return retentionPlan<StoredBrowser>([], now);
  return retentionPlan(browserInventory(db, seal), now);
}

export function purgeExpiredBrowserRows(
  db: SqlDatabase,
  seal: Seal,
  now: number,
): { purged: number; live: StoredBrowser[]; next: number | null } {
  return db.transaction(() => {
    readV3Root(db, seal);
    const { live, due, next } = browserRetentionPlan(db, seal, now);
    for (const { stateHash, mac } of due)
      if (
        db.run(
          `DELETE FROM ${V3_APPROVAL_BROWSER} WHERE state_hash=? AND mac=?`,
          [stateHash, mac],
        ).changes !== 1
      )
        throw approvalUnavailable();
    return { purged: due.length, live, next };
  });
}

export function chooseV3Approval(context: ApprovalContext, row: BrowserFields) {
  const { db, seal } = context;
  return db.transaction(() => {
    const approval = liveApproval(
      context,
      row.approvalId,
      row.createdAt,
      row.payloadDigest,
    );
    if (approval.expiresAt !== row.expiresAt || !coherentBrowserRow(row))
      throw invalidBrowser();
    const plan = browserRetentionPlan(db, seal, row.createdAt);
    if ([...plan.due, ...plan.live].some(({ nonce }) => nonce === row.nonce))
      throw invalidBrowser();
    if (
      plan.live.length >= MAX_BROWSER_ROWS ||
      plan.live.filter(({ approvalId }) => approvalId === row.approvalId)
        .length >= MAX_APPROVAL_CONTEXTS
    )
      throw fail(
        "INPUT_CONFLICT",
        "Too many open promotion approval browser requests",
      );
    purgeExpiredBrowserRows(db, seal, row.createdAt);
    db.exec(CREATE_BROWSER);
    const signed = { ...row, mac: signBrowserRow(seal, row) };
    db.run(
      INSERT_BROWSER,
      BROWSER_COLUMNS.map(([field]) => signed[field]),
    );
  });
}

export function findBrowserRow(
  db: SqlDatabase,
  seal: Seal,
  stateHash: string,
): StoredBrowser | undefined {
  if (!db.get(TABLE_PROBE, [V3_APPROVAL_BROWSER])) return undefined;
  if (db.get(READ_BROWSER, [stateHash]) === undefined) return undefined;
  return readBrowserRow(db, seal, stateHash);
}

export interface DecisionOutcome {
  readonly status: ApprovalFields["status"];
  readonly replayed: boolean;
}

export function decideV3Approval(
  context: ApprovalContext,
  stateHash: string,
  bindHash: string,
  decider: { readonly issuer: string; readonly subject: string } | undefined,
  now: number,
): DecisionOutcome {
  const { db, seal } = context;
  try {
    return db.transaction(() => {
      const row = findBrowserRow(db, seal, stateHash);
      if (row === undefined || !same(row.bindHash, bindHash))
        throw invalidBrowser();
      const approval = readApproval(db, seal, row.approvalId);
      if (row.usedAt !== null) {
        const original = approvalPayloadDigest(seal, {
          ...approval,
          status: "pending",
          decidedAt: null,
          deciderIssuer: null,
          deciderSubject: null,
          spentAt: null,
        });
        if (approval.status === "pending" || original !== row.payloadDigest)
          throw invalidBrowser();
        approvalBinding(context, approval, row.usedAt);
        return { status: approval.status, replayed: true };
      }
      approvalBinding(context, approval, now);
      if (now < approval.requestedAt || now >= approval.expiresAt)
        throw approvalRequired();
      if (
        approval.status === "pending" &&
        approvalPayloadDigest(seal, approval) !== row.payloadDigest
      )
        throw invalidBrowser();
      if (decider === undefined) throw approvalUnavailable();
      markBrowserRowUsed(db, seal, row, now);
      const decided: ApprovalFields = {
        ...approval,
        status: row.action === "approve" ? "approved" : "denied",
        decidedAt: now,
        deciderIssuer: decider.issuer,
        deciderSubject: decider.subject,
        spentAt: null,
      };
      const { changes } = db.run(
        `UPDATE ${V3_APPROVALS} SET status=?, decided_at=?, decider_issuer=?, decider_subject=?, spent_at=?, mac=? WHERE id=? AND status='pending' AND mac=?`,
        [
          decided.status,
          now,
          decider.issuer,
          decider.subject,
          null,
          signApproval(seal, decided),
          approval.id,
          approval.mac,
        ],
      );
      if (changes !== 1) {
        const current = readApproval(db, seal, approval.id);
        if (current.status === "pending") throw approvalUnavailable();
        return { status: current.status, replayed: true };
      }
      return { status: decided.status, replayed: false };
    });
  } catch (error) {
    throw storageFailure(error, true) ?? approvalUnavailable();
  }
}

function markBrowserRowUsed(
  db: SqlDatabase,
  seal: Seal,
  row: StoredBrowser,
  now: number,
): void {
  const used: BrowserFields = { ...row, usedAt: now };
  const { changes } = db.run(
    `UPDATE ${V3_APPROVAL_BROWSER} SET used_at=?, mac=? WHERE state_hash=? AND used_at IS NULL AND mac=?`,
    [now, signBrowserRow(seal, used), row.stateHash, row.mac],
  );
  if (changes !== 1) throw approvalUnavailable();
}
