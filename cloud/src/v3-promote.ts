import { hosted } from "./hosted-registration.ts";
import {
  canonicalJson,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { hasV3Restore } from "./v3-restore.ts";
import { openBody, PLAINTEXT_BODY_BYTES, sealBody } from "./v3-rows.ts";
import { prepareReceipt } from "./command-write.ts";
import { expiredReplay, RETENTION_MS } from "./issue-receipts.ts";
import {
  receiptScope,
  scopeRequestId,
  type ReceiptPrincipal,
} from "./issue-request-id.ts";
import { type AdmitLeaseRequest, requestConflict } from "./lease-command.ts";
import {
  approvedApproval,
  type ApprovalContext,
  findApproval,
  type StoredApproval,
  spendApproval,
} from "./v3-approvals.ts";
import {
  isNat,
  isPromoteResult,
  isResumedResult,
  PROMOTE_OPERATION,
  RESUME_OPERATION,
} from "./v3-authority.ts";
import { archivedCheck } from "./v3-checkpoint.ts";
import { advancePortableBacking } from "./v3-store.ts";
import {
  COMMIT_FORMAT,
  COMMITS,
  PAGE_BYTES,
  fail,
  readV3GlobalControl,
  readSealedRoot,
  readV3Value,
  recoverV3,
  ROOT,
  unavailable,
  type V3Image,
  type PortableBackingPages,
} from "./v3-store.ts";
import { type Seal, signRoot, signRow, type TokenFields } from "./v3-seal.ts";

const PROMOTION_INPUT = "promotion";
const RESUME_INPUT = "resume";

export const SERVE_ADMIN_APPROVER = digestValue(["forge-serve", "admin"]);
const serveAdminPrincipal = (incarnation: unknown): ReceiptPrincipal => [
  "owner",
  "forge-serve-admin",
  String(incarnation),
];

export interface LifecycleApproval {
  readonly id: string;
  readonly operationDigest: string;
  readonly approver: string;
  readonly approvedAt: number;
  readonly expiresAt: number;
}

export interface LifecycleAuthority {
  readonly approval: LifecycleApproval;
  readonly receiptInput: unknown;
  readonly retryUntil: number;
  readonly spend: () => void;
}

interface LifecycleV3Call {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly image: V3Image;
  readonly project: string;
  readonly admit: AdmitLeaseRequest;
  readonly now: number;
  readonly backing?: PortableBackingPages | undefined;
}

interface OwnerLifecycleV3Call extends LifecycleV3Call {
  readonly token: Pick<TokenFields, "id" | "device" | "session" | "expiresAt">;
  readonly policyIdentity: string;
  readonly approval: string;
  readonly authority?: undefined;
}

interface AdminLifecycleV3Call extends LifecycleV3Call {
  readonly authority: LifecycleAuthority;
}

export type PromoteV3Call = OwnerLifecycleV3Call | AdminLifecycleV3Call;
export type ResumeV3Call = OwnerLifecycleV3Call | AdminLifecycleV3Call;

const awaitingPromotion = () =>
  fail("INPUT_CONFLICT", "The restored project is not awaiting promotion");
const anotherSession = () =>
  fail(
    "INPUT_CONFLICT",
    "The promotion approval belongs to another device session",
  );
const notPromoted = () =>
  fail("INPUT_CONFLICT", "The project is still awaiting promotion");
const notStopped = () =>
  fail("INPUT_CONFLICT", "The project is not stopped awaiting resume");

function approvalReceipt(row: StoredApproval): LifecycleApproval {
  return {
    id: row.id,
    operationDigest: row.operationDigest,
    approver: digestValue([row.deciderIssuer, row.deciderSubject]),
    approvedAt: row.decidedAt!,
    expiresAt: row.expiresAt,
  };
}

function ownerLifecycleAuthority(
  call: OwnerLifecycleV3Call,
  operation: typeof PROMOTE_OPERATION | typeof RESUME_OPERATION,
  activatedAt: number,
): LifecycleAuthority {
  const context: ApprovalContext = {
    db: call.db,
    seal: call.seal,
    project: call.project,
    image: () => call.image,
    policyIdentity: () => call.policyIdentity,
  };
  const row = approvedApproval(context, call.approval, call.now, activatedAt);
  if (
    row.operation !== operation ||
    row.tokenId !== call.token.id ||
    row.device !== call.token.device ||
    row.session !== call.token.session
  )
    throw anotherSession();
  const approval = approvalReceipt(row);
  return {
    approval,
    receiptInput: approval,
    retryUntil: call.token.expiresAt,
    spend: () => spendApproval(call.db, call.seal, row, call.now),
  };
}

function replayReceiptInput(
  db: SqlDatabase,
  seal: Seal,
  call: PromoteV3Call,
): unknown {
  if (call.authority !== undefined) return call.authority.receiptInput;
  const row = findApproval(db, seal, call.approval);
  return row === undefined ||
    row.decidedAt === null ||
    row.deciderIssuer === null ||
    row.deciderSubject === null
    ? undefined
    : approvalReceipt(row);
}

export function serveAdminAuthority(
  operation: typeof PROMOTE_OPERATION | typeof RESUME_OPERATION,
  activationDigest: string,
  bindingDigest: string,
  now: number,
): LifecycleAuthority {
  const approval = {
    id: crypto.randomUUID(),
    operationDigest: digestValue([operation, bindingDigest]),
    approver: SERVE_ADMIN_APPROVER,
    approvedAt: now,
    expiresAt: now + 600_000,
  };
  return {
    approval,
    receiptInput: activationDigest,
    retryUntil: approval.expiresAt,
    spend: () => undefined,
  };
}

export function serveAdminPromotionMatches(
  db: SqlDatabase,
  image: V3Image,
  activationDigest: string,
): boolean {
  const receipt = prepareReceipt(
    "command",
    serveAdminPrincipal(image.root.incarnation),
    PROMOTION_INPUT,
    activationDigest,
  );
  const prior = readV3Value(db, image, "outcome", receipt.requestId);
  return prior?.outcome.fingerprint === receipt.fingerprint;
}

function activatedAt(db: SqlDatabase, sequence: number): number {
  const row = db.get(
    `SELECT CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN body END AS body FROM ${COMMITS} WHERE sequence=?`,
    [sequence],
  );
  const stored = row?.body;
  if (!(typeof stored === "string" || stored instanceof Uint8Array))
    throw unavailable();
  const frame: unknown = JSON.parse(
    openBody(db, "commit", String(sequence), stored),
  );
  if (
    !isObject(frame) ||
    frame.operation !== "restore.activate" ||
    !isNat(frame.time)
  )
    throw unavailable();
  return frame.time;
}

export function promoteV3(call: PromoteV3Call) {
  const { db, seal, image, now } = call;
  const principal: ReceiptPrincipal =
    call.authority === undefined
      ? ["token", call.token.id, call.token.device]
      : serveAdminPrincipal(image.root.incarnation);
  return db.transaction(() => {
    const prior = readV3Value(
      db,
      image,
      "outcome",
      scopeRequestId("command", principal, PROMOTION_INPUT),
    );
    if (prior !== undefined && prior.outcome.retryUntil > now) {
      if (now >= prior.time + RETENTION_MS)
        expiredReplay(prior.outcome.status !== "ok");
      const receiptInput = replayReceiptInput(db, seal, call);
      if (
        receiptInput === undefined ||
        prepareReceipt("command", principal, PROMOTION_INPUT, receiptInput)
          .fingerprint !== prior.outcome.fingerprint ||
        prior.outcome.status !== "ok" ||
        !isPromoteResult(prior.outcome.result)
      )
        throw requestConflict();
      return prior.outcome.result;
    }
    const { root, envelope } = readSealedRoot(db, seal);
    const { activationDigest } = root;
    const activationSequence = root.coveredHead + 1;
    if (
      activationDigest === undefined ||
      root.generation !== 1 ||
      image.head !== activationSequence
    )
      throw awaitingPromotion();
    let authority: LifecycleAuthority;
    if (call.authority !== undefined) authority = call.authority;
    else {
      authority = ownerLifecycleAuthority(
        call,
        PROMOTE_OPERATION,
        activatedAt(db, activationSequence),
      );
    }
    if (
      authority.approval.operationDigest !==
      digestValue([PROMOTE_OPERATION, activationDigest])
    )
      throw fail(
        "INPUT_CONFLICT",
        "The activation digest does not match the restored project",
      );
    const receipt = prepareReceipt(
      "command",
      principal,
      PROMOTION_INPUT,
      authority.receiptInput,
    );
    const sequence = activationSequence + 1;
    const outcome = {
      id: receipt.requestId,
      fingerprint: receipt.fingerprint,
      scope: { family: "command", ...receiptScope(principal) },
      status: "ok",
      result: { state: "promoted", stopped: true, sequence },
      retryUntil: authority.retryUntil,
    };
    const body = canonicalJson({
      activationDigest,
      approval: authority.approval,
      events: [
        {
          type: PROMOTE_OPERATION,
          actor: "owner",
          at: new Date(now).toISOString(),
        },
      ],
      format: COMMIT_FORMAT,
      operation: PROMOTE_OPERATION,
      outcome,
      sequence,
      time: now,
    });
    const { activationDigest: _activation, ...ordinary } = root;
    const manifest = canonicalJson({
      ...ordinary,
      generation: 2,
      parentDigest: digestValue(root),
    });
    db.run(`INSERT INTO ${COMMITS} VALUES (?, ?, ?)`, [
      sequence,
      sealBody(db, "commit", String(sequence), body),
      signRow(seal, root.incarnation, sequence, body),
    ]);
    image.stale = true;
    if (
      db.get(`SELECT 1 FROM ${ROOT} WHERE id=1 AND seal=? AND body=?`, [
        envelope,
        canonicalJson(root),
      ]) === undefined
    )
      throw unavailable();
    db.run(`UPDATE ${ROOT} SET body=?, seal=? WHERE id=1`, [
      manifest,
      signRoot(seal, manifest),
    ]);
    advancePortableBacking(db, manifest);
    authority.spend();
    const verified = recoverV3(
      db,
      seal,
      archivedCheck(db, {
        admit: call.admit,
        failure: unavailable,
        backing: call.backing,
      }),
    );
    if (
      verified.head !== sequence ||
      verified.eventWatermark !== image.eventWatermark + 1 ||
      readV3GlobalControl(db, verified).stopAll === null
    )
      throw unavailable();
    if (hasV3Restore(db))
      db.run("UPDATE cloud_v3_restore SET body='' WHERE id LIKE 'stream:%'");
    return outcome.result;
  });
}

export function resumeV3(call: ResumeV3Call) {
  const { db, seal, image, now } = call;
  const principal: ReceiptPrincipal =
    call.authority === undefined
      ? ["token", call.token.id, call.token.device]
      : serveAdminPrincipal(image.root.incarnation);
  return db.transaction(() => {
    if (!hosted.workRecords) throw fail("UNKNOWN_COMMAND", "No such command");
    const prior = readV3Value(
      db,
      image,
      "outcome",
      scopeRequestId("command", principal, RESUME_INPUT),
    );
    if (prior !== undefined && prior.outcome.retryUntil > now) {
      if (now >= prior.time + RETENTION_MS)
        expiredReplay(prior.outcome.status !== "ok");
      const receiptInput = replayReceiptInput(db, seal, call);
      if (
        receiptInput === undefined ||
        prepareReceipt("command", principal, RESUME_INPUT, receiptInput)
          .fingerprint !== prior.outcome.fingerprint ||
        prior.outcome.status !== "ok" ||
        !isResumedResult(prior.outcome.result)
      )
        throw requestConflict();
      return prior.outcome.result;
    }
    const { root, envelope } = readSealedRoot(db, seal);
    if (root.activationDigest !== undefined) throw notPromoted();
    const control = readV3GlobalControl(db, image);
    if (root.generation < 2 || control.stopAll === null) throw notStopped();
    const last = db.get(
      `SELECT sequence FROM ${COMMITS} ORDER BY sequence DESC LIMIT 1`,
    );
    const sequence =
      Math.max(root.coveredHead, Number(last?.sequence ?? 0)) + 1;
    if (sequence !== image.head + 1) throw unavailable();
    let authority: LifecycleAuthority;
    if (call.authority !== undefined) authority = call.authority;
    else {
      authority = ownerLifecycleAuthority(call, RESUME_OPERATION, 0);
    }
    const receipt = prepareReceipt(
      "command",
      principal,
      RESUME_INPUT,
      authority.receiptInput,
    );
    const outcome = {
      id: receipt.requestId,
      fingerprint: receipt.fingerprint,
      scope: { family: "command", ...receiptScope(principal) },
      status: "ok",
      result: { state: "resumed", stopped: false, sequence },
      retryUntil: authority.retryUntil,
    };
    const body = canonicalJson({
      approval: authority.approval,
      controlEpoch: control.epoch,
      events: [
        {
          type: RESUME_OPERATION,
          actor: "owner",
          at: new Date(now).toISOString(),
        },
      ],
      format: COMMIT_FORMAT,
      operation: RESUME_OPERATION,
      outcome,
      sequence,
      time: now,
    });
    db.run(`INSERT INTO ${COMMITS} VALUES (?, ?, ?)`, [
      sequence,
      sealBody(db, "commit", String(sequence), body),
      signRow(seal, root.incarnation, sequence, body),
    ]);
    image.stale = true;
    if (
      db.get(`SELECT 1 FROM ${ROOT} WHERE id=1 AND seal=? AND body=?`, [
        envelope,
        canonicalJson(root),
      ]) === undefined
    )
      throw unavailable();
    authority.spend();
    const verified = recoverV3(
      db,
      seal,
      archivedCheck(db, {
        admit: call.admit,
        failure: unavailable,
        backing: call.backing,
      }),
    );
    if (
      verified.head !== sequence ||
      verified.eventWatermark !== image.eventWatermark + 1 ||
      readV3GlobalControl(db, verified).stopAll !== null
    )
      throw unavailable();
    return outcome.result;
  });
}
