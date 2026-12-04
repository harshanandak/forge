import { ForgeFailure } from "../../src/contract/failure.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import type { StateRecord, TrackerItem } from "../../src/generated/types.ts";
import { validateTrackerItem } from "../../src/generated/validators.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { commandWrite, prepareReceipt } from "./command-write.ts";
import { decodeEvidence } from "./evidence-receipts.ts";
import { closeIssue } from "./issue-close.ts";
import { readGithubMergeEvidence } from "./github-evidence.ts";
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
import { evaluateMergeEvidence } from "./merge-evidence.ts";
import { carriesToken } from "./tokens.ts";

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
  const checkCloseRevision = () => {
    if (
      typeof closeRevision === "number" &&
      owner.get(NAMESPACE, `issue:${id}`)?.revision !== closeRevision
    )
      throw fail(
        "REVISION_CONFLICT",
        "Issue changed after the learned revision",
      );
  };
  const binding = ports.mergePolicyBinding();
  const p0 = await ports.mergePolicy();
  // Prepare is synchronous; P0 is the server snapshot resolved before entering it.
  call.recheck();
  heldLease(owner, context, id, OP);
  const accepted = replay(
    db,
    owner,
    identity.requestId,
    identity.fingerprint,
  ) as TrackerItem | undefined;
  if (accepted !== undefined) {
    replayed(accepted);
    return accepted;
  }
  checkCloseRevision();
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
    repository = { ...ports.repository };
  const expectedUrl = `https://${repository.host}/${repository.owner}/${repository.repo}/pull/${pr}`;
  const url = (link?.value as { url?: unknown } | undefined)?.url;
  if (
    !link ||
    typeof url !== "string" ||
    url.toLowerCase() !== expectedUrl.toLowerCase()
  )
    throw new ForgeFailure(
      {
        code: "INPUT_INVALID",
        message: "Newest delivery must name the admitted repository and PR",
        retry: "never",
      },
      "receipt.delivery_mismatch",
    );
  if (!p0.ok) throw fail(p0.code, p0.reason);
  const policy = p0.policy;
  const observed = await readGithubMergeEvidence(
    {
      locator: {
        owner: repository.owner,
        repo: repository.repo,
        repositoryId: policy.repositoryId,
        branch: policy.baseBranch,
        prNumber: pr,
      },
      policy,
      binding: {
        project: policy.project,
        issueId: id,
        linkKey: link.key,
        linkRevision: link.revision,
        repositoryId: policy.repositoryId,
        prNumber: pr,
      },
    },
    ports,
  );
  if (!observed.ok) throw fail(observed.code, observed.reason);
  const evaluated = evaluateMergeEvidence(
    policy,
    observed.value.binding,
    observed.value,
    new Date(ports.now()).toISOString(),
  );
  if (!evaluated.eligible) throw fail(evaluated.code, evaluated.reason);
  const p1 = await ports.mergePolicy();
  return commandWrite(
    db,
    owner,
    { identity, recheck: call.recheck, expiresAt: call.expiresAt },
    () => undefined,
    () => {
      // commandWrite rechecks the token inside this same synchronous transaction.
      heldLease(owner, context, id, OP);
      checkCloseRevision();
      const current = delivery();
      if (current?.key !== link.key || current.revision !== link.revision)
        throw fail(
          "INPUT_CONFLICT",
          "Delivery changed during evidence verification",
        );
      if (!p1.ok) throw fail(p1.code, p1.reason);
      if (
        p1.policy.digest !== policy.digest ||
        ports
          .mergePolicyBinding()
          .some((value, index) => value !== binding[index])
      )
        throw fail(
          "INPUT_CONFLICT",
          "Merge policy changed during evidence verification",
        );
      const receipt = decodeEvidence(
        JSON.stringify({
          format: "forge.cloud-evidence-receipt/1",
          id: crypto.randomUUID(),
          origin: "verified",
          subjectKind: "merge-commit",
          candidate: evaluated.candidate,
          policy,
          repository,
          verifierVersion: ports.verifierVersion,
          actor: context.actor.id,
          device: call.device,
        }),
      );
      owner.put(NAMESPACE, `evidence:${id}`, receipt, context.actor, {
        expectRevision: 0,
      });
      return closeIssue(db, owner, { ...call, input, context }, receipt.id);
    },
    replayed,
  );
}
