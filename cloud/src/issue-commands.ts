// POST /p/<project>/command: typed project commands admitted by the exposure policy below.
// The envelope and context are closed shapes, the device comes from the token and the
// project from the server, and no caller value becomes an SQL identifier, a namespace or a key.
import manifest from "../../src/blocks/work/forge.block.json" with { type: "json" };
import memoryManifest from "../../src/blocks/memory/forge.block.json" with { type: "json" };
import { hosted } from "./hosted-registration.ts";
import { isCloudDeliveryPolicy } from "../../src/blocks/work/cloud-delivery-policy.ts";
import { isCloudRefusalReasonId } from "../../src/blocks/work/cloud-refusal.ts";
import { bindContext } from "../../src/contract/context.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { parseUntrustedJson } from "../../src/contract/untrusted.ts";
import type {
  BoundContext,
  ForgeError,
  OperationDeclaration,
  ResultEnvelope,
  Session,
} from "../../src/generated/types.ts";
import {
  validateAmbientContext,
  validateOperationName,
  validateRequestId,
} from "../../src/generated/validators.ts";

import {
  LEASE_READS,
  MAX_SHOW_RESPONSE_BYTES,
  readIssue,
  RECORD_READS,
  type IssueViews,
} from "./issue-read.ts";
import type { WriteCall } from "./issue-write.ts";
import { claimIssue } from "./issue-claim.ts";
import { commentIssue } from "./issue-comment.ts";
import { createIssue } from "./issue-create.ts";
import { closeIssue } from "./issue-close.ts";
import { admitReceipt } from "./receipt-admission.ts";
import { composeGithub } from "./github-compose.ts";
import { depIssue } from "./issue-dep.ts";
import { linkIssue } from "./issue-link.ts";
import { releaseIssue, renewIssue } from "./issue-lease.ts";
import { listComments } from "./issue-comments.ts";
import { listLinks } from "./issue-links.ts";
import { listIssues } from "./issue-list.ts";
import { updateIssue } from "./issue-update.ts";
import { laneCommand } from "./lane-commands.ts";
import { dispatchLane } from "./lane-dispatch.ts";
import {
  SNAPSHOT_REV_INVALID_MESSAGE,
  SNAPSHOT_REV_PATTERN,
} from "./mcp-idempotency.ts";
import { PROJECT_NAME } from "./project-name.ts";
import { requireTokenSession } from "./token-session.ts";
import { carriesToken } from "./tokens.ts";
import { failure } from "../../src/surface/result.ts";
import {
  guardLegacy,
  scopeRequestId,
  type ReceiptPrincipal,
} from "./issue-request-id.ts";
import { readOnlyStore, type DurableStorage } from "./store.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";

export const MAX_COMMAND_BODY = 512 * 1024;
const COMMAND_ROUTE = new RegExp(`^/p/(${PROJECT_NAME})/command$`);
const FIELDS = [
  "requestId",
  "op",
  "input",
  "context",
  "dryRun",
  "replayOnly",
  "closeRevision",
  "includeDeliveryPolicy",
  "guard",
  "snapshotRev",
];
export const LIMITS = {
  maxBytes: MAX_COMMAND_BODY,
  maxDepth: 32,
  maxNodes: 5000,
  maxStringLength: MAX_COMMAND_BODY,
};
// The cloud's exposure policy: names only. What each one needs comes from the work block's own
// declaration, so there is no second catalog.
const EXPOSED: readonly string[] = [
  "issue.show",
  "issue.orient",
  "issue.comments",
  "issue.links",
  "issue.list",
  "issue.preflight",
  "issue.ready",
  "issue.blocked",
  "issue.stale",
  "lane.control",
  "lane.stop",
  "lane.resume",
  "lane.dispatch",
  "memory.add",
  "memory.propose-forget",
  "memory.search",
  "cloud.memory-list",
  "memory.show",
  "decision.propose",
  "decision.list",
  "cloud.decision-show",
  "cloud.head-write",
  "cloud.head-show",
];
const operations = manifest.operations as unknown as Readonly<
  Record<string, OperationDeclaration>
>;
const memoryOperations = memoryManifest.operations as unknown as Readonly<
  Record<string, OperationDeclaration>
>;
const exposed = (op: string, registration: typeof hosted) =>
  EXPOSED.includes(op) || registration.blockCommands.includes(op);
const declarationOf = (
  op: string,
  registration: typeof hosted,
): OperationDeclaration | undefined =>
  operations[op] ?? memoryOperations[op] ?? registration.operation(op);

/** The project a command route names, or undefined when the path is not the command route. */
export const commandProject = (request: Request): string | undefined =>
  COMMAND_ROUTE.exec(new URL(request.url).pathname)?.[1];

export type CommandKind = "read" | "write" | "stop";

export function commandKind(text: string, registration = hosted): CommandKind {
  const parsed = parseUntrustedJson(text, LIMITS);
  if (
    !parsed.ok ||
    typeof parsed.value !== "object" ||
    parsed.value === null ||
    Array.isArray(parsed.value)
  )
    return "write";
  const op = (parsed.value as { op?: unknown }).op;
  if (op === "lane.stop") return "stop";
  if (
    typeof op !== "string" ||
    op === "cloud.block-invoke" ||
    Object.hasOwn(issueWriters, op) ||
    !exposed(op, registration)
  )
    return "write";
  return declarationOf(op, registration)?.effects.length === 0
    ? "read"
    : "write";
}

export const failed = (
  error: ForgeError,
  reasonId?: string,
): ResultEnvelope => ({
  ok: false,
  status: "FAIL",
  error: {
    ...error,
    ...(isCloudRefusalReasonId(reasonId) ? { reasonId } : {}),
  },
  warnings: [],
});

const fail = (code: string, message: string): ForgeFailure =>
  new ForgeFailure({ code, message, retry: "never" });

export interface CommandHost {
  /** The device the token names: the only identity the server trusts. */
  readonly device: string;
  /** The admitted project, fixed by the server. */
  readonly project: string;
  /** The session the token is bound to; none for a token of the device alone. */
  readonly session?: string | null;
}
interface CommandGuard {
  readonly epoch: string;
  readonly deadline: number;
}

function validGuard(value: unknown): value is CommandGuard {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 2 &&
    "epoch" in value &&
    typeof value.epoch === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(value.epoch) &&
    "deadline" in value &&
    typeof value.deadline === "number" &&
    Number.isSafeInteger(value.deadline) &&
    value.deadline >= 0
  );
}

export interface PreparedCommand {
  readonly guard?: CommandGuard;
  readonly requestId: string;
  readonly op: string;
  readonly input: unknown;
  readonly context: BoundContext;
  readonly dispatchSession?: string;
  readonly writerSession?: Session;
  readonly replayOnly?: true;
  readonly dryRun?: true;
  readonly closeRevision?: WriteCall["closeRevision"];
  readonly includeDeliveryPolicy?: true;
  readonly snapshotRev?: string;
}

/**
 * Checks one command text and binds the context its operation declares. Throws ForgeFailure when
 * refused. Messages are fixed text or name a limit: they never repeat what the caller sent.
 */
export function parseCommand(
  text: string,
  host: CommandHost,
  registration = hosted,
): PreparedCommand {
  const parsed = parseUntrustedJson(text, LIMITS);
  if (!parsed.ok)
    throw fail(
      "INPUT_INVALID",
      parsed.error.code === "LIMIT_EXCEEDED"
        ? parsed.error.message
        : "body must be JSON",
    );
  const call = parsed.value as Record<string, unknown>;
  const closed =
    typeof call === "object" &&
    call !== null &&
    !Array.isArray(call) &&
    Object.keys(call).every((key) => FIELDS.includes(key)) &&
    "input" in call &&
    validateRequestId(call.requestId).ok &&
    validateOperationName(call.op).ok &&
    (call.replayOnly === undefined ||
      (call.replayOnly === true &&
        (call.op === "issue.create" || call.op === "issue.comment"))) &&
    (call.dryRun === undefined || typeof call.dryRun === "boolean");
  const checked = closed ? validateAmbientContext(call.context) : undefined;
  if (!closed || !checked?.ok)
    throw fail(
      "INPUT_INVALID",
      "body must be { requestId, op, input, context, dryRun? } with a valid context",
    );
  const guard = call.guard;
  if (guard !== undefined && !validGuard(guard))
    throw fail("INPUT_INVALID", "Invalid command guard");
  const op = call.op as string;
  if (
    (!Object.hasOwn(issueWriters, op) && !exposed(op, registration)) ||
    declarationOf(op, registration) === undefined
  )
    throw fail("UNKNOWN_COMMAND", "No such command");
  const { closeRevision, includeDeliveryPolicy, snapshotRev, input } = call;
  if (
    snapshotRev !== undefined &&
    (typeof snapshotRev !== "string" || !SNAPSHOT_REV_PATTERN.test(snapshotRev))
  )
    throw fail("INPUT_INVALID", SNAPSHOT_REV_INVALID_MESSAGE);
  if (
    closeRevision !== undefined &&
    (op !== "issue.close" ||
      typeof input !== "object" ||
      input === null ||
      !("pr" in input) ||
      (closeRevision !== "replay" &&
        (typeof closeRevision !== "number" ||
          !Number.isSafeInteger(closeRevision) ||
          closeRevision < 1)))
  )
    throw fail(
      "INPUT_INVALID",
      "closeRevision requires a PR close and a positive revision or replay",
    );
  if (
    includeDeliveryPolicy !== undefined &&
    (includeDeliveryPolicy !== true || op !== "issue.links")
  )
    throw fail(
      "INPUT_INVALID",
      "includeDeliveryPolicy is available on issue.links",
    );
  const { session, device, project, ...rest } = checked.value;
  // The token proves the device; a named one must match it. Neither value is repeated.
  if (
    (session?.device ?? host.device) !== host.device ||
    (device?.id ?? host.device) !== host.device
  )
    throw fail(
      "AUTH_DEVICE_MISMATCH",
      "The request names a device other than the token's",
    );
  // A token bound to a session proves it too, so a lease holder's session is never the caller's claim.
  requireTokenSession(host.session, session?.id);
  if (
    (op === "lane.control" ||
      op === "lane.stop" ||
      op === "lane.resume" ||
      op === "lane.dispatch") &&
    host.session == null &&
    session !== undefined
  )
    throw fail(
      "AUTH_DEVICE_MISMATCH",
      "The token does not bind the claimed session",
    );
  if (
    (project?.id ?? host.project) !== host.project ||
    project?.root !== undefined
  )
    throw fail(
      "INPUT_INVALID",
      "context.project must be the admitted project, with no root",
    );
  if (call.dryRun === true && op !== "lane.stop" && op !== "memory.add")
    throw fail("UNAVAILABLE", "this profile has no dry-run execution contract");
  const bound = bindContext(declarationOf(op, registration)!, {
    ...rest,
    device: { id: host.device },
    project: { id: host.project },
    ...(session === undefined
      ? {}
      : { session: { ...session, device: host.device } }),
  });
  if (!bound.ok) throw new ForgeFailure(bound.error);
  return {
    ...(guard === undefined ? {} : { guard }),
    requestId: call.requestId as string,
    op,
    input: call.input,
    context: bound.context,
    ...(op === "lane.dispatch" && session !== undefined
      ? { dispatchSession: session.id }
      : {}),
    ...(op === "cloud.head-write" && session !== undefined
      ? { writerSession: { ...session, device: host.device } }
      : {}),
    ...(call.replayOnly === true ? { replayOnly: true as const } : {}),
    ...(call.dryRun === true ? { dryRun: true as const } : {}),
    ...(closeRevision === undefined ? {} : { closeRevision }),
    ...(includeDeliveryPolicy === undefined ? {} : { includeDeliveryPolicy }),
    ...(snapshotRev === undefined ? {} : { snapshotRev }),
  };
}

/** The envelope's op, input and bound context: what a read needs, without the request id. */
export function prepareCommand(
  text: string,
  host: CommandHost,
): Omit<PreparedCommand, "requestId"> {
  const { requestId: _id, ...prepared } = parseCommand(text, host);
  return prepared;
}

// The cloud has no labelOrder setting yet (forge-1250), so ready issues stay in key order.
const readyIssues: typeof listIssues = (views, input, now, prefix) =>
  listIssues(views, input, now, prefix, { labelOrder: [] });

const blockedIssues: typeof listIssues = (views, input, now, prefix) =>
  listIssues(views, input, now, prefix, undefined, "blocked");
const staleIssues: typeof listIssues = (views, input, now, prefix) =>
  listIssues(views, input, now, prefix, undefined, "stale");

export interface CommandRun extends CommandHost {
  readonly principal: ReceiptPrincipal;
  readonly storage: DurableStorage;
  /** The server's configured id prefix, as set: readIssue checks it. */
  readonly idPrefix: unknown;
  readonly now: number;
  readonly approvalConfig?: Readonly<Record<string, unknown>>;
  readonly github?: Parameters<typeof admitReceipt>[3];
  /** Throws when the token is no longer valid; a write calls it inside its transaction. */
  readonly recheck: () => void;
  /** When the token expires, in milliseconds. */
  readonly expiresAt?: number | undefined;
  /** Opens the project database for a write; reads never call it. */
  readonly open: () => { db: SqlDatabase; owner: StateOwner };
}

// Each view is built on first use and then kept, so a request that never reaches the work tables
// never probes them.
export function lazyViews(storage: DurableStorage): IssueViews {
  const built: {
    records?: [ReturnType<typeof readOnlyStore>];
    leases?: [ReturnType<typeof readOnlyStore>];
  } = {};
  return {
    get records() {
      return (built.records ??= [
        readOnlyStore(storage, "state_records", RECORD_READS),
      ])[0];
    },
    get leases() {
      return (built.leases ??= [
        readOnlyStore(storage, "state_leases", LEASE_READS),
      ])[0];
    },
  };
}

/**
 * Runs an exposed command and measures the serialized response in UTF-8 bytes.
 * Synchronous except for PR verification, whose coordinator rechecks authority after its awaits.
 */
export const issueWriters = Object.freeze({
  "issue.create": createIssue,
  "issue.comment": commentIssue,
  "issue.update": updateIssue,
  "issue.dep": depIssue,
  "issue.link": linkIssue,
  "issue.close": dispatchClose,
  "issue.claim": claimIssue,
  "issue.renew": renewIssue,
  "issue.release": releaseIssue,
});

function dispatchClose(
  db: SqlDatabase,
  owner: StateOwner,
  call: WriteCall,
  host: CommandRun,
) {
  const { input } = call;
  if (typeof input === "object" && input !== null && "pr" in input)
    return admitReceipt(db, owner, call, githubFor(host));
  return closeIssue(db, owner, call);
}

function githubFor(host: CommandRun) {
  return (
    host.github ?? {
      ...composeGithub(host.approvalConfig, undefined, host.project),
      signal: new AbortController().signal,
      verifierVersion: "1",
    }
  );
}

async function linksWithDeliveryPolicy(host: CommandRun, input: unknown) {
  const links = listLinks(
    lazyViews(host.storage),
    input,
    host.now,
    host.idPrefix as string,
  );
  const github = githubFor(host);
  const binding = github.mergePolicyBinding();
  const result = await github.mergePolicy();
  host.recheck();
  if (!result.ok) throw fail(result.code, result.reason);
  const { owner, repo } = github.repository;
  const { repositoryId, baseBranch } = result.policy;
  const deliveryPolicy = {
    repository: `${owner}/${repo}`,
    repositoryId,
    baseBranch,
  };
  if (
    !isCloudDeliveryPolicy(deliveryPolicy) ||
    result.policy.project !== host.project ||
    github.mergePolicyBinding().some((value, index) => value !== binding[index])
  )
    throw fail("UNAVAILABLE", "The admitted delivery policy is not available");
  return commandResponse("issue.links", { ...links, deliveryPolicy });
}

export function runCommand(
  text: string,
  host: CommandRun,
): Response | Promise<Response> {
  const call = parseCommand(text, host);
  const { requestId, op, input, context } = call;
  if (call.guard)
    throw fail("INPUT_INVALID", "This project does not support command guards");
  if (call.snapshotRev !== undefined)
    throw fail("INPUT_INVALID", "This project does not support snapshot_rev");
  const read =
    op === "issue.show"
      ? readIssue
      : op === "issue.comments"
        ? listComments
        : op === "issue.links"
          ? listLinks
          : op === "issue.list"
            ? (
                views: IssueViews,
                input: unknown,
                now: number,
                prefix: string,
              ) =>
                listIssues(
                  views,
                  input,
                  now,
                  prefix,
                  undefined,
                  undefined,
                  host.project,
                )
            : op === "issue.ready"
              ? readyIssues
              : op === "issue.blocked"
                ? blockedIssues
                : op === "issue.stale"
                  ? staleIssues
                  : undefined;
  const write = Object.hasOwn(issueWriters, op)
    ? issueWriters[op as keyof typeof issueWriters]
    : undefined;
  if (call.includeDeliveryPolicy) return linksWithDeliveryPolicy(host, input);
  let result: unknown;
  if (op === "lane.dispatch") result = dispatchLane(call, host);
  else if (op === "lane.control" || op === "lane.stop" || op === "lane.resume")
    result = laneCommand(call, host);
  else if (write !== undefined) {
    // Both come before the store is opened, so a refusal never sets up or migrates it.
    if (carriesToken(requestId))
      throw fail("INPUT_INVALID", "requestId must not carry a credential");
    host.recheck();
    const scoped = scopeRequestId("command", host.principal, requestId);
    const { db, owner } = host.open();
    guardLegacy(db, requestId, scoped);
    const writeCall = {
      ...(call.replayOnly ? { replayOnly: true as const } : {}),
      requestId,
      principal: host.principal,
      input,
      context,
      device: host.device,
      prefix: host.idPrefix,
      recheck: host.recheck,
      expiresAt: host.expiresAt,
      ...(call.closeRevision === undefined
        ? {}
        : { closeRevision: call.closeRevision }),
    };
    const written = write(db, owner, writeCall, host);
    if (written instanceof Promise)
      return written.then((closed) => commandResponse(op, closed));
    result = written;
  } else if (read !== undefined)
    result = read(
      lazyViews(host.storage),
      input,
      host.now,
      host.idPrefix as string,
    );
  else throw fail("INPUT_INVALID", "Commands are not yet supported in cloud");
  return commandResponse(op, result);
}

function commandResponse(op: string, result: unknown): Response {
  const approvalRequired =
    op === "lane.resume" &&
    typeof result === "object" &&
    result !== null &&
    "request" in result;
  const body = JSON.stringify(
    approvalRequired
      ? {
          ...failure("APPROVAL_REQUIRED", "Fresh owner approval is required"),
          op,
          result,
        }
      : {
          ok: true,
          op,
          status: "OK",
          result,
          warnings: [],
        },
  );
  if (new TextEncoder().encode(body).length > MAX_SHOW_RESPONSE_BYTES)
    throw fail("UNAVAILABLE", "response too large");
  return new Response(body, {
    status: approvalRequired ? 409 : 200,
    headers: { "content-type": "application/json" },
  });
}
