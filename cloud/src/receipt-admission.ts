import { hosted } from "./hosted-registration.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import type { StateRecord, TrackerItem } from "../../src/generated/types.ts";
import { validateTrackerItem } from "../../src/generated/validators.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { commandWrite, prepareReceipt } from "./command-write.ts";
import { closeIssue } from "./issue-close.ts";
import type { composeGithub } from "./github-compose.ts";
import { listLinks } from "./issue-links.ts";
import {
  checkedValue,
  configured,
  fail,
  minted,
  storedId,
  validateCloseInput,
} from "./issue-read.ts";
import { refused, replay } from "./issue-receipts.ts";
import { heldLease, heldReplay } from "./issue-update.ts";
import type { WriteCall } from "./issue-write.ts";
import { carriesToken } from "./tokens.ts";
import {
  assertProofCurrent,
  buildEvidenceReceipt,
  deliveryMatches,
  prepareMergeProof,
} from "./v3-evidence.ts";

type Ports = ReturnType<typeof composeGithub> & {
  readonly signal: AbortSignal;
  readonly repository: {
    readonly host: "github.com";
    readonly owner: string;
    readonly repo: string;
  };
  readonly verifierVersion: string;
};
const OP = "issue.close",
  NAMESPACE = "forge/work";

/** Server-only coordinator: observe outside the transaction, recheck and commit without an await. */
export async function admitReceipt(
  db: SqlDatabase,
  owner: StateOwner,
  call: WriteCall,
  ports: Ports,
): Promise<TrackerItem> {
  const { input, context } = structuredClone({
    input: call.input,
    context: call.context,
  });
  if (context.variant !== "leased")
    throw fail("INTERNAL", `${OP} needs a leased context`);
  if (carriesToken(call.requestId))
    throw fail("INPUT_INVALID", "requestId must not carry a credential");
  const { closeRevision } = call;
  const identityAt = (revision?: number) =>
    prepareReceipt("command", call.principal, call.requestId, {
      op: OP,
      input,
      context,
      device: call.device,
      ...(revision === undefined ? {} : { closeRevision: revision }),
    });
  const identity = identityAt(
    typeof closeRevision === "number" ? closeRevision : undefined,
  );
  configured(call.prefix);
  const replayed = (issue: TrackerItem) =>
    heldReplay(owner, OP)(issue, context);
  call.recheck();
  const prior = replay(
    db,
    owner,
    identity.requestId,
    closeRevision === "replay"
      ? (result) => {
          const checked = validateTrackerItem(result);
          if (
            checked.ok &&
            checked.value.status === "closed" &&
            checked.value.revision > 1
          )
            return identityAt(checked.value.revision - 1).fingerprint;
          return undefined;
        }
      : identity.fingerprint,
  );
  if (prior !== undefined) {
    replayed(prior as TrackerItem);
    return prior as TrackerItem;
  }
  if (closeRevision === "replay")
    throw fail("INPUT_CONFLICT", "No accepted guarded close can be replayed");
  let id: string, pr: number;
  let issue: ReturnType<StateOwner["get"]>;
  try {
    if (validateCloseInput(input).length || !(input as { pr?: unknown }).pr)
      throw fail("INPUT_INVALID", "input must be { id, pr }");
    const fields = input as { id: string; pr: number };
    pr = fields.pr;
    id = storedId(fields.id, call.prefix as string, minted(db));
    issue = owner.get(NAMESPACE, `issue:${id}`);
    if (!issue) throw fail("NOT_FOUND", "Issue was not found");
  } catch (error) {
    if (
      !(error instanceof ForgeFailure) ||
      !["INPUT_INVALID", "NOT_FOUND"].includes(error.error.code)
    )
      throw error;
    throw refused(
      db,
      identity.requestId,
      identity.fingerprint,
      error,
      call.recheck,
      call.expiresAt,
    );
  }
  call.recheck();
  heldLease(owner, context, id, OP);
  if (checkedValue({ ...issue }, id).status === "closed")
    throw fail("INPUT_CONFLICT", "Issue is already closed");
  const delivery = () =>
    (
      listLinks({ records: db, leases: db }, { id }, ports.now(), "work")
        .records as StateRecord[]
    ).findLast(
      (row) => (row.value as { relation?: unknown }).relation === "delivers",
    );
  const link = delivery(),
    repository = { ...ports.repository },
    binding = ports.mergePolicyBinding(),
    p0 = await ports.mergePolicy();
  if (!p0.ok || !repository.owner || !repository.repo)
    throw fail(
      p0.ok ? "UNAVAILABLE" : p0.code,
      p0.ok ? "Server merge policy is missing or invalid" : p0.reason,
    );
  if (!deliveryMatches(link, repository, pr))
    throw new ForgeFailure(
      {
        code: "INPUT_INVALID",
        message: "Newest delivery must name the admitted repository and PR",
        retry: "never",
      },
      "receipt.delivery_mismatch",
    );
  const proof = await prepareMergeProof({
    id,
    pr,
    link,
    repository,
    ports: {
      ...ports,
      mergePolicy: () => Promise.resolve(p0),
      mergePolicyBinding: () => binding,
    },
  });
  const p1 = await ports.mergePolicy();
  return commandWrite(
    db,
    owner,
    { identity, recheck: call.recheck, expiresAt: call.expiresAt },
    () => undefined,
    () => {
      // commandWrite rechecks the token inside this same synchronous transaction.
      heldLease(owner, context, id, OP);
      if (
        typeof closeRevision === "number" &&
        owner.get(NAMESPACE, `issue:${id}`)?.revision !== closeRevision
      )
        throw fail(
          "REVISION_CONFLICT",
          "Issue changed after the learned revision",
        );
      const current = delivery();
      assertProofCurrent(proof, current, p1, ports.mergePolicyBinding());
      if (!hosted.workRecords) throw fail("UNKNOWN_COMMAND", "No such command");
      const receipt = buildEvidenceReceipt(
        { ...proof, repository },
        context.actor.id,
        call.device,
        ports.verifierVersion,
      );
      owner.put(NAMESPACE, `evidence:${id}`, receipt, context.actor, {
        expectRevision: 0,
      });
      return closeIssue(db, owner, { ...call, input, context }, receipt.id);
    },
    replayed,
  );
}
