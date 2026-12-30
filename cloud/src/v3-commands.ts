import { hosted } from "./hosted-registration.ts";
import { stampFormat } from "./format-guard.ts";
import { checkedDepInput } from "./issue-dep.ts";
import { readLaneControl } from "../../src/blocks/work/lane-control.ts";
import ControlInput from "../../src/blocks/work/schemas/lane-control.input.json" with { type: "json" };
import {
  checkedCloudRefusalReason,
  laneRefusalMessages,
  REOPEN_DISABLED,
} from "../../src/blocks/work/cloud-refusal.ts";
import { isCloudDeliveryPolicy } from "../../src/blocks/work/cloud-delivery-policy.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { parseUntrustedJson } from "../../src/contract/untrusted.ts";
import { decideLease } from "../../src/contract/lease.ts";
import {
  canonicalJson,
  digestBytes,
  isObject,
} from "../../src/core/config/pointer.ts";
import type {
  ForgeError,
  LeaseGrant,
  LeaseRecord,
} from "../../src/generated/types.ts";
import {
  validateClaimInput,
  validateCommentInput,
  validateItemRef,
  validateLeaseHolder,
} from "../../src/generated/validators.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import LinkInput from "../../src/blocks/work/schemas/link.json" with { type: "json" };
import workConfig from "../../src/blocks/work/schemas/config.json" with { type: "json" };
import { validateWithSchema } from "../../src/contract/schema.ts";
import { prepareReceipt } from "./command-write.ts";
import * as api from "./issue-commands.ts";
import { checked } from "./issue-create.ts";
import { DEFAULT_TTL_SECONDS, holderOf } from "./issue-claim.ts";
import {
  configured,
  INVALID_ID,
  MAX_SHOW_RESPONSE_BYTES,
  QUALIFIED,
  shownId,
  UNKNOWN_PREFIX,
  gone,
  storedId,
  validateCloseInput,
} from "./issue-read.ts";
import { expiredReplay, RETENTION_MS } from "./issue-receipts.ts";
import { receiptScope, type ReceiptPrincipal } from "./issue-request-id.ts";
import { checkedUpdateInput, fence } from "./issue-update.ts";
import { checkFileDeclarationBudget } from "./issue-write.ts";
import { checkReplayExpiry } from "./lease-ttl.ts";
import { NAMESPACE, requestConflict } from "./lease-command.ts";
import { requireLeaseGeneration } from "./mcp-lease.ts";
import { readMergePolicyEntry } from "./merge-policy.ts";
import { carriesToken } from "./tokens.ts";
import {
  CLAIM_REFUSALS,
  isPromoteResult,
  isResumedResult,
  RELEASE_REFUSALS,
  RENEW_REFUSALS,
  UPDATE_REFUSALS,
  COMMENT_REFUSALS,
  LINK_REFUSALS,
  CLOSE_REFUSALS,
  BLOCK_REFUSALS,
  HEAD_REFUSALS,
  MEMORY_REFUSALS,
} from "./v3-authority.ts";
import type { BlockValue } from "../../src/hosted/families.ts";
import { registryAccepts } from "./issue-list.ts";
import { invokeV3Block, listV3Blocks, showV3Block } from "./v3-block-reads.ts";
import type { NoteValue } from "../../src/hosted/families.ts";
import {
  checkSharedNote,
  NOTE_CHECK_INVALID,
  refuseUnrecorded,
  splitNoteCheck,
} from "./v3-memory-check.ts";
import {
  listV3Decisions,
  listV3Notes,
  searchV3Notes,
  showV3Decision,
  showV3Note,
} from "./v3-memory-reads.ts";
import {
  assertProofCurrent,
  buildEvidenceReceipt,
  deliveryMatches,
  evidenceReceiptId,
  prepareMergeProof,
  type EvidencePorts,
  type MergeProof,
  type Repository,
} from "./v3-evidence.ts";
import type { readMergePolicy } from "./merge-policy.ts";
import {
  blockedV3Issues,
  commentsV3,
  linksV3,
  listMcpV3Issues,
  listV3Issues,
  newestDelivery,
  readyV3Issues,
  showMcpV3Issue,
  showV3Issue,
  staleV3Issues,
} from "./v3-reads.ts";
import {
  assertExpectedRevision,
  headEffect,
  headSlotKey,
  headSlotValid,
  headWriter,
  HEAD_KIND,
  revisionOf,
  validateHeadInput,
  type HeadValue,
} from "./v3-issue-head.ts";
import { showV3IssueHead } from "./v3-issue-head-reads.ts";
import { orientMcpV3Issue } from "./v3-orient.ts";
import { assertSnapshotRev, preflightV3Project } from "./v3-preflight.ts";
import {
  type Links,
  shownLinks,
  closeEffect,
  closeHistory,
  reopenEffect,
  commentEffect,
  commentGeneration,
  linkEffect,
  depEffect,
  updateEffect,
} from "./v3-record-transitions.ts";
import {
  CLAIM_INVALID,
  COMMENT_INVALID,
  BLOCK_REGISTER_INVALID,
  BLOCK_REGISTRY_FULL,
  DECISION_PROPOSE_INVALID,
  HEAD_WRITE_INVALID,
  MEMORY_ADD_INVALID,
  MEMORY_DEVICE_LEVEL,
  MEMORY_FORGET_INVALID,
  LINK_INVALID,
  LINK_URL_INVALID,
  claimDecision,
  closeDecision,
  unclearClaimRefusal,
  CLOSE_DELIVERY_INVALID,
  CLOSE_PLAIN_INVALID,
  CLOSE_PR_INVALID,
  CLOSE_RECEIPT_INVALID,
  CLOSE_RECEIPT_REQUIRED,
  CommandRefusal,
  minted,
  RELEASE_INVALID,
  releaseDecision,
  RENEW_INVALID,
  renewDecision,
  linkDecision,
  updateDecision,
} from "./v3-refusals.ts";
import type { Seal } from "./v3-seal.ts";
import * as store from "./v3-store.ts";

type CommandOptions = {
  prefix: string;
  expiresAt: number;
  now: number;
  principal: ReceiptPrincipal;
};
export type CloseProof = Readonly<{
  proof: MergeProof;
  p1: Awaited<ReturnType<typeof readMergePolicy>>;
  repository: Repository;
}>;

type Host = api.CommandHost &
  CommandOptions & {
    commandEpoch?: (root: store.V3Image["root"]) => string;
    approvalConfig?: Readonly<Record<string, unknown>>;
    evidence?: EvidencePorts &
      Readonly<{ repository: Repository; verifierVersion?: string }>;
    closeProof?: CloseProof;
    labelOrderHeader?: string | undefined;
    fillHeldLease?: true;
    mcp?: true;
    readOnly?: boolean;
  };
type Call = Host & {
  db: SqlDatabase;
  image: store.V3Image;
  call: api.PreparedCommand;
  outcomeId: string;
};
type Effect = Pick<
  store.Frame,
  "changes" | "events" | "evidence" | "lease" | "witness"
> & {
  result: unknown;
  inbound?: LeaseRecord;
};
interface Command {
  write(state: Call): Effect;
  replay?(state: Call, result: unknown): void;
  refusalCodes?: readonly string[];
}

function updateLease(state: Call, id: string, normalize = false) {
  const { db, image, call, now } = state;
  const held = fence(call.context, id, call.op);
  const lease = store.readV3Value(db, image, "lease", held.subject);
  const decision = decideLease(lease, { ...held, mode: "held", nowMs: now });
  if (decision.ok) return lease;
  if (!normalize) throw new ForgeFailure(decision.error);
  throw new ForgeFailure({
    ...decision.error,
    code: "LEASE_STALE",
    message: `Request no longer matches the current lease on ${held.subject}`,
  });
}

function existingLinks(
  image: store.V3Image,
  prefix: string,
  dependsOn: readonly string[],
  parent: string | undefined,
): Links {
  const stored = (given: string): string => {
    try {
      const id = storedId(given, prefix, minted(image));
      if (image.load("record", `r${id.slice(5)}`) !== undefined) return id;
      throw store.fail(
        "NOT_FOUND",
        `Issue ${shownId(id, prefix)} was not found`,
      );
    } catch (error) {
      if (!(error instanceof ForgeFailure)) throw error;
      throw new CommandRefusal(error.error, { stage: "input" }, false);
    }
  };
  return {
    dependsOn: [...new Set(dependsOn.map(stored))],
    ...(parent === undefined ? {} : { parent: stored(parent) }),
  };
}

function memoryFloor(state: Call, key: "notes" | "decisions"): number {
  const stored = state.image.load("memory", key);
  if (stored === undefined) return 0;
  if (
    !isObject(stored) ||
    Object.keys(stored).sort().join() !== "floor" ||
    typeof stored.floor !== "number" ||
    !Number.isSafeInteger(stored.floor) ||
    stored.floor < 0
  )
    throw store.unavailable();
  return stored.floor;
}

const commands: Readonly<Record<string, Command>> = {
  "cloud.block-register": {
    refusalCodes: BLOCK_REFUSALS,
    write(state) {
      store.countWork(state.image, "decisions.typed");
      const blocks = hosted.records("block");
      const register = blocks.actions["cloud.block-register"];
      const manifest = register.validate(state.call.input);
      if (manifest === undefined)
        throw store.fail("INPUT_INVALID", BLOCK_REGISTER_INVALID);
      const key = register.id(manifest.id, manifest.version);
      const existing = state.image.load("block", key);
      if (existing !== undefined) {
        if (!isObject(existing) || !blocks.slotValid(key, existing))
          throw store.unavailable();
        if (existing.digest !== manifest.digest)
          throw store.fail(
            "INPUT_CONFLICT",
            `Block ${manifest.id}@${manifest.version} is already registered with a different digest; bump the version to sync a changed manifest`,
          );
        return {
          events: [{ key }],
          result: blocks.result(existing as unknown as BlockValue, "exists"),
        };
      }
      if (!registryAccepts(state.image.entries.block.size, false))
        throw store.fail("INPUT_INVALID", BLOCK_REGISTRY_FULL);
      const effect = register.effect(manifest, state.now);
      return { events: effect.events, result: effect.result };
    },
  },
  "cloud.head-write": {
    refusalCodes: HEAD_REFUSALS,
    write(state) {
      const { image, call, prefix, now } = state;
      store.countWork(image, "decisions.typed");
      if (call.context.variant !== "project")
        throw store.fail("INTERNAL", `${call.op} needs a project context`);
      const input = validateHeadInput(call.input);
      if (input === undefined)
        throw store.fail("INPUT_INVALID", HEAD_WRITE_INVALID);
      let id: string;
      try {
        id = storedId(input.id, prefix, minted(image));
      } catch (error) {
        if (
          error instanceof ForgeFailure &&
          error.error.code === "INPUT_INVALID" &&
          error.error.message === UNKNOWN_PREFIX
        )
          throw new CommandRefusal(error.error, { stage: "input" }, false);
        throw error;
      }
      const number = id.slice(5);
      if (image.load("record", `r${number}`) === undefined)
        throw gone(input.id);
      const key = headSlotKey(number);
      const stored = image.load("issuehead", key);
      if (stored !== undefined && !headSlotValid(key, stored))
        throw store.unavailable();
      const existing = stored as HeadValue | undefined;
      assertExpectedRevision(
        {
          kind: HEAD_KIND,
          key: shownId(id, prefix),
          revision: revisionOf(existing),
        },
        input.expectRevision,
        existing && { ...existing, id: shownId(existing.id, prefix) },
      );
      const effect = headEffect({
        number,
        prefix,
        expectRevision: input.expectRevision,
        fields: input.fields,
        writtenBy: headWriter(call.context.actor, call.writerSession),
        leaseGeneration: input.leaseGeneration,
        lease: store.readV3Value(state.db, image, "lease", `issue:${id}`),
        time: now,
        existing,
      });
      return { events: effect.events, result: effect.result };
    },
  },
  "memory.add": {
    refusalCodes: MEMORY_REFUSALS,
    write(state) {
      const action = hosted.records("memory").actions["memory.add"];
      store.countWork(state.image, "decisions.typed");
      const { input } = state.call;
      if (isObject(input) && input.level === "device")
        throw store.fail("INPUT_INVALID", MEMORY_DEVICE_LEVEL);
      const { note, requested, check } = splitNoteCheck(input);
      const fields = action.validate(note, state.now);
      if (requested && (fields === undefined || check === undefined))
        throw refuseUnrecorded(NOTE_CHECK_INVALID);
      if (fields === undefined)
        throw store.fail("INPUT_INVALID", MEMORY_ADD_INVALID);
      checkSharedNote(state.db, state.image, fields, check);
      const effect = action.effect({
        ...fields,
        number: memoryFloor(state, "notes") + 1,
        time: state.now,
      });
      return { events: effect.events, result: effect.result };
    },
  },
  "memory.propose-forget": {
    refusalCodes: MEMORY_REFUSALS,
    write(state) {
      const action = hosted.records("memory").actions["memory.propose-forget"];
      store.countWork(state.image, "decisions.typed");
      const input = action.validate(state.call.input);
      if (input === undefined)
        throw store.fail("INPUT_INVALID", MEMORY_FORGET_INVALID);
      const existing = state.image.load("memory", input.id);
      if (
        existing !== undefined &&
        !hosted.records("memory").slotValid(input.id, existing)
      )
        throw store.unavailable();
      const effect = action.effect({
        ...input,
        time: state.now,
        existing: existing as NoteValue | undefined,
      });
      return { events: effect.events, result: effect.result };
    },
  },
  "decision.propose": {
    refusalCodes: MEMORY_REFUSALS,
    write(state) {
      const action = hosted.records("memory").actions["decision.propose"];
      store.countWork(state.image, "decisions.typed");
      const fields = action.validate(state.call.input);
      if (fields === undefined)
        throw store.fail("INPUT_INVALID", DECISION_PROPOSE_INVALID);
      const effect = action.effect({
        ...fields,
        number: memoryFloor(state, "decisions") + 1,
        time: state.now,
      });
      return { events: effect.events, result: effect.result };
    },
  },
  "issue.comment": {
    refusalCodes: COMMENT_REFUSALS,
    write({ image, call, prefix, now }) {
      store.countWork(image, "decisions.typed");
      const checked = validateCommentInput(call.input);
      if (!checked.ok) throw store.fail("INPUT_INVALID", COMMENT_INVALID);
      const { id: given, body } = checked.value;
      const basis = { stage: "state" as const, id: given, prefix };
      let id: string;
      try {
        id = storedId(given, prefix, minted(image));
      } catch (error) {
        if (
          error instanceof ForgeFailure &&
          error.error.code === "INPUT_INVALID" &&
          error.error.message === UNKNOWN_PREFIX
        )
          throw new CommandRefusal(error.error, basis);
        throw error;
      }
      const number = id.slice(5);
      if (image.load("record", `r${number}`) === undefined)
        throw new CommandRefusal(gone(given).error, basis);
      const storedFloor = image.load("comment", `c${number}`) as
        { floor?: unknown } | undefined;
      const floor =
        typeof storedFloor?.floor === "number" ? storedFloor.floor : 0;
      const actor = "actor" in call.context ? call.context.actor : undefined;
      if (actor === undefined)
        throw store.fail("INPUT_INVALID", COMMENT_INVALID);
      const effect = commentEffect({
        generation: commentGeneration(image.load("lease", `issue:${id}`), now),
        id,
        body,
        actor,
        floor,
        time: now,
        prefix,
      });
      return { events: effect.events, result: effect.result };
    },
  },
  "issue.link": {
    refusalCodes: LINK_REFUSALS,
    write(state) {
      const { image, call, prefix, now } = state;
      store.countWork(image, "decisions.typed");
      if (validateWithSchema(LinkInput, call.input).length > 0)
        throw store.fail("INPUT_INVALID", LINK_INVALID);
      const {
        id: given,
        relation,
        url,
      } = call.input as {
        id: string;
        relation: string;
        url: string;
      };
      const urlValid = /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(url);
      const basis = {
        stage: "state" as const,
        id: given,
        prefix,
        urlValid,
      };
      let id: string;
      try {
        id = storedId(given, prefix, minted(image));
      } catch (error) {
        if (
          error instanceof ForgeFailure &&
          error.error.code === "INPUT_INVALID" &&
          error.error.message === UNKNOWN_PREFIX
        )
          throw new CommandRefusal(error.error, basis);
        throw error;
      }
      const number = id.slice(5);
      if (image.load("record", `r${number}`) === undefined)
        throw new CommandRefusal(
          store.fail("NOT_FOUND", `Issue ${given} was not found`).error,
          basis,
        );
      if (!urlValid)
        throw new CommandRefusal(
          store.fail("INPUT_INVALID", LINK_URL_INVALID).error,
          basis,
        );
      updateLease(state, id);
      const storedFloor = image.load("link", `l${number}`) as
        { floor?: unknown } | undefined;
      const floor =
        typeof storedFloor?.floor === "number" ? storedFloor.floor : 0;
      const actor = "actor" in call.context ? call.context.actor : undefined;
      if (actor === undefined) throw store.fail("INPUT_INVALID", LINK_INVALID);
      const effect = linkEffect({
        id,
        relation,
        url,
        actor,
        floor,
        time: now,
        prefix,
      });
      return { events: effect.events, result: effect.result };
    },
    replay(state) {
      const { id } = state.call.input as { id: string };
      updateLease(state, `work-${id.replace(/^.*-/, "")}`, true);
    },
  },
  "issue.close": {
    refusalCodes: CLOSE_REFUSALS,
    write(state) {
      const { image, call, now, prefix } = state;
      store.countWork(image, "decisions.typed");
      const input = call.input;
      if (call.closeRevision === "replay")
        throw store.fail(
          "INPUT_CONFLICT",
          "No accepted guarded close can be replayed",
        );
      const object = typeof input === "object" && input !== null;
      const form =
        object && "pr" in input ? ("pr" as const) : ("plain" as const);
      if (form === "plain" && object && "receipt" in input)
        throw new CommandRefusal(
          store.fail("INPUT_INVALID", CLOSE_RECEIPT_INVALID).error,
          { stage: "input" },
        );
      if (
        validateCloseInput(input).length > 0 ||
        (form === "pr" && !(input as { pr?: unknown }).pr)
      )
        throw new CommandRefusal(
          store.fail(
            "INPUT_INVALID",
            form === "pr" ? CLOSE_PR_INVALID : CLOSE_PLAIN_INVALID,
          ).error,
          { stage: "input" },
        );
      const fields = input as {
        id: string;
        reason?: string;
        withoutReceipt?: string;
      };
      const given = fields.id;
      if (!QUALIFIED.test(given))
        throw new CommandRefusal(
          store.fail("INPUT_INVALID", INVALID_ID).error,
          { stage: "input" },
        );
      const basis = { stage: "state" as const, form, id: given, prefix };
      const decided = closeDecision(image, basis);
      if ("refusal" in decided)
        throw new CommandRefusal(decided.refusal, basis, decided.recorded);
      if (form === "plain" && fields.withoutReceipt === undefined)
        throw store.fail("RECEIPT_REQUIRED", CLOSE_RECEIPT_REQUIRED);
      const lease = updateLease(
        state,
        `work-${decided.key.slice(1)}`,
        form === "pr",
      );
      if (form === "pr") {
        if ((decided.current as { status?: unknown }).status === "closed")
          throw store.fail("INPUT_CONFLICT", "Issue is already closed");
        if (
          typeof call.closeRevision === "number" &&
          decided.expectRevision !== call.closeRevision
        )
          throw store.fail(
            "REVISION_CONFLICT",
            "Issue changed after the learned revision",
          );
        const prepared = state.closeProof;
        if (prepared === undefined || state.evidence === undefined)
          throw new CommandRefusal(
            store.fail("INPUT_INVALID", CLOSE_DELIVERY_INVALID).error,
            basis,
            false,
          );
        const id = `work-${decided.key.slice(1)}`;
        assertProofCurrent(
          prepared.proof,
          newestDelivery(image, id),
          prepared.p1,
          state.evidence.mergePolicyBinding(),
        );
        const actor = "actor" in call.context ? call.context.actor : undefined;
        if (actor === undefined) throw store.fail("INTERNAL", "Invalid issue");
        const receipt = buildEvidenceReceipt(
          { ...prepared.proof, repository: prepared.repository },
          actor.id,
          state.device,
          state.evidence.verifierVersion ?? "1",
          evidenceReceiptId(prefix, id, state.outcomeId),
        );
        const effect = closeEffect(
          {
            key: decided.key,
            prefix,
            revision: decided.expectRevision + 1,
            receipt: receipt.id,
            ...(fields.reason === undefined ? {} : { reason: fields.reason }),
          },
          decided.current,
          now,
          lease,
        );
        return { ...effect, evidence: receipt };
      }
      return closeEffect(
        {
          key: decided.key,
          prefix,
          revision: decided.expectRevision + 1,
          withoutReceipt: fields.withoutReceipt!,
          ...(fields.reason === undefined ? {} : { reason: fields.reason }),
        },
        decided.current,
        now,
        lease,
      );
    },
    replay(state) {
      const { id } = state.call.input as { id: string };
      const number = id.replace(/^.*-/, "");
      updateLease(state, `work-${number}`, true);
      const current = state.image.load("record", "r" + number);
      if (isObject(current) && current.status === "open")
        throw store.fail(
          "REVISION_CONFLICT",
          "Issue was reopened after this close",
        );
    },
  },

  "issue.create": {
    write({ image, call, prefix, now }) {
      store.countWork(image, "decisions.typed");
      const number = image.recordFloor + 1;
      const id = `work-${number}`;
      const key = `r${number}`;
      const revision = 1;
      const updatedAt = new Date(now).toISOString();
      const { parent, dependsOn = [], ...fields } = checked(call.input);
      const graph = existingLinks(image, prefix, dependsOn, parent);
      const item = {
        status: "open",
        labels: [],
        createdAt: updatedAt,
        ...fields,
      };
      const value = { ...item, ...graph, id, prefix };
      checkFileDeclarationBudget(value);
      return {
        events: [{ key, revision, value }],
        changes: [{ key, value: { revision, value, updatedAt } }],
        result: {
          ...item,
          ...shownLinks(graph, prefix),
          id: shownId(id, prefix),
          revision,
          updatedAt,
        },
      };
    },
  },
  "issue.claim": {
    refusalCodes: CLAIM_REFUSALS,
    write(state) {
      const { image, call, principal, prefix, now, expiresAt } = state;
      store.countWork(image, "decisions.typed");
      const { requestId, input, context } = call;
      const { reopen, ...plain } = isObject(input) ? input : {};
      const checked = validateClaimInput(reopen === undefined ? input : plain);
      const step = store.reopenStepId(state.outcomeId);
      if (!checked.ok) throw store.fail("INPUT_INVALID", CLAIM_INVALID);
      const { id: given, ttlSeconds = DEFAULT_TTL_SECONDS } = checked.value;
      storedId(given, prefix, () => true);
      const identity = prepareReceipt(
        "command",
        principal,
        requestId,
        receiptPayload(call, state),
      );
      const basis = {
        stage: "state",
        id: given,
        prefix,
        holder: holderOf(context),
        ttlMs: ttlSeconds * 1000,
      } as const;
      const witnessed = image.entries.witness.has(identity.requestId);
      let blocked: ForgeError | undefined;
      try {
        blocked = witnessed ? undefined : unclearClaimRefusal(image, basis);
      } catch (error) {
        if (
          error instanceof ForgeFailure &&
          CLAIM_REFUSALS.includes(error.error.code)
        )
          throw new CommandRefusal(error.error, basis);
        throw error;
      }
      if (blocked) throw new CommandRefusal(blocked, basis, false);
      const decided = claimDecision(
        image,
        basis,
        now,
        expiresAt,
        witnessed,
        reopen !== undefined
          ? (source, claim, time, until) =>
              store.claimEffect(
                source,
                { ...claim, reopenStep: step },
                time,
                until,
              )
          : store.claimEffect,
      );
      if ("refusal" in decided)
        throw decided.recorded
          ? new CommandRefusal(decided.refusal, basis)
          : new ForgeFailure(decided.refusal);
      const { effect } = decided;
      const { subject } = effect.events[0]!;
      return {
        ...effect,
        witness: {
          namespace: NAMESPACE,
          id: identity.requestId,
          subject,
          generation: effect.lease.generation,
          digest: digestBytes(identity.fingerprint),
        },
      };
    },
    replay({ image, call, now, expiresAt: tokenExpiry }, result) {
      const { id, generation } = result as LeaseGrant;
      if (isObject(call.input) && "reopen" in call.input) {
        const current = image.load("record", "r" + id.replace(/^.*-/, ""));
        if (!isObject(current) || current.status !== "open")
          throw store.fail(
            "REVISION_CONFLICT",
            "The reopened issue has changed",
          );
      }
      const subject = `issue:work-${id.replace(/^.*-/, "")}`;
      const lease = image.load("lease", subject) as store.Frame["lease"];
      const decision = decideLease(lease, {
        subject,
        generation,
        holder: holderOf(call.context),
        mode: "held",
        nowMs: now,
      });
      if (!decision.ok)
        throw new ForgeFailure({
          ...decision.error,
          code: "LEASE_STALE",
          message: `Request no longer matches the current lease on ${subject}`,
        });
      checkReplayExpiry(lease!.expiresAt, tokenExpiry);
    },
  },
  "issue.renew": {
    refusalCodes: RENEW_REFUSALS,
    write({ image, call, prefix, now, expiresAt }) {
      store.countWork(image, "decisions.typed");
      const { op, input, context } = call;
      const checked = validateClaimInput(input);
      if (!checked.ok) throw store.fail("INPUT_INVALID", RENEW_INVALID);
      const { id: given, ttlSeconds = DEFAULT_TTL_SECONDS } = checked.value;
      const stored = storedId(given, prefix, () => true);
      const { subject, holder, generation } = fence(context, stored, op);
      const ttlMs = ttlSeconds * 1000;
      const basis = {
        stage: "state",
        id: given,
        prefix,
        holder,
        generation,
        ttlMs,
      } as const;
      const decided = renewDecision(
        image,
        basis,
        now,
        expiresAt,
        store.renewEffect,
      );
      if ("refusal" in decided)
        throw decided.recorded
          ? new CommandRefusal(decided.refusal, basis)
          : new ForgeFailure(decided.refusal);
      const persisted =
        image.root.activationDigest === undefined
          ? store.inboundRenewal(
              image.load("lease", subject) as store.Frame["lease"],
              { subject, holder, generation, ttlMs },
              now,
            )
          : undefined;
      if (persisted !== undefined)
        return {
          events: [],
          inbound: persisted,
          result: {
            ...(decided.effect.result as LeaseGrant),
            generation: persisted.generation,
            expiresAt: persisted.expiresAt,
          },
        };
      return decided.effect;
    },
    replay({ image, call, now, expiresAt: tokenExpiry }, result) {
      const { id, expiresAt } = result as LeaseGrant;
      const stored = `work-${id.replace(/^.*-/, "")}`;
      const held = fence(call.context, stored, "issue.renew");
      const { subject } = held;
      const lease = image.load("lease", subject) as store.Frame["lease"];
      const decision = decideLease(lease, {
        subject,
        holder: held.holder,
        generation: held.generation,
        mode: "held",
        nowMs: now,
      });
      if (decision.ok && lease) {
        checkReplayExpiry(lease.expiresAt, tokenExpiry);
        if (lease.expiresAt === expiresAt) return;
      }
      throw new ForgeFailure({
        code: "LEASE_STALE",
        message: `Request no longer matches the current lease on ${subject}`,
        retry: "reconcile_first",
        lease:
          lease === undefined
            ? { subject }
            : {
                subject,
                holder: lease.holder,
                generation: lease.generation,
                expiresAt: lease.expiresAt,
              },
      });
    },
  },
  "issue.release": {
    refusalCodes: RELEASE_REFUSALS,
    write({ image, call, prefix, now }) {
      store.countWork(image, "decisions.typed");
      const { op, input, context } = call;
      const checked = validateItemRef(input);
      if (!checked.ok) throw store.fail("INPUT_INVALID", RELEASE_INVALID);
      const { id: given } = checked.value;
      const stored = storedId(given, prefix, () => true);
      const { holder, generation } = fence(context, stored, op);
      const basis = {
        stage: "state",
        id: given,
        prefix,
        holder,
        generation,
      } as const;
      const decided = releaseDecision(image, basis, now, store.releaseEffect);
      if ("refusal" in decided)
        throw decided.recorded
          ? new CommandRefusal(decided.refusal, basis)
          : new ForgeFailure(decided.refusal);
      return decided.effect;
    },
  },
  "issue.dep": {
    refusalCodes: [],
    write(state) {
      const { image, call, prefix, now } = state;
      store.countWork(image, "decisions.typed");
      const {
        id: given,
        target,
        action,
        expectRevision,
      } = checkedDepInput(call.input);
      const basis = { stage: "state", id: given, prefix } as const;
      const exists = linkDecision(image, basis);
      if ("refusal" in exists) throw new CommandRefusal(exists.refusal, basis);
      const id = storedId(given, prefix, minted(image));
      const patch = { target: storedId(target, prefix, minted(image)), action };
      const { holder, generation } = fence(call.context, id, call.op);
      const decided = updateDecision(
        image,
        { ...basis, expectRevision, holder, generation },
        now,
      );
      if ("refusal" in decided) throw new ForgeFailure(decided.refusal);
      const { key, current, lease } = decided;
      try {
        return depEffect(
          { key, prefix, expectRevision, patch },
          current,
          now,
          lease,
          image.load,
        );
      } catch (error) {
        if (error instanceof ForgeFailure)
          throw new CommandRefusal(error.error, basis, false);
        throw error;
      }
    },
    replay(state) {
      const { id } = checkedDepInput(state.call.input);
      updateLease(state, `work-${id.replace(/^.*-/, "")}`, true);
    },
  },
  "issue.update": {
    refusalCodes: UPDATE_REFUSALS,
    write(state) {
      const { image, call, now, prefix } = state;
      store.countWork(image, "decisions.typed");
      const {
        id: given,
        expectRevision,
        ...patch
      } = checkedUpdateInput(call.input);
      const { holder, generation } = fence(
        call.context,
        storedId(given, prefix, () => true),
        call.op,
      );
      const basis = {
        stage: "state",
        id: given,
        prefix,
        expectRevision,
        holder,
        generation,
      } as const;
      const decided = updateDecision(image, basis, now);
      if ("refusal" in decided)
        throw new CommandRefusal(decided.refusal, basis);
      const { key, current, lease } = decided;
      checkFileDeclarationBudget({ ...current, ...patch });
      return updateEffect(
        { key, prefix, expectRevision, patch },
        current,
        now,
        lease,
      );
    },
    replay(state) {
      const { id } = checkedUpdateInput(state.call.input);
      updateLease(state, `work-${id.replace(/^.*-/, "")}`, true);
    },
  },
};

const reads: Readonly<
  Record<
    string,
    (
      db: SqlDatabase,
      image: store.V3Image,
      input: unknown,
      now: number,
      prefix: string,
      project: string,
      order?: readonly string[],
    ) => unknown
  >
> = {
  "lane.control": (db, image, input, _now, prefix) => {
    if (validateWithSchema(ControlInput, input).length > 0)
      throw store.fail(
        "INPUT_INVALID",
        "Expected a canonical issue id or all lanes",
      );
    const { id: given } = input as { id?: string };
    let id = given;
    if (given !== undefined && !/^work-[1-9][0-9]*$/.test(given)) {
      configured(prefix);
      id = storedId(given, prefix, minted(image));
    }
    const result = readLaneControl(
      store.readV3GlobalControl(db, image),
      id === undefined
        ? undefined
        : store.readV3Value(db, image, "control", `issue:${id}`),
      id === undefined ? {} : { id },
    );
    if (!result.ok) throw new ForgeFailure(result.error);
    return result.result;
  },
  "issue.show": showV3Issue,
  "issue.orient": orientMcpV3Issue,
  "issue.comments": commentsV3,
  "issue.links": linksV3,
  "issue.list": listV3Issues,
  "issue.ready": readyV3Issues,
  "issue.blocked": blockedV3Issues,
  "issue.stale": staleV3Issues,
  "issue.preflight": preflightV3Project,
  "memory.search": searchV3Notes,
  "cloud.memory-list": listV3Notes,
  "memory.show": showV3Note,
  "decision.list": listV3Decisions,
  "cloud.decision-show": showV3Decision,
  "cloud.block-list": listV3Blocks,
  "cloud.block-show": showV3Block,
  "cloud.block-invoke": invokeV3Block,
  "cloud.head-show": showV3IssueHead,
};

const mcpReads: typeof reads = {
  "issue.show": showMcpV3Issue,
  "issue.list": listMcpV3Issues,
  "cloud.memory-list": (db, image, input) =>
    listV3Notes(db, image, isObject(input) ? { limit: 50, ...input } : input),
  "decision.list": (db, image, input) =>
    listV3Decisions(
      db,
      image,
      isObject(input) ? { limit: 50, ...input } : input,
    ),
};

const HELD_LEASE_MCP_OPS: ReadonlySet<string> = new Set([
  "issue.close",
  "issue.release",
  "issue.update",
]);

const MAX_REPLAY_GENERATIONS = 64;

function checkGuard(
  call: api.PreparedCommand,
  host: Host,
  root: store.V3Image["root"],
) {
  const guard = call.guard;
  if (!guard) return;
  if (!host.commandEpoch)
    throw store.fail("INPUT_INVALID", "Command guards require a Home");
  if (host.commandEpoch(root) !== guard.epoch)
    throw new ForgeFailure(
      store.fail("INPUT_CONFLICT", "Home epoch changed").error,
      "guard.epoch_changed",
    );
  if (Math.max(host.now, Date.now()) >= guard.deadline)
    throw new ForgeFailure(
      store.fail("INPUT_CONFLICT", "Command deadline passed").error,
      "guard.deadline_passed",
    );
}

function receiptPayload(call: api.PreparedCommand, host: Host) {
  return {
    ...(call.guard === undefined ? {} : { guard: call.guard }),
    op: call.op,
    input: call.input,
    context: call.context,
    device: host.device,
    ...(call.op === "issue.close" && typeof call.closeRevision === "number"
      ? { closeRevision: call.closeRevision }
      : {}),
    ...(call.snapshotRev === undefined
      ? {}
      : { snapshotRev: call.snapshotRev }),
  };
}

function recordedGeneration(
  db: SqlDatabase,
  image: store.V3Image,
  text: string,
  value: Record<string, unknown>,
  input: Record<string, unknown>,
  host: Host,
): number | undefined {
  const { requestId } = value;
  if (typeof requestId !== "string" || carriesToken(requestId))
    return undefined;
  try {
    const identity = prepareReceipt("command", host.principal, requestId, null);
    const prior = store.readV3Value(db, image, "outcome", identity.requestId);
    if (!prior || host.now >= prior.outcome.retryUntil) return undefined;
    const id = storedId(String(input.id), host.prefix, minted(image));
    const lease = store.readV3Value(db, image, "lease", `issue:${id}`);
    const newest = isObject(lease) ? lease.generation : undefined;
    if (typeof newest !== "number") return undefined;
    for (
      let generation = newest;
      generation >= Math.max(1, newest - MAX_REPLAY_GENERATIONS);
      generation--
    ) {
      const candidate = api.parseCommand(
        JSON.stringify({
          ...value,
          context: {
            ...(value.context as Record<string, unknown>),
            leaseGeneration: generation,
          },
        }),
        host,
      );
      const { fingerprint } = prepareReceipt(
        "command",
        host.principal,
        requestId,
        receiptPayload(candidate, host),
      );
      if (fingerprint === prior.outcome.fingerprint) return generation;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function filledHeldLease(
  db: SqlDatabase,
  image: store.V3Image,
  text: string,
  host: Host,
): string {
  const parsed = parseUntrustedJson(text, api.LIMITS);
  if (
    !parsed.ok ||
    !isObject(parsed.value) ||
    typeof parsed.value.op !== "string" ||
    !HELD_LEASE_MCP_OPS.has(parsed.value.op)
  )
    return text;
  const context = parsed.value.context;
  requireLeaseGeneration(parsed.value.op, context);
  const input = parsed.value.input;
  if (
    !isObject(context) ||
    context.leaseGeneration !== undefined ||
    !isObject(input)
  )
    return text;
  let generation = recordedGeneration(
    db,
    image,
    text,
    parsed.value,
    input,
    host,
  );
  if (generation === undefined)
    try {
      generation = showV3Issue(
        db,
        image,
        { id: input.id },
        host.now,
        host.prefix,
      ).lease?.generation;
    } catch {
      return text;
    }
  return generation === undefined
    ? text
    : JSON.stringify({
        ...parsed.value,
        context: { ...context, leaseGeneration: generation },
      });
}

function reopenForClaim(state: Call, seal: Seal, fingerprint: string) {
  const { db, image, call, principal, now, expiresAt, prefix, outcomeId } =
    state;
  const input = call.input;
  if (!isObject(input) || typeof input.reopen !== "string")
    throw store.fail("INPUT_INVALID", CLAIM_INVALID);
  const { reopen, ...plain } = input;
  const checked = validateClaimInput(plain);
  const reason = reopen.trim();
  if (!checked.ok || !reason || [...reason].length > 65536)
    throw store.fail("INPUT_INVALID", CLAIM_INVALID);
  const { id: given } = checked.value;
  const id = storedId(given, prefix, minted(image)),
    key = "r" + id.slice(5);
  const holder = holderOf(call.context);
  const current = image.load("record", key);
  const slot = image.entries.record.get(key);
  if (!isObject(current) || !slot?.revision) throw gone(given);
  const step = store.reopenStepId(outcomeId);
  const prior = store.readV3Value(db, image, "outcome", step);
  if (prior) {
    if (prior.outcome.fingerprint !== fingerprint) throw requestConflict();
    if (current.status !== "open")
      throw store.fail("REVISION_CONFLICT", "The reopened issue has changed");
  } else {
    if (image.entries.witness.has(outcomeId))
      throw store.fail("LEASE_STALE", "The claim receipt expired");
    if (current.status !== "closed" || !slot.updatedAt)
      throw store.fail("INPUT_CONFLICT", "Only closed issues can be reopened");
    const event = {
      key,
      prefix,
      expectRevision: slot.revision,
      lastChangedAt: slot.updatedAt,
      ...closeHistory(
        current,
        store.readV3Value(db, image, "lease", "issue:" + id)?.holder,
      ),
      reason,
      actor: holder.actor,
    };
    const { events, changes, result } = reopenEffect(
      event,
      current,
      now,
      image.load,
    );
    const view = {
      ...image,
      load: (collection: Parameters<store.V3Image["load"]>[0], name: string) =>
        collection === "record" && name === key
          ? changes[0]!.value.value
          : image.load(collection, name),
    };
    commands["issue.claim"]!.write({ ...state, image: view });
    const outcome = {
      id: step,
      fingerprint,
      scope: { family: "command", ...receiptScope(principal) },
      status: "ok",
      result,
      retryUntil: expiresAt,
    };
    store.append(
      db,
      seal,
      image,
      [{ operation: "issue.reopen", time: now, events, changes, outcome }],
      (tx, live, incarnation) => {
        if (call.snapshotRev !== undefined)
          assertSnapshotRev(tx, live, incarnation, call.snapshotRev);
        stampFormat(tx, 4);
      },
    );
    store.publishV3(image);
  }
}

export function commandV3(
  db: SqlDatabase,
  seal: Seal,
  image: store.V3Image,
  text: string,
  host: Host,
) {
  const call = api.parseCommand(
    host.fillHeldLease === true ? filledHeldLease(db, image, text, host) : text,
    host,
  );
  if (call.context.variant === "leased") {
    const { actor, session } = call.context;
    if (!validateLeaseHolder({ actor, session }).ok)
      throw store.fail(
        "AUTH_FORBIDDEN",
        "This caller cannot hold a lease: its device or owner label is empty or too long",
      );
  }
  const { op, requestId, input } = call;
  const { now, expiresAt, prefix, principal } = host;
  const settled = <T>(value: T): T => JSON.parse(canonicalJson(value)) as T;
  const respond = (value: unknown, ordered = false) => {
    const result = ordered ? value : settled(value);
    const envelope = { ok: true, op, status: "OK", result, warnings: [] };
    if (
      new TextEncoder().encode(JSON.stringify(envelope)).length >
      MAX_SHOW_RESPONSE_BYTES
    )
      throw store.fail("UNAVAILABLE", "response too large");
    return Response.json(envelope);
  };
  const read =
    host.mcp === true && Object.hasOwn(mcpReads, op)
      ? mcpReads[op]
      : Object.hasOwn(reads, op)
        ? reads[op]
        : undefined;
  if (read) {
    if (call.guard)
      throw store.fail("INPUT_INVALID", "Command guards require a write");
    if (call.snapshotRev !== undefined)
      throw store.fail(
        "INPUT_INVALID",
        "snapshot_rev is only supported on write commands",
      );
    let order: string[] | undefined;
    if (op === "issue.ready" && host.labelOrderHeader !== undefined) {
      const header = host.labelOrderHeader;
      try {
        if (new TextEncoder().encode(header).length <= 4096)
          order = JSON.parse(decodeURIComponent(header)) as string[];
      } catch {
        throw store.fail("INPUT_INVALID", "Invalid label order");
      }
      if (
        !order ||
        validateWithSchema(workConfig.properties.labelOrder, order).length
      )
        throw store.fail("INPUT_INVALID", "Invalid label order");
    }
    const value = read(db, image, input, now, prefix, host.project, order);
    if (op !== "issue.links" || call.includeDeliveryPolicy !== true)
      return respond(value);
    const base = settled(value) as Record<string, unknown>;
    const env = host.approvalConfig ?? {};
    const entry = readMergePolicyEntry(env, host.project);
    if (!entry.ok) throw store.fail(entry.code, entry.reason);
    const deliveryPolicy =
      entry.repository === undefined
        ? null
        : {
            repository: `${entry.repository.owner}/${entry.repository.repo}`,
            repositoryId: entry.policy.repositoryId,
            baseBranch: entry.policy.baseBranch,
          };
    if (
      deliveryPolicy === null ||
      entry.policy.project !== host.project ||
      !isCloudDeliveryPolicy(deliveryPolicy)
    )
      throw store.fail(
        "UNAVAILABLE",
        "The admitted delivery policy is not available",
      );
    return respond({ ...base, deliveryPolicy }, true);
  }
  const replyFailure = (error: ForgeError) =>
    new ForgeFailure(
      error,
      checkedCloudRefusalReason(
        error.message === CLOSE_DELIVERY_INVALID
          ? "receipt.delivery_mismatch"
          : undefined,
        error.code,
        op,
      ),
    );
  if (host.readOnly === true)
    throw store.fail("AUTH_FORBIDDEN", "Viewer role is read-only");
  if (op === "lane.stop" || op === "lane.dispatch" || op === "lane.resume") {
    const reason = `${op}_unsupported` as const;
    throw new ForgeFailure(
      {
        code: "INPUT_INVALID",
        message: laneRefusalMessages[reason],
        retry: "never",
      },
      reason,
    );
  }
  const command = Object.hasOwn(commands, op) ? commands[op] : undefined;
  if (!command) throw store.fail("UNKNOWN_COMMAND", "No such v3 command");
  if (carriesToken(requestId))
    throw store.fail("INPUT_INVALID", "requestId must not carry a credential");
  configured(prefix);
  const {
    requestId: id,
    fingerprint,
    intent,
  } = prepareReceipt(
    "command",
    principal,
    requestId,
    receiptPayload(call, host),
  );
  const reopening =
    op === "issue.claim" && isObject(input) && "reopen" in input;
  if (reopening && host.approvalConfig?.FORGE_HOME_REOPEN !== "1")
    throw new ForgeFailure(
      { code: "INPUT_INVALID", message: REOPEN_DISABLED, retry: "never" },
      "claim.reopen_disabled",
    );
  const state = { ...host, db, image, call, outcomeId: id };
  const prior = store.readV3Value(db, image, "outcome", id);
  if (prior && (host.mcp === true || now < prior.outcome.retryUntil)) {
    const { result, retryUntil, status } = prior.outcome;
    if (now >= Math.min(retryUntil, prior.time + RETENTION_MS))
      expiredReplay(status !== "ok", intent);
    if (prior.outcome.fingerprint !== fingerprint)
      throw requestConflict(intent);
    if (status !== "ok") throw replyFailure(settled(result as ForgeError));
    if (isPromoteResult(result) || isResumedResult(result))
      throw requestConflict();
    if (host.fillHeldLease !== true || !HELD_LEASE_MCP_OPS.has(op))
      command.replay?.(state, result);
    return respond(result);
  }
  if (requestId === "resume" || requestId === "promotion")
    throw store.fail("INPUT_INVALID", "requestId is reserved");
  if (call.replayOnly) expiredReplay(false, intent);
  checkGuard(call, host, image.root);
  if (reopening && call.guard)
    throw store.fail("INPUT_INVALID", "Guarded claims cannot reopen issues");
  if (reopening) reopenForClaim(state, seal, fingerprint);
  if (op === "issue.close") checkCloseCancellation(host);
  let effect: Effect;
  let refusal: CommandRefusal | undefined;
  try {
    effect = command.write(state);
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    if (error instanceof CommandRefusal && !error.recorded)
      throw replyFailure(error.error);
    const codes = command.refusalCodes ?? ["INPUT_INVALID"];
    if (!codes.includes(error.error.code)) throw error;
    refusal =
      error instanceof CommandRefusal
        ? error
        : new CommandRefusal(error.error, { stage: "input" });
    effect = { events: [], result: error.error };
  }
  if (call.dryRun) {
    if (refusal) throw replyFailure(refusal.error);
    return respond(effect.result);
  }
  const { result, inbound, ...changes } = effect;
  if (inbound !== undefined) return respond(result);
  const scope = { family: "command", ...receiptScope(principal) };
  const outcome = {
    id,
    fingerprint,
    scope,
    status: refusal?.error.code ?? "ok",
    result,
    retryUntil: expiresAt,
  };
  store.append(
    db,
    seal,
    image,
    [
      {
        operation: op,
        time: now,
        ...changes,
        outcome,
        ...(refusal && { basis: refusal.basis }),
      },
    ],
    (txDb, txImage, incarnation, root) => {
      checkGuard(call, host, root);
      if (call.snapshotRev !== undefined)
        assertSnapshotRev(txDb, txImage, incarnation, call.snapshotRev);
      if (op === "issue.dep" && !refusal) stampFormat(txDb, 3);
    },
  );
  store.publishV3(image);
  if (refusal) throw replyFailure(settled(refusal.error));
  return respond(result);
}

function checkCloseCancellation(host: Host) {
  if (host.evidence?.signal.aborted)
    throw store.fail("UNAVAILABLE", "Issue close was cancelled before commit.");
}

export async function prepareCloseProof(
  db: SqlDatabase,
  image: store.V3Image,
  text: string,
  host: Host,
): Promise<CloseProof | undefined> {
  const ports = host.evidence;
  if (ports === undefined) return undefined;
  let call: api.PreparedCommand;
  try {
    call = api.parseCommand(text, host);
  } catch {
    return undefined;
  }
  if (
    call.op !== "issue.close" ||
    call.closeRevision === "replay" ||
    carriesToken(call.requestId)
  )
    return undefined;
  const input = call.input;
  if (typeof input !== "object" || input === null || !("pr" in input))
    return undefined;
  if (validateCloseInput(input).length > 0 || !(input as { pr?: unknown }).pr)
    return undefined;
  const fields = input as { id: string; pr: number };
  if (!QUALIFIED.test(fields.id)) return undefined;
  const { requestId: outcomeId } = prepareReceipt(
    "command",
    host.principal,
    call.requestId,
    receiptPayload(call, host),
  );
  if (store.readV3Value(db, image, "outcome", outcomeId) !== undefined)
    return undefined;
  checkGuard(call, host, image.root);
  let id: string;
  try {
    id = storedId(fields.id, host.prefix, minted(image));
  } catch {
    return undefined;
  }
  const key = `r${id.slice(5)}`;
  const current = image.load("record", key);
  const revision = image.entries.record.get(key)?.revision;
  if (
    !isObject(current) ||
    current.status === "closed" ||
    revision === undefined ||
    (typeof call.closeRevision === "number" && revision !== call.closeRevision)
  )
    return undefined;
  try {
    const held = fence(call.context, id, call.op);
    const lease = store.readV3Value(db, image, "lease", held.subject);
    if (!decideLease(lease, { ...held, mode: "held", nowMs: host.now }).ok)
      return undefined;
  } catch {
    return undefined;
  }
  const link = newestDelivery(image, id);
  const binding = ports.mergePolicyBinding();
  const p0 = await ports.mergePolicy();
  if (!p0.ok || !ports.repository.owner || !ports.repository.repo)
    throw store.fail(
      p0.ok ? "UNAVAILABLE" : p0.code,
      p0.ok ? "Server merge policy is missing or invalid" : p0.reason,
    );
  if (!deliveryMatches(link, ports.repository, fields.pr)) return undefined;
  try {
    const proof = await prepareMergeProof({
      id,
      pr: fields.pr,
      link,
      repository: ports.repository,
      ports: {
        ...ports,
        mergePolicy: () => Promise.resolve(p0),
        mergePolicyBinding: () => binding,
      },
    });
    const p1 = await ports.mergePolicy();
    return { proof, p1, repository: ports.repository };
  } catch (error) {
    checkCloseCancellation(host);
    throw error;
  }
}
