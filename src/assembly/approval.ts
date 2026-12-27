import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import {
  escapeDisplayText,
  quoteDisplayText,
} from "../contract/display-text.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { digest, type OwnerApproval } from "../core/trust/index.ts";
import type { DeletableStateClient } from "../ports/state.ts";
import { join } from "node:path";
import { inspect } from "../adapters/fs/durable-io.ts";
import { agentSession } from "./identity.ts";

export { agentSession };

type DirectMethod = "attended" | "attended-code" | "scripts-policy";
type Evidence = {
  id: string;
  binding: string;
  method: DirectMethod | "relayed" | "signed";
};
const proofs = new WeakMap<OwnerApproval, Evidence & { operation: string }>();
function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const fields = object(value);
  return fields === undefined
    ? JSON.stringify(value)
    : `{${Object.keys(fields)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonical(fields[key])}`)
        .join(",")}}`;
}
function operationBinding(op: string, input: unknown): string {
  return digest(canonical({ op, input }));
}
function requestBinding(request: {
  op: string;
  input: unknown;
  deviceRoot: string;
  projectRoot: string;
}): string {
  const { op, input, deviceRoot, projectRoot } = request;
  return digest(canonical({ op, input, deviceRoot, projectRoot }));
}
export const admissionAsk = (
  ids: readonly string[],
  digest: string,
  effects: readonly string[],
): string =>
  `Admit block ${ids.join(", ")} at ${digest} so its captured code can run. Declared effects: ${effects.join(", ") || "none"}.`;
const ADMISSION_ASK =
  /^Admit block (\S+(?:, \S+)*) at (sha256:[a-f0-9]{64}) so its captured code can run\./;
export function approvedAdmissions(
  approvals: readonly { readonly value: unknown }[],
  deviceRoot: string,
  projectRoots: readonly string[],
): (blockId: string) => string[] {
  const found = approvals.flatMap(({ value }) => {
    const { status, ask, binding, at } = object(value) ?? {};
    const [, ids, digest] = ADMISSION_ASK.exec(String(ask)) ?? [];
    if (status !== "used" || ids === undefined || digest === undefined)
      return [];
    const asked = { op: "block.admit", input: { digest }, deviceRoot };
    const here = projectRoots.some(
      (projectRoot) => binding === requestBinding({ ...asked, projectRoot }),
    );
    return here ? [{ ids: ids.split(", "), digest, at: String(at) }] : [];
  });
  found.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return (blockId) => [
    ...new Set(
      found.filter(({ ids }) => ids.includes(blockId)).map((x) => x.digest),
    ),
  ];
}
/** A proof is consumed by the exact trust mutation it authorized. */
export function consumeOwnerApproval(
  approval: OwnerApproval,
  op: string,
  input: unknown,
): boolean {
  if (signedEvidence(approval) && object(input)?.approval !== undefined) {
    const fields = { ...object(input) };
    delete fields.approval;
    input = fields;
  }
  const binding = proofs.get(approval)?.operation;
  if (binding === undefined || binding !== operationBinding(op, input))
    return false;
  proofs.delete(approval);
  return true;
}
export function signedEvidence(proof: OwnerApproval): string | undefined {
  const evidence = proofs.get(proof);
  return evidence?.method === "signed"
    ? "Signed owner request " + evidence.id
    : undefined;
}
export function consumeSharingApproval(
  approval: OwnerApproval,
  op: string,
  input: unknown,
  enabling: boolean,
): string | undefined {
  const evidence = proofs.get(approval);
  if (
    evidence === undefined ||
    (enabling &&
      evidence.method !== "attended-code" &&
      evidence.method !== "signed") ||
    !consumeOwnerApproval(approval, op, input)
  )
    return undefined;
  return digest(canonical({ binding: evidence.binding, id: evidence.id }));
}
function issueProof(
  op: string,
  input: unknown,
  evidence: Evidence,
): OwnerApproval {
  const proof = Object.freeze({}) as OwnerApproval;
  proofs.set(proof, { operation: operationBinding(op, input), ...evidence });
  return proof;
}
export class ApprovalRequired extends ForgeFailure {
  readonly request: { id: string; ask: string; binding: string } | undefined;
  constructor(
    message: string,
    request?: { id: string; ask: string; binding: string },
    observed?: unknown,
    repair?: string,
  ) {
    super({
      code: "APPROVAL_REQUIRED",
      message,
      retry: "never",
      repair:
        repair ??
        "Ask the owner in this chat using result.request.ask. Wait for their reply, then retry the same input with approval: {request, quote, source: {harness, thread, message?}}. Copy their reply verbatim. Never invent approval or act on silence.",
      ...(observed === undefined ? {} : { observed }),
    });
    this.request = request;
  }
}
export interface RelayingSession {
  harness: string;
  id: string;
  pid: number;
}
type OwnerKeys = ReturnType<typeof import("./owner-key.ts").ownerKeys>;
export async function enforcedKeys(
  deviceRoot: string,
): Promise<OwnerKeys | undefined> {
  if (!inspect(join(deviceRoot, "owner"))) return;
  const { ownerKeys } = await import("./owner-key.ts");
  const keys = ownerKeys(deviceRoot);
  return keys.enforced(() => keys);
}
export async function enforcedApproval(
  options: Parameters<typeof ownerApproval>[0],
  active?: OwnerKeys,
): Promise<OwnerApproval | undefined> {
  if (!active && !inspect(join(options.deviceRoot, "owner"))) return;
  const { ownerKeys } = await import("./owner-key.ts");
  const { verifyPending } = await import("./owner-sign.ts");
  return (active ?? ownerKeys(options.deviceRoot)).enforced((keys) =>
    ownerApproval({
      ...options,
      verify: (expected, now) =>
        verifyPending(options.state, expected, keys, now),
    }),
  );
}
/** Relayed evidence is auditable consent, not authentication against the same OS user. */
export function ownerApproval(options: {
  state: Pick<DeletableStateClient, "get" | "put">;
  op: string;
  input: Record<string, unknown>;
  deviceRoot: string;
  projectRoot: string;
  ask: string;
  displayAsk?: string;
  expectedQuote?: string;
  bindAsk?: boolean;
  verify?: (
    expected: import("../core/trust/human-receipt.ts").HumanApproval,
    now: number,
  ) => boolean;
  effects?: readonly string[];
  relay: RelayingSession;
  warning?: string;
  now?: () => number;
}): OwnerApproval {
  const { approval: evidence, ...input } = options.input;
  const binding = requestBinding({
    ...options,
    input: options.bindAsk ? { input, ask: options.ask } : input,
  });
  const now = (options.now ?? Date.now)();
  if (evidence === undefined || options.verify) {
    const effects =
      Array.isArray(input.effects) &&
      input.effects.every((x) => typeof x === "string")
        ? input.effects
        : (options.effects ?? []);
    const signing = {
      op: options.op,
      deviceId: digest(options.deviceRoot),
      projectId: digest(options.projectRoot),
      effects: [...new Set(effects)].sort(),
    };
    const id = object(evidence)?.request;
    const request = { id: randomUUID(), ask: options.ask, binding };
    if (
      options.verify &&
      options.verify(
        {
          ...signing,
          requestId: typeof id === "string" ? id : "",
          digest: binding,
        },
        now,
      )
    )
      return issueProof(options.op, input, {
        id: String(id),
        binding,
        method: "signed",
      });
    options.state.put(
      request.id,
      {
        ...request,
        signing,
        status: "pending",
        expiresAt: now + 24 * 60 * 60 * 1000,
      },
      { expectRevision: 0 },
    );
    if (options.verify) {
      const ask = escapeDisplayText(options.displayAsk ?? options.ask);
      const command = "forge owner approve " + request.id;
      throw new ApprovalRequired(
        ask + " Run " + command,
        { ...request, ask },
        undefined,
        command + ' then retry with approval: {"request":"' + request.id + '"}',
      );
    }
    throw new ApprovalRequired(
      `An owner reply is required before this operation runs.${options.warning === undefined ? "" : ` ${escapeDisplayText(options.warning)}`}`,
      { ...request, ask: escapeDisplayText(options.displayAsk ?? options.ask) },
    );
  }
  const approval = object(evidence);
  const source = object(approval?.source);
  const text = (value: unknown, limit: number): value is string =>
    typeof value === "string" &&
    value.length <= 2 * limit &&
    value.trim().length > 0 &&
    [...value].length <= limit;
  if (
    !text(approval?.request, 200) ||
    !text(approval.quote, 2000) ||
    !text(source?.harness, 200) ||
    !text(source.thread, 500) ||
    (Object.hasOwn(source, "message") && !text(source.message, 500)) ||
    (Object.hasOwn(source, "link") && !text(source.link, 2000)) ||
    Object.keys(approval).some(
      (key) => !["request", "quote", "source"].includes(key),
    ) ||
    Object.keys(source).some(
      (key) => !["harness", "thread", "message", "link"].includes(key),
    )
  )
    throw new ApprovalRequired(
      "Approval needs a request id, the owner's verbatim reply, and its harness and thread.",
    );
  if (
    options.expectedQuote !== undefined &&
    approval.quote !== options.expectedQuote
  )
    throw new ApprovalRequired(
      "The owner's reply must exactly match the affirmative phrase in the request.",
    );
  const { harness, thread, message, link } = source;
  if (typeof link === "string") {
    const scheme = /^[a-z][a-z\d+.-]*:/i.test(
      link.replace(/[\t\n\r]/g, "").replace(/^[\s\p{Cc}]+/u, ""),
    );
    let reference = URL.parse(
      link,
      scheme ? undefined : "https://approval.invalid/",
    );
    if (reference?.protocol === "blob:")
      reference = URL.parse(reference.pathname);
    if (
      reference === null ||
      reference.username ||
      reference.password ||
      (!reference.host && !reference.pathname.startsWith("/"))
    )
      throw new ApprovalRequired(
        "The approval reference must be valid and contain no URL user information.",
      );
  }
  const stored = options.state.get(approval.request);
  const request = object(stored?.value);
  if (
    !stored ||
    request?.status !== "pending" ||
    request.binding !== binding ||
    typeof request.expiresAt !== "number" ||
    request.expiresAt <= now
  )
    throw new ApprovalRequired(
      `Approval request ${!stored ? "is missing" : request?.status !== "pending" ? "has already been used" : request.binding !== binding ? "is bound to different arguments" : "has expired"}. Call again without approval to ask the owner anew.`,
      undefined,
      {
        status: request?.status ?? "missing",
        binding: request?.binding ?? null,
        expectedBinding: binding,
        expiresAt: request?.expiresAt ?? null,
        now,
      },
    );
  // The revision check atomically burns the request before any operation can run.
  options.state.put(
    approval.request,
    {
      ...request,
      status: "used",
      at: new Date(now).toISOString(),
      method: "relayed",
      quote: {
        kind: "untrusted",
        source: `${harness}:${thread}:approval`,
        text: approval.quote.split("⟦").join("(").split("⟧").join(")"),
      },
      source: {
        harness,
        thread,
        ...(typeof message === "string" ? { message } : {}),
        ...(typeof link === "string" ? { link } : {}),
      },
      relay: options.relay,
      warnings:
        thread === options.relay.id
          ? []
          : [
              "Source thread differs from the relaying session; a lead may relay a reply to a child.",
            ],
    },
    { expectRevision: stored.revision },
  );
  return issueProof(options.op, input, {
    id: approval.request,
    binding,
    method: "relayed",
  });
}

/** A person is typing: both ends are terminals and no agent session is running. */
export function attendedTerminal(
  env: Readonly<Record<string, string | undefined>>,
  stdinTTY: boolean,
  stderrTTY: boolean,
): boolean {
  return stdinTTY && stderrTTY && !agentSession(env);
}
export interface TerminalSession {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly terminal?:
    { readonly stdin: boolean; readonly stderr: boolean } | undefined;
}
export const attendedSession = ({ env, terminal }: TerminalSession): boolean =>
  attendedTerminal(
    env,
    terminal?.stdin ?? process.stdin.isTTY === true,
    terminal?.stderr ?? process.stderr.isTTY === true,
  );
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ATTENDED_CODE_LIFETIME_MS = 60_000;
export async function codeConfirmation(
  ask: string,
  read: (
    ask: string,
    code: string,
    deadline: number,
  ) => Promise<string | undefined>,
): Promise<"confirmed" | "refused" | "expired"> {
  const chars = Array.from({ length: 8 }, () =>
    CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length)),
  ).join("");
  const code = `${chars.slice(0, 4)}-${chars.slice(4)}`;
  const deadline = performance.now() + ATTENDED_CODE_LIFETIME_MS;
  const answer = await read(escapeDisplayText(ask), code, deadline);
  if (performance.now() >= deadline) return "expired";
  if (
    answer === undefined ||
    answer.length !== code.length ||
    !/^[0-9A-Za-z]{4}-[0-9A-Za-z]{4}$/u.test(answer)
  )
    return "refused";
  return timingSafeEqual(Buffer.from(answer.toUpperCase()), Buffer.from(code))
    ? "confirmed"
    : "refused";
}
/** Only these may run unattended from owner.json; recovery, memory and doors never can. */
export const POLICY_OPS: ReadonlySet<string> = new Set([
  "block.admit",
  "config.grant",
]);
/**
 * The operations an owner.json text lets unattended calls run. The whole file must be valid: an
 * object with only an `unattended` list of unique, eligible operations. Any violation voids it all.
 */
export function unattendedOps(text: string | undefined): {
  ops: ReadonlySet<string>;
  problem?: string;
} {
  if (text === undefined) return { ops: new Set() };
  const voided = (reason: string) => ({
    ops: new Set<string>(),
    problem: `owner.json was ignored: ${reason}. Fix or remove it.`,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return voided("it is not valid JSON");
  }
  const fields = object(parsed);
  const listed = fields?.unattended;
  if (
    fields === undefined ||
    Object.keys(fields).length !== 1 ||
    !Array.isArray(listed)
  )
    return voided('it must be an object with only an "unattended" list');
  if (
    listed.some((op) => typeof op !== "string" || !POLICY_OPS.has(op)) ||
    new Set(listed).size !== listed.length
  )
    return voided(
      "it lists an unknown, repeated or ineligible operation (only block.admit and config.grant may run unattended)",
    );
  return { ops: new Set(listed as string[]) };
}
/** Evidence that Forge saw first-hand (a typed phrase, or the owner's own policy file). */
export function directApproval(options: {
  state: Pick<DeletableStateClient, "put">;
  op: string;
  input: Record<string, unknown>;
  deviceRoot: string;
  projectRoot: string;
  method: DirectMethod;
  /** The plain sentence the owner agreed to; it names the digest, effects or target. */
  ask: string;
  relay: RelayingSession;
  now?: () => number;
}): OwnerApproval {
  const input = { ...options.input };
  delete input.approval;
  const id = randomUUID();
  const binding = requestBinding({ ...options, input });
  options.state.put(
    id,
    {
      status: "used",
      method: options.method,
      op: options.op,
      ask: options.ask,
      binding,
      at: new Date((options.now ?? Date.now)()).toISOString(),
      relay: options.relay,
    },
    { expectRevision: 0 },
  );
  return issueProof(options.op, input, { id, binding, method: options.method });
}

const MEMORY_OWNER_OPS = new Set([
  "memory.forget",
  "memory.restore",
  "memory.accept",
  "memory.reject",
  "decision.adopt",
  "decision.supersede",
]);
/** Memory forget, restore, accept, reject and adopt claim the owner's words, so they need a relayed reply. */
export function memoryOwnerOp(candidate: {
  blockId?: string | undefined;
  declaredOp?: string | undefined;
}): boolean {
  return (
    candidate.blockId === "forge/memory" &&
    MEMORY_OWNER_OPS.has(candidate.declaredOp ?? "")
  );
}
/**
 * Splits a memory call's approval claim. An owner claim, or any approval that names a request, needs
 * relayed evidence. An agent decision or a missing approval stays with the memory block's own policy.
 */
export function memoryOwnerClaim(
  input: unknown,
):
  | { input: Record<string, unknown>; relayed: boolean; quote?: string }
  | undefined {
  const fields = object(input);
  const claim = object(fields?.approval);
  if (fields === undefined || claim === undefined) return undefined;
  if (claim.by !== "owner" && claim.request === undefined) return undefined;
  const relayed = claim.request !== undefined;
  const rest = { ...fields };
  delete rest.approval;
  return {
    input: relayed ? fields : rest,
    relayed,
    ...(typeof claim.quote === "string" ? { quote: claim.quote } : {}),
  };
}
const shown = (value: unknown) =>
  String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
    let escaped = "";
    for (let i = 0; i < character.length; i++)
      escaped += `\\u${character.charCodeAt(i).toString(16).padStart(4, "0")}`;
    return escaped;
  });
export function memoryOwnerAsk(declaredOp: string, input: unknown): string {
  return memoryAsk(declaredOp, input, false);
}
export function memoryOwnerDisplayAsk(
  declaredOp: string,
  input: unknown,
): string {
  return memoryAsk(declaredOp, input, true);
}
function memoryAsk(
  declaredOp: string,
  input: unknown,
  display: boolean,
): string {
  const fields = object(input);
  const rawId = typeof fields?.id === "string" ? fields.id : "";
  const id = display ? quoteDisplayText(rawId) : rawId;
  if (declaredOp === "decision.adopt")
    return `Adopt decision ${id} so it becomes a binding standing rule.`;
  if (declaredOp === "decision.supersede") {
    const field = (v: unknown) =>
      display ? quoteDisplayText(String(v)) : shown(v);
    const block = (v: unknown) =>
      typeof v === "string"
        ? display
          ? quoteDisplayText(v)
          : v.split(/\r?\n/u).map(shown).join("\n    ")
        : "(not shown)";
    const targets = Array.isArray(fields?.docTargets)
      ? fields.docTargets.map(field)
      : [];
    const cons =
      typeof fields?.consequences === "string"
        ? `\nconsequences:\n    ${block(fields.consequences)}`
        : "";
    const docs = targets.length ? `\ndoc targets: ${targets.join(", ")}` : "";
    return `Supersede decision ${id} (revision ${field(fields?.expectRevision)}) with "${field(fields?.title ?? "")}":\n    ${block(fields?.text)}${cons}${docs}`;
  }
  if (declaredOp === "memory.accept" || declaredOp === "memory.reject") {
    // What the owner sees is what the call binds: each note's id, revision and its whole proposed
    // text, never a first line or a cut. One call holds at most 10 items, so the ask stays bounded.
    const field = display
      ? (value: unknown) => quoteDisplayText(String(value))
      : shown;
    const lines = (Array.isArray(fields?.items) ? fields.items : []).map(
      (entry: unknown) => {
        const item = object(entry);
        const text =
          typeof item?.text === "string"
            ? display
              ? quoteDisplayText(item.text)
              : item.text.split(/\r?\n/u).map(shown).join("\n    ")
            : "(text not shown)";
        const scopeLine =
          declaredOp === "memory.accept" &&
          item !== undefined &&
          Object.hasOwn(item, "changedScope") &&
          item.changedScope !== undefined
            ? item.changedScope === null
              ? "\nchanges scope: note will have no scope"
              : `\nchanges scope: ${field(item.changedScope)}`
            : "";
        return `- ${field(item?.id)} (revision ${field(item?.revision)}):\n    ${text}${declaredOp === "memory.accept" && Array.isArray(item?.removedOwnerTags) && item.removedOwnerTags.length > 0 ? `\nremoves owner tags: ${item.removedOwnerTags.map(field).join(", ")}` : ""}${scopeLine}${declaredOp === "memory.accept" && item?.changedValidTo !== undefined ? `\nchanges expiry: ${item.changedValidTo === null ? "no expiry" : field(item.changedValidTo)}` : ""}`;
      },
    );
    return declaredOp === "memory.accept"
      ? `Accept these proposed notes so they are served to every session:\n${lines.join("\n")}`
      : `Reject these proposed notes; they stay in history and are never served:\n${lines.join("\n")}`;
  }
  if (declaredOp === "memory.restore") {
    const notes = Array.isArray(fields?.notes) ? fields.notes.length : 0;
    return `Restore ${notes} note${notes === 1 ? "" : "s"} from an export into Forge memory.`;
  }
  return fields?.undo === true
    ? `Restore the forgotten note ${id} with its saved text and history.`
    : `Forget note ${id}. Its text is hidden and kept only as a private backup.`;
}

/** Resuming stopped lanes restarts spending, so it always needs a relayed owner reply. */
export function laneResumeOp(candidate: {
  blockId?: string | undefined;
  declaredOp?: string | undefined;
}): boolean {
  return (
    candidate.blockId === "forge/work" &&
    (candidate.declaredOp === "lane.resume" ||
      candidate.declaredOp === "lane.unfreeze")
  );
}
/**
 * Naming the owner channel decides whose replies approve gated lane steps, so it needs a relayed
 * owner reply and is never implicit or self-approved.
 */
export function laneOwnerChannelOp(
  candidate: { blockId?: string | undefined; declaredOp?: string | undefined },
  input: unknown,
): boolean {
  return (
    candidate.blockId === "forge/work" &&
    candidate.declaredOp === "lane.record" &&
    object(input)?.ownerChannel !== undefined
  );
}
export function laneOwnerChannelAsk(
  input: unknown,
  format: (text: string) => string = String,
): string {
  const channel = object(object(input)?.ownerChannel);
  const shown = (value: unknown) =>
    format(typeof value === "string" ? value : "");
  return `Make ${shown(channel?.harness)} thread ${shown(channel?.thread)} the owner channel. Replies from it become approvals for gated lane steps.`;
}
/** Recording a gated step's request id on an ask: the runtime checks the request before the block stores it. */
export function laneRequestOp(
  candidate: { blockId?: string | undefined; declaredOp?: string | undefined },
  input: unknown,
): boolean {
  return (
    candidate.blockId === "forge/work" &&
    candidate.declaredOp === "lane.record" &&
    object(input)?.request !== undefined
  );
}
/**
 * True when `request` is a pending, unexpired approval request bound to exactly this operation and
 * input in this device and project. It only reads; nothing is consumed.
 */
export function requestBoundTo(options: {
  state: Pick<DeletableStateClient, "get">;
  request: unknown;
  op: string;
  input: unknown;
  deviceRoot: string;
  projectRoot: string;
  now?: () => number;
}): boolean {
  if (typeof options.request !== "string") return false;
  const stored = object(options.state.get(options.request)?.value);
  const input = object(options.input);
  if (stored === undefined || input === undefined) return false;
  return (
    stored.status === "pending" &&
    typeof stored.expiresAt === "number" &&
    stored.expiresAt > (options.now ?? Date.now)() &&
    stored.binding ===
      digest(
        canonical({
          op: options.op,
          input,
          deviceRoot: options.deviceRoot,
          projectRoot: options.projectRoot,
        }),
      )
  );
}
/**
 * True when `request` exists and can never approve again: it was used, or it is still marked
 * pending past its expiry. It only reads; a pending, unexpired or unknown request is not spent.
 */
export function requestSpent(options: {
  state: Pick<DeletableStateClient, "get">;
  request: unknown;
  now?: () => number;
}): boolean {
  if (typeof options.request !== "string") return false;
  const stored = object(options.state.get(options.request)?.value);
  if (stored === undefined) return false;
  return (
    stored.status === "used" ||
    (stored.status === "pending" &&
      typeof stored.expiresAt === "number" &&
      stored.expiresAt <= (options.now ?? Date.now)())
  );
}
/** Splits the optional approval claim off a lane resume call; a missing claim asks the owner. */
export function laneResumeClaim(input: unknown): {
  input: Record<string, unknown>;
  relayed: boolean;
  quote?: string;
} {
  const fields = object(input) ?? {};
  const claim = object(fields.approval);
  const rest = { ...fields };
  delete rest.approval;
  return {
    input: claim === undefined ? rest : fields,
    relayed: claim !== undefined,
    ...(typeof claim?.quote === "string" ? { quote: claim.quote } : {}),
  };
}
export function laneResumeAsk(
  input: unknown,
  op?: string,
  format: (text: string) => string = String,
): string {
  const fields = object(input);
  if (op === "lane.unfreeze")
    return "Unfreeze the local tracker store. Sessions on this machine can write issues to it again.";
  return fields?.all === true
    ? "Resume every stopped lane. Forge starts spending calls and time again."
    : `Resume lane ${format(typeof fields?.id === "string" ? fields.id : "")}. Forge starts spending calls and time on it again.`;
}
