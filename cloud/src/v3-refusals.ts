import { hosted } from "./hosted-registration.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { decideLease } from "../../src/contract/lease.ts";
import {
  canonicalJson,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { ForgeError, LeaseHolder } from "../../src/generated/types.ts";
import {
  validateForgeError,
  validateLeaseHolder,
} from "../../src/generated/validators.ts";
import { CREATE_GRAPH, CREATE_SCHEMA, KIND_REFUSED } from "./issue-create.ts";
import {
  configured,
  fail,
  INVALID_ID,
  QUALIFIED,
  gone,
  storedId,
} from "./issue-read.ts";
import { UPDATE_GRAPH, UPDATE_SCHEMA } from "./issue-update.ts";
import {
  CLAIM_REFUSALS,
  RELEASE_REFUSALS,
  RENEW_REFUSALS,
  UPDATE_REFUSALS,
  COMMENT_REFUSALS,
  LINK_REFUSALS,
  CLOSE_REFUSALS,
} from "./v3-authority.ts";
import { headSlotKey, headSlotValid, type HeadValue } from "./v3-issue-head.ts";
import type {
  claimEffect,
  Frame,
  releaseEffect,
  renewEffect,
  V3Image,
} from "./v3-store.ts";

export const CLAIM_INVALID = "Expected a valid issue claim";
export const RENEW_INVALID =
  "input must be { id, ttlSeconds? } with a valid issue id";
export const RELEASE_INVALID = "input must be { id } with a valid issue id";
export const COMMENT_INVALID =
  "input must be { id, body } with a valid issue id and body";
export const LINK_INVALID =
  "input must be { id, relation, url } with a valid issue id, relation and URL";
export const LINK_URL_INVALID = "Links require an http or https URL";
export const CLOSE_PLAIN_INVALID =
  "input must be { id, reason?, withoutReceipt? } with a valid issue id";
export const CLOSE_PR_INVALID = "input must be { id, pr }";
export const CLOSE_RECEIPT_INVALID =
  "issue.close with a receipt is not supported in cloud yet";
export const CLOSE_DELIVERY_INVALID =
  "Newest delivery must name the admitted repository and PR";
export const CLOSE_RECEIPT_REQUIRED =
  "Supply a PASS receipt or an explicit withoutReceipt reason";
export const MEMORY_ADD_INVALID =
  "input must be { text, kind?, date?, scope?, tags?, links?, rawTrail? } with a valid note";
export const MEMORY_DEVICE_LEVEL =
  "Cloud memory belongs to the project, so level can only be project";
export const MEMORY_FORGET_INVALID =
  "input must be { id, withdraw? } with a valid note id";
export const BLOCK_REGISTER_INVALID =
  "input must be { id, version, operations, digest? } with a valid block manifest";
export const BLOCK_REGISTRY_FULL =
  "block registry is full; register no more block versions in this project";
export const HEAD_WRITE_INVALID =
  "input must be { id, expectRevision, current, why?, next?, evidence?, fails?, unclear? } with a valid Issue HEAD";
export const DECISION_PROPOSE_INVALID =
  "input must be { title, text, consequences?, premises?, assumptions?, evidence?, rejectedAlternatives?, revisitTrigger?, rawTrail? } with a valid decision";
const refused = (message: string): ForgeError => ({
  code: "INPUT_INVALID",
  message,
  retry: "never",
});
import { FILE_DECLARATION_REFUSALS as storedRefusals } from "../../src/hosted/file-declarations.ts";
const FILE_DECLARATION_REFUSALS =
  hosted.workRecords?.refusals.files ?? storedRefusals;
export const INPUT_REFUSALS = {
  "issue.apply": [
    refused("Invalid issue batch"),
    {
      code: "INPUT_CONFLICT",
      message: "Issue batch conflicts with stored records",
      retry: "never",
    },
  ] as ForgeError[],
  "issue.create": [
    CREATE_GRAPH,
    CREATE_SCHEMA,
    KIND_REFUSED,
    FILE_DECLARATION_REFUSALS.paths,
    FILE_DECLARATION_REFUSALS.size,
  ].map(refused),
  "issue.update": [
    UPDATE_GRAPH,
    UPDATE_SCHEMA,
    INVALID_ID,
    ...Object.values(FILE_DECLARATION_REFUSALS),
  ].map(refused),
  "issue.claim": [CLAIM_INVALID, INVALID_ID].map(refused),
  "issue.renew": [RENEW_INVALID, INVALID_ID].map(refused),
  "issue.release": [RELEASE_INVALID, INVALID_ID].map(refused),
  "issue.comment": [COMMENT_INVALID, INVALID_ID].map(refused),
  "issue.dep": [],
  "issue.link": [LINK_INVALID, INVALID_ID].map(refused),
  "issue.close": [
    CLOSE_PLAIN_INVALID,
    CLOSE_PR_INVALID,
    CLOSE_RECEIPT_INVALID,
    INVALID_ID,
  ].map(refused),
  "memory.add": [MEMORY_ADD_INVALID, MEMORY_DEVICE_LEVEL].map(refused),
  "memory.propose-forget": [MEMORY_FORGET_INVALID].map(refused),
  "decision.propose": [DECISION_PROPOSE_INVALID].map(refused),
  "cloud.block-register": [BLOCK_REGISTER_INVALID, BLOCK_REGISTRY_FULL].map(
    refused,
  ),
  "cloud.head-write": [HEAD_WRITE_INVALID, INVALID_ID].map(refused),
};

interface State {
  stage: "state";
  id: string;
  prefix: string;
  holder: LeaseHolder;
}
export type UpdateBasis = State & {
  expectRevision: number;
  generation: number;
};
export type ClaimBasis = State & { ttlMs: number };
export type RenewBasis = State & { generation: number; ttlMs: number };
export type ReleaseBasis = State & { generation: number };
export type CommentBasis = Omit<State, "holder">;
export type LinkBasis = Omit<State, "holder"> & { urlValid: boolean };
export type CloseBasis = Omit<State, "holder"> & {
  form: "plain" | "pr";
};
const STATE_KEYS: Record<string, string> = {
  "issue.update": "expectRevision,generation,holder,id,prefix,stage",
  "issue.claim": "holder,id,prefix,stage,ttlMs",
  "issue.renew": "generation,holder,id,prefix,stage,ttlMs",
  "issue.release": "generation,holder,id,prefix,stage",
  "issue.comment": "id,prefix,stage",
  "issue.dep": "id,prefix,stage",
  "issue.link": "id,prefix,stage,urlValid",
  "issue.close": "form,id,prefix,stage",
};
const bytes = (value: unknown) =>
  new TextEncoder().encode(canonicalJson(value)).length;
const counter = (value: unknown) =>
  Number.isInteger(value) && Number(value) >= 1;
const ttl = (value: unknown) =>
  typeof value === "number" &&
  value % 1000 === 0 &&
  counter(value / 1000) &&
  value <= 604_800_000;

export function basisFault(
  operation: string,
  basis: unknown,
): string | undefined {
  if (!Object.hasOwn(INPUT_REFUSALS, operation) || !isObject(basis))
    return "basis operation or shape";
  const keys = Object.keys(basis).sort().join();
  if (basis.stage === "input") return keys === "stage" ? undefined : "keys";
  const { id, prefix, holder, expectRevision, generation, ttlMs } = basis;
  if (basis.stage !== "state" || keys !== STATE_KEYS[operation]) return "keys";
  if (typeof id !== "string" || id.length > 200 || !QUALIFIED.test(id))
    return "id";
  try {
    configured(prefix);
  } catch {
    return "prefix";
  }
  const numbers =
    operation === "issue.update"
      ? counter(expectRevision) && counter(generation)
      : operation === "issue.renew"
        ? counter(generation) && ttl(ttlMs)
        : operation === "issue.release"
          ? counter(generation)
          : operation === "issue.claim"
            ? ttl(ttlMs)
            : operation === "issue.close"
              ? basis.form === "plain" || basis.form === "pr"
              : operation === "issue.link"
                ? typeof basis.urlValid === "boolean"
                : true;
  if (!numbers) return "numbers";
  if (
    operation !== "issue.comment" &&
    operation !== "issue.dep" &&
    operation !== "issue.link" &&
    operation !== "issue.close" &&
    (!validateLeaseHolder(holder).ok || bytes(holder) > 8192)
  )
    return "holder";
  return bytes({ ...basis, holder: null }) > 2048 ? "size" : undefined;
}

type Refused = { refusal: ForgeError; recorded: boolean };
function decided<T>(codes: readonly string[], run: () => T): T | Refused {
  try {
    return run();
  } catch (error) {
    if (error instanceof ForgeFailure && codes.includes(error.error.code))
      return { refusal: error.error, recorded: true };
    throw error;
  }
}

export function recordAlias(key: string, value: unknown): string | undefined {
  if (!isObject(value) || value.id !== `work-${key.slice(1)}`) return undefined;
  const prefix = value.prefix ?? "work";
  return typeof prefix === "string" ? prefix : undefined;
}

function buildAliases(image: V3Image) {
  const aliases = new Map<string, number>();
  const aliasByKey = new Map<string, string>();
  for (const key of image.entries.record.keys()) {
    const alias = recordAlias(key, image.load("record", key));
    if (alias === undefined) continue;
    aliases.set(alias, (aliases.get(alias) ?? 0) + 1);
    aliasByKey.set(key, alias);
  }
  image.aliases = aliases;
  image.aliasByKey = aliasByKey;
  return aliases;
}

export const minted = (image: V3Image) => (alias: string) =>
  ((image.aliases ?? buildAliases(image)).get(alias) ?? 0) > 0;

export function updateDecision(
  image: V3Image,
  basis: UpdateBasis,
  time: number,
) {
  const { id: given, prefix, expectRevision, holder, generation } = basis;
  return decided(UPDATE_REFUSALS, () => {
    const id = storedId(given, prefix, minted(image));
    const key = `r${id.slice(5)}`;
    const current = image.load("record", key);
    const prior = image.entries.record.get(key)?.revision;
    if (current === undefined || prior === undefined) throw gone(given);
    if (!isObject(current)) throw fail("INTERNAL", "Invalid issue");
    const subject = `issue:${id}`;
    const lease = image.load("lease", subject) as Frame["lease"];
    const decision = decideLease(lease, {
      subject,
      holder,
      generation,
      mode: "held",
      nowMs: time,
    });
    if (!decision.ok) throw new ForgeFailure(decision.error);
    if (prior !== expectRevision)
      throw new ForgeFailure({
        code: "REVISION_CONFLICT",
        message: `Expected revision ${expectRevision}; current revision is ${prior}`,
        retry: "reconcile_first",
        currentRevision: prior,
      });
    return { key, current, lease };
  });
}

export function commentDecision(image: V3Image, basis: CommentBasis) {
  const { id: given, prefix } = basis;
  return decided(COMMENT_REFUSALS, () => {
    const id = storedId(given, prefix, minted(image));
    if (image.load("record", `r${id.slice(5)}`) === undefined)
      throw gone(given);
    return {};
  });
}

export function linkDecision(image: V3Image, basis: LinkBasis | CommentBasis) {
  const { id: given, prefix } = basis;
  return decided(LINK_REFUSALS, () => {
    const id = storedId(given, prefix, minted(image));
    if (image.load("record", `r${id.slice(5)}`) === undefined)
      throw fail("NOT_FOUND", `Issue ${given} was not found`);
    if ("urlValid" in basis && !basis.urlValid)
      throw fail("INPUT_INVALID", LINK_URL_INVALID);
    return {};
  });
}

export function closeDecision(image: V3Image, basis: CloseBasis) {
  const { id: given, prefix, form } = basis;
  return decided(CLOSE_REFUSALS, () => {
    const id = storedId(given, prefix, minted(image));
    const key = `r${id.slice(5)}`;
    const current = image.load("record", key);
    const prior = image.entries.record.get(key)?.revision;
    if (current === undefined || prior === undefined)
      throw fail(
        "NOT_FOUND",
        form === "plain"
          ? `Issue ${given} was not found`
          : "Issue was not found",
      );
    if (!isObject(current)) throw fail("INTERNAL", "Invalid issue");
    return { key, current, expectRevision: prior };
  });
}

const UNCLEAR_MESSAGE_ITEM_CHARS = 180;

function unclearQuestion(value: string): string {
  const inline = value
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (inline === "") return "(empty question)";
  const chars = [...inline];
  return chars.length <= UNCLEAR_MESSAGE_ITEM_CHARS
    ? inline
    : `${chars.slice(0, UNCLEAR_MESSAGE_ITEM_CHARS - 1).join("")}…`;
}

function unclearHeadRefusal(head: HeadValue): ForgeFailure {
  const unclear = head.unclear ?? [];
  const questions = unclear.map(unclearQuestion);
  return new ForgeFailure({
    code: "CLAIM_BLOCKED",
    message: `Issue HEAD revision ${head.revision} is unclear: ${questions.join("; ")}. Next step: answer with cloud.head-write (expectRevision ${head.revision}, no leaseGeneration) that clears unclear, then retry issue.claim.`,
    retry: "never",
    observed: { headRevision: head.revision, unclear },
  });
}

export function unclearClaimRefusal(
  image: V3Image,
  basis: ClaimBasis,
): ForgeError | undefined {
  const { id: given, prefix } = basis;
  const id = storedId(given, prefix, minted(image));
  const key = headSlotKey(id.slice(5));
  const stored = image.load("issuehead", key);
  if (stored === undefined) return undefined;
  if (!headSlotValid(key, stored))
    throw fail("UNAVAILABLE", "Invalid Issue HEAD");
  const head = stored as HeadValue;
  if (head.unclear === undefined || head.unclear.length === 0) return undefined;
  return unclearHeadRefusal(head).error;
}

export function claimDecision(
  image: V3Image,
  basis: ClaimBasis,
  time: number,
  retryUntil: number,
  witnessed: boolean,
  effect: typeof claimEffect,
) {
  const { id: given, prefix, holder, ttlMs } = basis;
  return decided(CLAIM_REFUSALS, () => {
    const id = storedId(given, prefix, minted(image));
    if (witnessed)
      return {
        refusal: fail("LEASE_STALE", "The claim receipt expired").error,
        recorded: false,
      };
    const claim = { subject: `issue:${id}`, prefix, holder, ttlMs };
    return { effect: effect(image, claim, time, retryUntil) };
  });
}

export function renewDecision(
  image: V3Image,
  basis: RenewBasis,
  time: number,
  retryUntil: number,
  effect: typeof renewEffect,
) {
  const { id: given, prefix, holder, generation, ttlMs } = basis;
  return decided(RENEW_REFUSALS, () => {
    const id = storedId(given, prefix, minted(image));
    const renew = {
      subject: `issue:${id}`,
      prefix,
      given,
      holder,
      generation,
      ttlMs,
    };
    return { effect: effect(image, renew, time, retryUntil) };
  });
}

export function releaseDecision(
  image: V3Image,
  basis: ReleaseBasis,
  time: number,
  effect: typeof releaseEffect,
) {
  const { id: given, prefix, holder, generation } = basis;
  return decided(RELEASE_REFUSALS, () => {
    const id = storedId(given, prefix, minted(image));
    const release = {
      subject: `issue:${id}`,
      prefix,
      given,
      holder,
      generation,
    };
    return { effect: effect(image, release, time) };
  });
}

export class CommandRefusal extends ForgeFailure {
  readonly basis: unknown;
  readonly recorded: boolean;

  constructor(error: ForgeError, basis: unknown, recorded = true) {
    super(error);
    this.basis = basis;
    this.recorded = recorded;
  }
}

type Outcome = NonNullable<Frame["outcome"]>;
const sameError = ({ result, resultDigest }: Outcome, error: ForgeError) =>
  resultDigest === undefined
    ? canonicalJson(result) === canonicalJson(error)
    : resultDigest === digestValue(error);

function legacyMissing(outcome: Outcome, rebuilt?: ForgeError) {
  if (rebuilt?.code !== "NOT_FOUND" || outcome.status !== rebuilt.code) return;
  const old = fail("NOT_FOUND", "Issue was not found").error;
  return sameError(outcome, old) ? old : undefined;
}

export function refusalOf(
  image: V3Image,
  frame: Frame,
  effect: typeof claimEffect,
  renew?: typeof renewEffect,
  release?: typeof releaseEffect,
): ForgeError | undefined {
  const { operation, time, outcome, basis } = frame;
  if (!outcome || basisFault(operation, basis) !== undefined) return undefined;
  try {
    const state = (basis as { stage: string }).stage === "state";
    const listed = INPUT_REFUSALS[operation as keyof typeof INPUT_REFUSALS];
    if (state && operation === "issue.close") {
      const found = closeDecision(image, basis as CloseBasis);
      const rebuilt =
        "refusal" in found && found.recorded ? found.refusal : undefined;
      return rebuilt !== undefined &&
        validateForgeError(rebuilt).ok &&
        outcome.status === rebuilt.code &&
        sameError(outcome, rebuilt)
        ? rebuilt
        : undefined;
    }
    if (state && (operation === "issue.link" || operation === "issue.dep")) {
      const found = linkDecision(image, basis as LinkBasis);
      const rebuilt =
        "refusal" in found && found.recorded ? found.refusal : undefined;
      return rebuilt !== undefined &&
        validateForgeError(rebuilt).ok &&
        outcome.status === rebuilt.code &&
        sameError(outcome, rebuilt)
        ? rebuilt
        : undefined;
    }
    if (state && operation === "issue.comment") {
      const found = commentDecision(image, basis as CommentBasis);
      const rebuilt =
        "refusal" in found && found.recorded ? found.refusal : undefined;
      return rebuilt !== undefined &&
        validateForgeError(rebuilt).ok &&
        outcome.status === rebuilt.code &&
        sameError(outcome, rebuilt)
        ? rebuilt
        : legacyMissing(outcome, rebuilt);
    }
    const found = !state
      ? listed.find((error) => sameError(outcome, error))
      : operation === "issue.update"
        ? updateDecision(image, basis as UpdateBasis, time)
        : operation === "issue.renew"
          ? renewDecision(
              image,
              basis as RenewBasis,
              time,
              outcome.retryUntil,
              renew!,
            )
          : operation === "issue.release"
            ? releaseDecision(image, basis as ReleaseBasis, time, release!)
            : claimDecision(
                image,
                basis as ClaimBasis,
                time,
                outcome.retryUntil,
                image.entries.witness.has(outcome.id),
                effect,
              );
    const rebuilt =
      found && "refusal" in found
        ? found.recorded
          ? found.refusal
          : undefined
        : found;
    return rebuilt &&
      "code" in rebuilt &&
      validateForgeError(rebuilt).ok &&
      outcome.status === rebuilt.code &&
      sameError(outcome, rebuilt)
      ? rebuilt
      : operation === "issue.update" && rebuilt && "code" in rebuilt
        ? legacyMissing(outcome, rebuilt)
        : undefined;
  } catch {
    return undefined;
  }
}
