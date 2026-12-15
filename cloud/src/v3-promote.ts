import {
  canonicalJson,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { openBody, sealBody } from "./v3-rows.ts";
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

export interface PromoteV3Call {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly image: V3Image;
  readonly project: string;
  readonly token: Pick<TokenFields, "id" | "device" | "session" | "expiresAt">;
  readonly policyIdentity: string;
  readonly approval: string;
  readonly admit: AdmitLeaseRequest;
  readonly now: number;
  readonly backing?: PortableBackingPages | undefined;
}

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

function approvalReceipt(row: StoredApproval) {
  return {
    id: row.id,
    operationDigest: row.operationDigest,
    approver: digestValue([row.deciderIssuer, row.deciderSubject]),
    approvedAt: row.decidedAt,
    expiresAt: row.expiresAt,
  };
}

function activatedAt(db: SqlDatabase, sequence: number): number {
  const row = db.get(`SELECT body FROM ${COMMITS} WHERE sequence=?`, [
    sequence,
  ]);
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
  const { db, seal, image, token, now } = call;
  const principal: ReceiptPrincipal = ["token", token.id, token.device];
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
      const row = findApproval(db, seal, call.approval);
      const approval =
        row === undefined ||
        row.decidedAt === null ||
        row.deciderIssuer === null ||
        row.deciderSubject === null
          ? undefined
          : approvalReceipt(row);
      if (
        approval === undefined ||
        prepareReceipt("command", principal, PROMOTION_INPUT, approval)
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
    const context: ApprovalContext = {
      db,
      seal,
      project: call.project,
      image: () => image,
      policyIdentity: () => call.policyIdentity,
    };
    const row = approvedApproval(
      context,
      call.approval,
      now,
      activatedAt(db, activationSequence),
    );
    if (
      row.operation !== PROMOTE_OPERATION ||
      row.tokenId !== token.id ||
      row.device !== token.device ||
      row.session !== token.session
    )
      throw anotherSession();
    const approval = approvalReceipt(row);
    const receipt = prepareReceipt(
      "command",
      principal,
      PROMOTION_INPUT,
      approval,
    );
    const sequence = activationSequence + 1;
    const outcome = {
      id: receipt.requestId,
      fingerprint: receipt.fingerprint,
      scope: { family: "command", ...receiptScope(principal) },
      status: "ok",
      result: { state: "promoted", stopped: true, sequence },
      retryUntil: token.expiresAt,
    };
    const body = canonicalJson({
      activationDigest,
      approval,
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
    spendApproval(db, seal, row, now);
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
    return outcome.result;
  });
}

export interface ResumeV3Call {
  readonly db: SqlDatabase;
  readonly seal: Seal;
  readonly image: V3Image;
  readonly project: string;
  readonly token: Pick<TokenFields, "id" | "device" | "session" | "expiresAt">;
  readonly policyIdentity: string;
  readonly approval: string;
  readonly admit: AdmitLeaseRequest;
  readonly now: number;
  readonly backing?: PortableBackingPages | undefined;
}

export function resumeV3(call: ResumeV3Call) {
  const { db, seal, image, token, now } = call;
  const principal: ReceiptPrincipal = ["token", token.id, token.device];
  return db.transaction(() => {
    const prior = readV3Value(
      db,
      image,
      "outcome",
      scopeRequestId("command", principal, RESUME_INPUT),
    );
    if (prior !== undefined && prior.outcome.retryUntil > now) {
      if (now >= prior.time + RETENTION_MS)
        expiredReplay(prior.outcome.status !== "ok");
      const row = findApproval(db, seal, call.approval);
      const approval =
        row === undefined ||
        row.decidedAt === null ||
        row.deciderIssuer === null ||
        row.deciderSubject === null
          ? undefined
          : approvalReceipt(row);
      if (
        approval === undefined ||
        prepareReceipt("command", principal, RESUME_INPUT, approval)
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
    const context: ApprovalContext = {
      db,
      seal,
      project: call.project,
      image: () => image,
      policyIdentity: () => call.policyIdentity,
    };
    const row = approvedApproval(context, call.approval, now, 0);
    if (
      row.operation !== RESUME_OPERATION ||
      row.tokenId !== token.id ||
      row.device !== token.device ||
      row.session !== token.session
    )
      throw anotherSession();
    const approval = approvalReceipt(row);
    const receipt = prepareReceipt(
      "command",
      principal,
      RESUME_INPUT,
      approval,
    );
    const outcome = {
      id: receipt.requestId,
      fingerprint: receipt.fingerprint,
      scope: { family: "command", ...receiptScope(principal) },
      status: "ok",
      result: { state: "resumed", stopped: false, sequence },
      retryUntil: token.expiresAt,
    };
    const body = canonicalJson({
      approval,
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
    spendApproval(db, seal, row, now);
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
