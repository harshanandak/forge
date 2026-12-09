import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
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
import { isNat, isPromoteResult } from "./v3-authority.ts";
import { archivedCheck } from "./v3-checkpoint.ts";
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
} from "./v3-store.ts";
import { type Seal, signRoot, signRow, type TokenFields } from "./v3-seal.ts";

const OPERATION = "restore.promote";
const PROMOTION_INPUT = "promotion";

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
}

const awaitingPromotion = () =>
  fail("INPUT_CONFLICT", "The restored project is not awaiting promotion");
const anotherSession = () =>
  fail(
    "INPUT_CONFLICT",
    "The promotion approval belongs to another device session",
  );

function promotionApproval(row: StoredApproval) {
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
  if (typeof row?.body !== "string") throw unavailable();
  const frame: unknown = JSON.parse(row.body);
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
          : promotionApproval(row);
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
      row.tokenId !== token.id ||
      row.device !== token.device ||
      row.session !== token.session
    )
      throw anotherSession();
    const approval = promotionApproval(row);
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
        { type: OPERATION, actor: "owner", at: new Date(now).toISOString() },
      ],
      format: COMMIT_FORMAT,
      operation: OPERATION,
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
      body,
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
    spendApproval(db, seal, row, now);
    const verified = recoverV3(
      db,
      seal,
      archivedCheck(db, { admit: call.admit, failure: unavailable }),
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
