import { hosted } from "./hosted-registration.ts";
import { readLaneControl } from "../../src/blocks/work/lane-control.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import { checkLeaseRecord } from "../../src/core/state/index.ts";
import type { ForgeError, LeaseRecord } from "../../src/generated/types.ts";
import * as validators from "../../src/generated/validators.ts";
import { NAMESPACE, REFUSALS } from "./lease-command.ts";
import { decodeEvidence, evidenceEligible } from "./v3-evidence.ts";
import {
  decisionOutcomeValid,
  forgetOutcomeValid,
  memorySlotValid,
  noteOutcomeValid,
} from "./v3-memory.ts";

import { headOutcomeValid, headSlotValid } from "./v3-issue-head.ts";

export const isDigest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
export const PROMOTE_OPERATION = "restore.promote";
export const RESUME_OPERATION = "lane.resume";
export const isNat = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const keysOf = (value: Record<string, unknown>) =>
  Object.keys(value).sort().join();
const OUTCOME_KEYS = "fingerprint,id,retryUntil,scope,status";
const REFUSAL_KEYS = "fingerprint,id,result,retryUntil,scope,status";
const ARCHIVED_KEYS = "fingerprint,id,resultDigest,retryUntil,scope,status";
const WITNESS_KEYS = "digest,generation,id,namespace,subject";
const OPERATIONS = ["lease.claim", "lease.renew", "lease.release"];
export const CLAIM_REFUSALS = [
  "INPUT_INVALID",
  "NOT_FOUND",
  "INPUT_CONFLICT",
  "CLAIM_BLOCKED",
  "LEASE_HELD",
];
export const UPDATE_REFUSALS = REFUSALS.filter(
  (code) => code !== "LEASE_HELD",
).concat("NOT_FOUND", "REVISION_CONFLICT");
export const COMMENT_REFUSALS = ["INPUT_INVALID", "NOT_FOUND"];
export const LINK_REFUSALS = ["INPUT_INVALID", "NOT_FOUND"];
export const CLOSE_REFUSALS = ["INPUT_INVALID", "NOT_FOUND"];
export const MEMORY_REFUSALS = ["INPUT_INVALID"];
export const BLOCK_REFUSALS = ["INPUT_INVALID"];
export const HEAD_REFUSALS = ["INPUT_INVALID"];
export const RENEW_REFUSALS = REFUSALS.filter(
  (code) => code !== "LEASE_HELD",
).concat("NOT_FOUND");
export const RELEASE_REFUSALS = RENEW_REFUSALS;

export const trackerValid = (result: unknown) =>
  validators.validateTrackerItem(result).ok;

const APPLY_REFUSALS = ["INPUT_INVALID", "INPUT_CONFLICT"];
function applyOutcomeValid(result: unknown) {
  if (
    !isObject(result) ||
    !["applied,items", "applied,head,items"].includes(keysOf(result)) ||
    ("head" in result && (!isNat(result.head) || !result.head)) ||
    !Array.isArray(result.items) ||
    result.applied !== result.items.length ||
    !result.items.length ||
    result.items.length > 100
  )
    return false;
  const seen = new Set<string>();
  for (const item of result.items) {
    if (
      !isObject(item) ||
      keysOf(item) !== "digest,key,revision" ||
      typeof item.key !== "string" ||
      !/^r[1-9]\d*$/.test(item.key) ||
      !isNat(Number(item.key.slice(1))) ||
      seen.has(item.key) ||
      !isNat(item.revision) ||
      !item.revision ||
      (item.digest !== null && !isDigest(item.digest))
    )
      return false;
    seen.add(item.key);
  }
  return true;
}

function linkOutcomeValid(result: unknown): boolean {
  if (!validators.validateStateRecord(result).ok || !isObject(result))
    return false;
  const match =
    typeof result.key === "string"
      ? /^link:work-([1-9]\d*):([1-9]\d*)$/.exec(result.key)
      : null;
  if (
    match === null ||
    result.namespace !== "forge/work" ||
    result.revision !== 1 ||
    !isNat(Number(match[1])) ||
    !isNat(Number(match[2])) ||
    !isObject(result.value) ||
    keysOf(result.value) !== "id,relation,url"
  )
    return false;
  const { id, relation, url } = result.value;
  return (
    id === `work-${match[1]}` &&
    typeof relation === "string" &&
    /^[a-z][a-z0-9-]{0,49}$/.test(relation) &&
    typeof url === "string" &&
    [...url].length > 0 &&
    [...url].length <= 2000 &&
    /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(url)
  );
}

function validLease(lease: unknown): boolean {
  try {
    checkLeaseRecord(lease as LeaseRecord);
    return true;
  } catch {
    return false;
  }
}

function refusalCode(result: unknown, codes = REFUSALS): unknown {
  return validators.validateForgeError(result).ok &&
    codes.includes((result as ForgeError).code)
    ? (result as ForgeError).code
    : undefined;
}

function fingerprintTied(
  operation: unknown,
  lease: unknown,
  outcome: Record<string, unknown>,
): boolean {
  try {
    const input: unknown = JSON.parse(String(outcome.fingerprint));
    if (
      operation === PROMOTE_OPERATION ||
      operation === RESUME_OPERATION ||
      String(operation).startsWith("issue.") ||
      String(operation).startsWith("memory.") ||
      String(operation).startsWith("decision.") ||
      String(operation).startsWith("cloud.block-") ||
      String(operation).startsWith("cloud.head-")
    ) {
      if (!isObject(input) || !isObject(outcome.scope)) return false;
      const { family: _family, ...scope } = outcome.scope;
      return (
        isDigest(input.input) &&
        canonicalJson({ scope, input: input.input }) === outcome.fingerprint
      );
    }
    return (
      isObject(input) &&
      canonicalJson(input) === outcome.fingerprint &&
      operation === `lease.${String(input.route)}` &&
      canonicalJson({ family: "lease", ...Object(input.scope) }) ===
        canonicalJson(outcome.scope) &&
      (!isObject(lease) ||
        (input.subject === lease.subject &&
          canonicalJson(input.holder) === canonicalJson(lease.holder) &&
          input.generation ===
            (operation === "lease.claim" ? null : lease.generation)))
    );
  } catch {
    return false;
  }
}

function outcomeFault(
  outcome: unknown,
  typed?: boolean,
  replay = false,
  grant = false,
  restore?: boolean | "resume",
  op?: string,
) {
  if (!isObject(outcome) || !isObject(outcome.scope)) return "outcome shape";
  const { scope, result } = outcome;
  const command = typed ?? scope.family === "command";
  const codes =
    op === "issue.apply"
      ? APPLY_REFUSALS
      : !command
        ? REFUSALS
        : op === "issue.renew"
          ? RENEW_REFUSALS
          : op === "issue.release"
            ? RELEASE_REFUSALS
            : op === "issue.comment"
              ? COMMENT_REFUSALS
              : op === "issue.link"
                ? LINK_REFUSALS
                : op === "issue.close"
                  ? CLOSE_REFUSALS
                  : op === "memory.add" ||
                      op === "memory.propose-forget" ||
                      op === "decision.propose"
                    ? MEMORY_REFUSALS
                    : op === "cloud.block-register"
                      ? BLOCK_REFUSALS
                      : op === "cloud.head-write"
                        ? HEAD_REFUSALS
                        : grant
                          ? CLAIM_REFUSALS
                          : UPDATE_REFUSALS;
  const archived = replay && (command || outcome.status !== "ok");
  const liveKeys = result === undefined ? OUTCOME_KEYS : REFUSAL_KEYS;
  if (
    keysOf(outcome) !== (archived ? ARCHIVED_KEYS : liveKeys) ||
    (archived &&
      (!isDigest(outcome.resultDigest) ||
        typeof outcome.status !== "string")) ||
    typeof outcome.id !== "string" ||
    outcome.id.length === 0 ||
    typeof outcome.fingerprint !== "string" ||
    outcome.fingerprint.length === 0 ||
    !isNat(outcome.retryUntil)
  )
    return "outcome fields";
  if (
    keysOf(scope) !== "family,principal,version" ||
    scope.family !== (command ? "command" : "lease") ||
    scope.version !== 2 ||
    !isDigest(scope.principal)
  )
    return "outcome scope";
  if (
    command &&
    (!/^c2:[a-f0-9]{64}$/.test(outcome.id) ||
      typeof outcome.status !== "string" ||
      (outcome.status !== "ok" && !codes.includes(outcome.status)))
  )
    return "command outcome";
  if (archived) return undefined;
  if (restore)
    return restore === true
      ? isPromoteResult(result)
        ? undefined
        : "promote result"
      : isResumedResult(result)
        ? undefined
        : "resume result";
  if (command && outcome.status === "ok") {
    if (op === "issue.apply")
      return applyOutcomeValid(result) ? undefined : "command result";
    if (op === "issue.release")
      return validators.validateItemRef(result).ok
        ? undefined
        : "command result";
    if (grant)
      return validators.validateLeaseGrant(result).ok
        ? undefined
        : "command result";
    if (op === "issue.comment")
      return validators.validateCommentOutput(result).ok
        ? undefined
        : "command result";
    if (op === "issue.link")
      return validators.validateStateRecord(result).ok
        ? undefined
        : "command result";
    if (op === "memory.add")
      return noteOutcomeValid(result) ? undefined : "command result";
    if (op === "memory.propose-forget")
      return forgetOutcomeValid(result) ? undefined : "command result";
    if (op === "decision.propose")
      return decisionOutcomeValid(result) ? undefined : "command result";
    const check = hosted.outcomeCheck(op);
    if (check) return check(result) ? undefined : "command result";
    if (op === "cloud.head-write")
      return headOutcomeValid(result) ? undefined : "command result";
    return validators.validateTrackerItem(result).ok ||
      validators.validateCommentOutput(result).ok
      ? undefined
      : "command result";
  }
  const status = result === undefined ? "ok" : refusalCode(result, codes);
  return status !== undefined && outcome.status === status
    ? undefined
    : "outcome status";
}

export function isPromoteResult(
  result: unknown,
): result is { sequence: number; state: "promoted"; stopped: true } {
  return (
    isObject(result) &&
    keysOf(result) === "sequence,state,stopped" &&
    result.state === "promoted" &&
    result.stopped === true &&
    isNat(result.sequence) &&
    result.sequence > 0
  );
}

export function isResumedResult(
  result: unknown,
): result is { sequence: number; state: "resumed"; stopped: false } {
  return (
    isObject(result) &&
    keysOf(result) === "sequence,state,stopped" &&
    result.state === "resumed" &&
    result.stopped === false &&
    isNat(result.sequence) &&
    result.sequence > 0
  );
}

function restoreOutcome(
  operation: typeof PROMOTE_OPERATION | typeof RESUME_OPERATION,
  outcome: unknown,
  time: number,
  archivedResult: (sequence: number | undefined) => unknown,
  validResult: (result: unknown) => boolean,
  sequence?: number,
  archived = false,
) {
  if (
    !isObject(outcome) ||
    outcome.status !== "ok" ||
    outcomeFault(
      outcome,
      true,
      archived,
      false,
      operation === RESUME_OPERATION ? "resume" : true,
    ) !== undefined ||
    Number(outcome.retryUntil) <= time ||
    !fingerprintTied(operation, undefined, outcome)
  )
    return undefined;
  const { resultDigest, ...rest } = outcome;
  const result = archived ? archivedResult(sequence) : rest.result;
  const covered =
    result === undefined || !isNat((result as { sequence: number }).sequence)
      ? undefined
      : (result as { sequence: number }).sequence;
  if (
    !validResult(result) ||
    (sequence !== undefined && sequence !== covered) ||
    (archived && (result === undefined || digestValue(result) !== resultDigest))
  )
    return undefined;
  return { ...rest, id: String(outcome.id), result };
}

export function promoteOutcome(
  outcome: unknown,
  time: number,
  sequence?: number,
  archived = false,
) {
  return restoreOutcome(
    PROMOTE_OPERATION,
    outcome,
    time,
    (covered) => ({ state: "promoted", stopped: true, sequence: covered }),
    isPromoteResult,
    sequence,
    archived,
  );
}

export function resumeOutcome(
  outcome: unknown,
  time: number,
  sequence?: number,
  archived = false,
) {
  return restoreOutcome(
    RESUME_OPERATION,
    outcome,
    time,
    (covered) => ({ state: "resumed", stopped: false, sequence: covered }),
    isResumedResult,
    sequence,
    archived,
  );
}

function witnessMatches(
  witness: unknown,
  lease: unknown,
  id: unknown,
): witness is Record<string, unknown> {
  return (
    isObject(witness) &&
    isObject(lease) &&
    keysOf(witness) === WITNESS_KEYS &&
    witness.namespace === NAMESPACE &&
    witness.id === id &&
    witness.subject === lease.subject &&
    witness.generation === lease.generation &&
    isDigest(witness.digest)
  );
}

function controlSlotValid(key: string, value: Record<string, unknown>) {
  const valid =
    key === "global"
      ? readLaneControl(value, undefined).ok
      : key.startsWith("issue:") &&
        readLaneControl(
          {
            version: 1,
            incarnation: value.incarnation,
            epoch: value.epoch,
            resumeAllEpoch: 0,
            stopAll: null,
          },
          value,
          { id: key.slice("issue:".length) },
        ).ok;
  return valid && Buffer.byteLength(canonicalJson(value)) <= 1_024;
}

export function commentSlotValid(key: string, value: Record<string, unknown>) {
  const floor = /^c([1-9]\d*)$/.exec(key);
  if (floor !== null)
    return (
      keysOf(value) === "floor" &&
      isNat(value.floor) &&
      value.floor > 0 &&
      isNat(Number(floor[1]))
    );
  const comment = /^c([1-9]\d*)\.([1-9]\d*)$/.exec(key);
  if (
    comment === null ||
    !isNat(Number(comment[1])) ||
    !isNat(Number(comment[2]))
  )
    return false;
  const keys = keysOf(value);
  return (
    (keys === "body,id,updatedAt" || keys === "body,id,updatedAt,updatedBy") &&
    value.id === `work-${comment[1]}` &&
    typeof value.body === "string" &&
    [...value.body].length > 0 &&
    [...value.body].length <= 65_536 &&
    validators.validateTimestamp(value.updatedAt).ok &&
    (value.updatedBy === undefined ||
      validators.validateActor(value.updatedBy).ok)
  );
}

export function linkSlotValid(key: string, value: Record<string, unknown>) {
  const floor = /^l([1-9]\d*)$/.exec(key);
  if (floor !== null)
    return (
      keysOf(value) === "floor" &&
      isNat(value.floor) &&
      value.floor > 0 &&
      isNat(Number(floor[1]))
    );
  const link = /^l([1-9]\d*)\.([1-9]\d*)$/.exec(key);
  if (link === null || !isNat(Number(link[1])) || !isNat(Number(link[2])))
    return false;
  const keys = keysOf(value);
  return (
    (keys === "id,relation,updatedAt,updatedBy,url" ||
      keys === "id,relation,updatedAt,url") &&
    value.id === `work-${link[1]}` &&
    typeof value.relation === "string" &&
    /^[a-z][a-z0-9-]{0,49}$/.test(value.relation) &&
    typeof value.url === "string" &&
    [...value.url].length > 0 &&
    [...value.url].length <= 2000 &&
    /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(value.url) &&
    validators.validateTimestamp(value.updatedAt).ok &&
    (value.updatedBy === undefined ||
      validators.validateActor(value.updatedBy).ok)
  );
}

export function evidenceSlotValid(key: string, value: Record<string, unknown>) {
  if (!/^work-[1-9]\d*$/.test(key)) return false;
  try {
    const decoded = decodeEvidence(canonicalJson(value));
    return (
      evidenceEligible(decoded) &&
      canonicalJson(decoded) === canonicalJson(value) &&
      decoded.candidate.binding.issueId === key
    );
  } catch {
    return false;
  }
}

export function sealedAuthorityValid(
  collection:
    | "block"
    | "control"
    | "comment"
    | "evidence"
    | "issuehead"
    | "lease"
    | "link"
    | "memory"
    | "outcome"
    | "witness",
  key: string,
  value: unknown,
): boolean {
  if (!isObject(value)) return false;
  if (collection === "control") return controlSlotValid(key, value);
  if (collection === "comment") return commentSlotValid(key, value);
  if (collection === "evidence") return evidenceSlotValid(key, value);
  if (collection === "link") return linkSlotValid(key, value);
  if (collection === "memory") return memorySlotValid(key, value);
  if (collection === "block")
    return hosted.records("block").slotValid(key, value);
  if (collection === "issuehead") return headSlotValid(key, value);
  if (collection === "lease") return value.subject === key && validLease(value);
  const { lease, outcome, time, witness } = value;
  if (collection === "witness")
    return (
      isObject(lease) &&
      lease.releasedAt === undefined &&
      validLease(lease) &&
      witnessMatches(witness, lease, key)
    );
  if (!isNat(time) || !isObject(outcome) || outcome.id !== key) return false;
  if (isPromoteResult(outcome.result))
    return (
      keysOf(value) === "outcome,time" &&
      promoteOutcome(outcome, time) !== undefined
    );
  if (isResumedResult(outcome.result))
    return (
      keysOf(value) === "outcome,time" &&
      resumeOutcome(outcome, time) !== undefined
    );
  const released = isObject(lease) && lease.releasedAt !== undefined;
  const operation =
    outcome.status === "ok" && applyOutcomeValid(outcome.result)
      ? "issue.apply"
      : released
        ? "issue.release"
        : outcome.status === "ok" && linkOutcomeValid(outcome.result)
          ? "issue.link"
          : outcome.status === "ok" && noteOutcomeValid(outcome.result)
            ? "memory.add"
            : outcome.status === "ok" && forgetOutcomeValid(outcome.result)
              ? "memory.propose-forget"
              : outcome.status === "ok" && decisionOutcomeValid(outcome.result)
                ? "decision.propose"
                : outcome.status === "ok"
                  ? (hosted.outcomeOperation(outcome.result) ??
                    (headOutcomeValid(outcome.result)
                      ? "cloud.head-write"
                      : undefined))
                  : undefined;
  const grant =
    (lease !== undefined && !released) ||
    (typeof outcome.status === "string" &&
      CLAIM_REFUSALS.includes(outcome.status));
  return (
    outcomeFault(outcome, undefined, false, grant, false, operation) ===
      undefined &&
    (outcome.status === "ok" && (lease !== undefined || !("result" in outcome))
      ? validLease(lease)
      : lease === undefined)
  );
}

export function authorityFault(
  {
    operation,
    lease,
    outcome,
    witness,
    basis,
    evidence,
  }: Readonly<Record<string, unknown>>,
  replay = false,
): string | undefined {
  if (
    evidence !== undefined &&
    (operation !== "issue.close" ||
      !isObject(outcome) ||
      outcome.status !== "ok")
  )
    return "evidence";
  if (lease !== undefined && !validLease(lease)) return "lease";
  if (
    isObject(lease) &&
    (lease.releasedAt !== undefined) !==
      (operation === "lease.release" || operation === "issue.release")
  )
    return "lease release marker";
  const create = operation === "issue.create";
  const claim = operation === "issue.claim";
  const renew = operation === "issue.renew";
  const release = operation === "issue.release";
  const command =
    create ||
    operation === "issue.apply" ||
    operation === "issue.dep" ||
    operation === "issue.reopen" ||
    operation === "issue.update" ||
    operation === "issue.comment" ||
    operation === "issue.link" ||
    operation === "issue.close" ||
    operation === "memory.add" ||
    operation === "memory.propose-forget" ||
    operation === "decision.propose" ||
    operation === "cloud.block-register" ||
    operation === "cloud.head-write" ||
    claim ||
    renew ||
    release;
  const outcomeError =
    outcome === undefined
      ? undefined
      : outcomeFault(
          outcome,
          command,
          replay,
          claim || renew,
          false,
          typeof operation === "string" ? operation : undefined,
        );
  if (outcomeError !== undefined) return outcomeError;
  const refusal = command && isObject(outcome) && outcome.status !== "ok";
  if ((basis !== undefined) !== refusal) return "basis";
  if (command && !claim && !renew && !release)
    return lease === undefined &&
      witness === undefined &&
      isObject(outcome) &&
      (!create || ["ok", "INPUT_INVALID"].includes(String(outcome.status))) &&
      (operation !== "issue.comment" ||
        COMMENT_REFUSALS.concat("ok").includes(String(outcome.status))) &&
      (operation !== "issue.link" ||
        LINK_REFUSALS.concat("ok").includes(String(outcome.status))) &&
      (operation !== "issue.close" ||
        CLOSE_REFUSALS.concat("ok").includes(String(outcome.status))) &&
      fingerprintTied(operation, lease, outcome)
      ? undefined
      : "command frame";
  if (
    (outcome !== undefined) !==
    (claim || renew || release || OPERATIONS.includes(String(operation)))
  )
    return "outcome operation";
  if (isObject(outcome)) {
    if (!fingerprintTied(operation, lease, outcome))
      return "outcome fingerprint";
    if (
      !(claim || renew || release) &&
      !["ok", "INPUT_INVALID"].includes(String(outcome.status)) &&
      (outcome.status === "LEASE_HELD") !== (operation === "lease.claim")
    )
      return "outcome route";
  }
  if ((lease !== undefined) !== (isObject(outcome) && outcome.status === "ok"))
    return "lease and ok outcome pairing";
  if (
    (witness !== undefined) !==
    ((claim || operation === "lease.claim") && lease !== undefined)
  )
    return "witness";
  if (
    witness !== undefined &&
    !(
      isObject(outcome) &&
      witnessMatches(witness, lease, outcome.id) &&
      witness.digest === digestBytes(String(outcome.fingerprint))
    )
  )
    return "witness";
  return undefined;
}
