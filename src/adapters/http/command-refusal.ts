import type { Blocker, RefusalDetails } from "../../ports/cloud-http.ts";
// The checked details of a refused typed command. Only a lease, a blocker list or one repair template
// is kept, each closed and checked as a whole; the server's words and every other field are dropped.
import {
  validateItemId,
  validateLeaseHolder,
  validateLeaseRecord,
} from "../../generated/validators.ts";
import { redactDiagnosticPaths } from "../../contract/rooted-paths.ts";
import { NO_DRY_RUN } from "../../contract/failure.ts";
import type { LeaseConflict } from "../../generated/types.ts";
import { storageDetailsOf } from "./storage-refusal.ts";

const QUALIFIED = /^([a-z0-9]+(?:-[a-z0-9]+)*)-(\d+)$/i;
const DEVICE_TOKEN = /fct_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}/;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const repairFor = (shown: string) =>
  `forge attempt select ${shown} --attempt <attempt-id> --reason "<why>"; or forge attempt select ${shown} --none --reason "<why>"`;

/** Conflict details the server named: just the subject, or a full lease for that subject. */
export function conflictOf(
  value: unknown,
  subject: string,
  command = false,
  full = false,
): LeaseConflict | undefined {
  const found = record(value);
  if (found?.subject !== subject) return undefined;
  if (Object.keys(found).length === 1) return full ? undefined : { subject };
  const checked = validateLeaseRecord(found);
  if (!checked.ok || checked.value.releasedAt !== undefined) return undefined;
  if (command && !Number.isSafeInteger(checked.value.generation))
    return undefined;
  const { holder, generation, expiresAt } = checked.value;
  return { subject, holder, generation, expiresAt };
}

function blockersOf(value: unknown): readonly Blocker[] | undefined {
  const observed = record(value);
  const list = observed?.blockers;
  if (Object.keys(observed ?? {}).length !== 1) return undefined;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const edges: Blocker[] = [];
  for (const item of list) {
    const edge = record(item);
    const id = edge?.id;
    if (edge === undefined || typeof id !== "string") return undefined;
    if (!validateItemId(id).ok || !QUALIFIED.test(id)) return undefined;
    if (Object.keys(edge).length === 1) {
      edges.push({ id });
      continue;
    }
    const holder = validateLeaseHolder(edge.holder);
    if (!holder.ok || edge.holderUnverified !== true) return undefined;
    if (Object.keys(edge).length !== 3) return undefined;
    edges.push({ id, holder: holder.value, holderUnverified: true });
  }
  return edges;
}

function unclearOf(value: unknown): boolean {
  const observed = record(value);
  const list = observed?.unclear;
  return (
    Object.keys(observed ?? {})
      .sort()
      .join() === "headRevision,unclear" &&
    Number.isSafeInteger(observed?.headRevision) &&
    Number(observed?.headRevision) >= 1 &&
    Array.isArray(list) &&
    list.length > 0 &&
    list.every((question) => typeof question === "string" && question !== "")
  );
}

/** The one competing-close repair, rebuilt locally from its shown id, whose number is the requested one. */
function closeRepair(value: unknown, suffix: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const shown = /^forge attempt select (\S+) /.exec(value)?.[1];
  // A valid ItemId keeps the whole repair, about 540 characters at most, far under ForgeError's 2,000.
  return shown !== undefined &&
    validateItemId(shown).ok &&
    QUALIFIED.exec(shown)?.[2] === suffix &&
    value === repairFor(shown)
    ? repairFor(shown)
    : undefined;
}

/** Every string at any depth: each property name as well as each value. */
function* strings(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (typeof value === "object" && value !== null)
    for (const [key, child] of Object.entries(value)) {
      yield key;
      yield* strings(child);
    }
}
/** True when any string at any depth, property names included, holds the presented token. */
export const carriesToken = (value: unknown, token: string): boolean =>
  [...strings(value)].some((text) => text.includes(token));
/** No admitted string holds the presented token, any device token, a control character or a format character (bidi overrides, zero-width). */
const clean = (details: RefusalDetails, token: string) =>
  !carriesToken(details, token) &&
  [...strings(details)].every(
    (text) => !DEVICE_TOKEN.test(text) && !/[\p{Cc}\p{Cf}]/u.test(text),
  );

export function storageFields(
  error: Record<string, unknown>,
  token: string,
): RefusalDetails {
  const storage = storageDetailsOf(error.observed);
  const message = error.message;
  return {
    ...(storage ? { storage } : {}),
    ...(typeof message === "string" &&
    message.trim() &&
    message.length <= 2000 &&
    redactDiagnosticPaths(message) === message &&
    clean({ storageMessage: message }, token)
      ? { storageMessage: message }
      : {}),
  };
}

const NOTE_IDS = "note-\\d{1,9}(?:, note-\\d{1,9})*";
const NOTE_REFUSALS = [
  "input must be \\{ [A-Za-z?, ]+ \\} with a valid note[A-Za-z0-9 ;()]*",
  "Note note-\\d{1,9} says the same thing\\. Nothing was saved\\.",
  `Notes ${NOTE_IDS} cover the same topic\\. Pass coexistsWith to keep both, with a nonblank single-line reason\\.`,
  `Notes ${NOTE_IDS} in coexistsWith do not exist in this project\\. Nothing was saved\\.`,
  `\\d+ notes cover the same topic, including ${NOTE_IDS}\\. A new note can be kept beside at most \\d+, so reword it\\. Nothing was saved\\.`,
].map((shape) => new RegExp(`^${shape}$`));

/** The details this code carries for this call, or undefined when what the server sent is not usable. */
export function refusalDetails(
  code: string,
  call: { readonly op: string; readonly input: unknown },
  error: Record<string, unknown>,
  token: string,
): RefusalDetails | undefined {
  const id = record(call.input)?.id;
  const suffix = typeof id === "string" ? QUALIFIED.exec(id)?.[2] : undefined;
  let details: RefusalDetails = {};
  if (code === "APPROVAL_REQUIRED") {
    const keys = Object.keys(error).sort().join();
    const disposition = record(error.disposition);
    if (
      call.op !== "lane.resume" ||
      (keys !== "code,message,retry" &&
        (keys !== "code,disposition,message,retry" ||
          disposition?.retry !== "unsafe" ||
          Object.keys(disposition).length !== 1)) ||
      typeof error.message !== "string" ||
      error.message.length === 0 ||
      error.message.length > 2000 ||
      error.retry !== "never"
    )
      return undefined;
  } else if (
    code === "RECEIPT_INVALID" ||
    code === "RECEIPT_HEAD_MISMATCH" ||
    code === "PR_NOT_MERGED"
  ) {
    if (call.op !== "issue.close") return undefined;
  } else if (code === "STORAGE_LIMIT_EXCEEDED") {
    details = storageFields(error, token);
  } else if (code.startsWith("LEASE_")) {
    if (suffix === undefined) return undefined;
    const lease = conflictOf(
      error.lease,
      `issue:work-${suffix}`,
      true,
      code === "LEASE_HELD",
    );
    if (lease === undefined) return undefined;
    details = { lease };
  } else if (code === "CLAIM_BLOCKED" && call.op === "issue.claim") {
    const blockers = blockersOf(error.observed);
    if (blockers !== undefined) details = { observed: { blockers } };
    else if (!unclearOf(error.observed)) return undefined;
  } else if (code === "INPUT_INVALID" && call.op === "memory.add") {
    const { message } = error;
    if (
      typeof message === "string" &&
      message.length <= 2000 &&
      NOTE_REFUSALS.some((shape) => shape.test(message))
    )
      details = { noteMessage: message };
  } else if (
    code === "UNAVAILABLE" &&
    call.op === "memory.add" &&
    error.message === NO_DRY_RUN
  ) {
    details = { noteMessage: NO_DRY_RUN };
  } else if (code === "INPUT_CONFLICT" && call.op === "issue.close") {
    const repair =
      suffix === undefined ? undefined : closeRepair(error.repair, suffix);
    if (repair !== undefined) details = { repair };
  }
  return clean(details, token) ? details : undefined;
}
