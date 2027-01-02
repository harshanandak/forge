// The async cloud lease client: claim, renew, release and holder over the project's lease routes. It
// reads the stored credential for one exact key, keeps the caller's holder, and hands the request to
// the HTTP adapter. It never writes a credential, opens local state or retries. Nothing calls it yet.
import {
  carriesToken,
  isCloudConnectionFailure,
  INTERNAL_UNAVAILABLE,
} from "../adapters/http/index.ts";
import type {
  HomeCapabilities,
  EditGuard,
  CommandPolicy,
  CloudHttp,
  LeaseRoute,
  LeaseWriteBody,
  RefusalDetails,
} from "../ports/cloud-http.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { storageRefusal } from "../adapters/http/storage-refusal.ts";
import {
  requireWorkCloud,
  type CommandRefusalCode,
  type CommandWire,
  type CloudRefusalReasonId,
} from "../registration.ts";
import type {
  AmbientContext,
  LeaseHolder,
  LeaseRecord,
} from "../generated/types.ts";
import { wireDeviceId } from "./wire-device.ts";
import {
  CloudCommandFailure,
  requireCredential,
  resolveCredential,
  resolveProjectCredential,
  resolveStoredCredential,
} from "./cloud-credential.ts";
import type {
  CredentialKey,
  CredentialStore,
  DeviceCredential,
} from "./cloud-profile.ts";
import type * as State from "../ports/state-protocol.ts";

export interface CloudLeaseOptions {
  /** The exact origin, project UUID and cloud project name the credential was saved under. */
  readonly key: CredentialKey;
  readonly credentials: Pick<CredentialStore, "lookup" | "handles" | "pending">;
  readonly now: () => number;
  readonly http: Pick<
    CloudHttp,
    "origin" | "project" | "leaseWrite" | "leaseHolder" | "command"
  >;
  readonly signal?: AbortSignal;
}
export type ClaimInput = Required<Omit<LeaseWriteBody, "generation">>;
export type RenewInput = Required<LeaseWriteBody>;
export type ReleaseInput = Required<Omit<LeaseWriteBody, "ttlMs">>;
export interface CloudLeaseClient {
  /**
   * A typed command at the project authority. The result is validated by `validate` (the operation's
   * declared output schema, supplied by the caller) and is never returned unvalidated.
   */
  command(
    call: CommandWire,
    validate: (result: unknown) => boolean,
  ): Promise<Record<string, unknown>>;
  claim(input: ClaimInput): Promise<LeaseRecord>;
  renew(input: RenewInput): Promise<LeaseRecord>;
  release(input: ReleaseInput): Promise<LeaseRecord>;
  /** The raw record: `null`, an expired or a released lease is never filtered or treated as a grant. */
  holder(subject: string): Promise<LeaseRecord | null>;
}

const failure = (
  code: string,
  message: string,
  retry: "never" | "safe" | "reconcile_first" = "never",
) => new ForgeFailure({ code, message, retry });
const MISMATCH =
  "This session's device is not the device the stored credential belongs to.";
const UNAVAILABLE = "The Forge cloud gave no usable answer.";

export const invalidCloudInput = "The Forge cloud rejected the command input.";

const refusalMessages = Object.freeze({
  APPROVAL_REQUIRED:
    "Owner approval is still required. Run lane resume without an approval to get a new request.",
  INPUT_INVALID: invalidCloudInput,
  CONTEXT_MISSING: "The request is missing required context.",
  UNKNOWN_COMMAND: "This command is unavailable in the Forge cloud.",
  NOT_FOUND: "The requested item was not found in the Forge cloud.",
  INPUT_CONFLICT: "The request conflicts with current cloud state.",
  RECEIPT_REQUIRED: "A receipt or an explicit exemption is required.",
  RECEIPT_INVALID: "The Forge cloud could not accept the receipt evidence.",
  RECEIPT_HEAD_MISMATCH: "The receipt evidence must cover the merge commit.",
  PR_NOT_MERGED: "The pull request has not merged into its target branch.",
  REVISION_CONFLICT: "Cloud state changed. Read it again before retrying.",
  LEASE_HELD:
    "Another holder has the lease. Read the lease state to reconcile before retrying.",
  CLAIM_BLOCKED: "The issue has unresolved blockers.",
  LEASE_NOT_HELD: "The caller does not hold the lease.",
  LEASE_STALE: "The lease generation is stale.",
  LEASE_EXPIRED: "The lease has expired.",
  INTERNAL: "The Forge cloud encountered an internal error.",
  RATE_LIMITED:
    "The Forge cloud rate limit was reached. Wait up to a minute and try again.",
  UNAVAILABLE: "The Forge cloud is unavailable.",
  AUTH_REQUIRED: "The Forge cloud requires a device credential.",
  AUTH_INVALID:
    "The cloud credential is invalid. It may be for another project; check the project binding or run forge auth login again.",
  AUTH_REVOKED:
    "The cloud credential was revoked. Mint a replacement device credential and reconnect this checkout.",
  AUTH_EXPIRED: "The cloud credential has expired.",
  AUTH_DEVICE_MISMATCH:
    "The cloud credential does not match the device or session. Check FORGE_DEVICE_ID and FORGE_SESSION against the minted credential, then reconnect.",
  AUTH_FORBIDDEN: "The request is forbidden in the Forge cloud.",
} satisfies Record<
  Exclude<CommandRefusalCode, "QUOTA_EXHAUSTED" | "STORAGE_LIMIT_EXCEEDED">,
  string
>);

export {
  CloudCommandFailure,
  requireCredential,
  resolveCredential,
  resolveProjectCredential,
};

function cloudExchange(
  options: Pick<CloudLeaseOptions, "key" | "credentials" | "now" | "signal"> & {
    readonly http: Pick<CloudHttp, "origin" | "project">;
  },
) {
  const { key, credentials, now, http, signal } = options;
  type StoredCredential = DeviceCredential & {
    readonly expired?: ForgeFailure;
  };
  const expiredFailures = new WeakSet<ForgeFailure>();

  async function pendingFor(entry: DeviceCredential) {
    const ref = entry.renewal?.pending ?? credentials.pending?.(key);
    return ref
      ? resolveStoredCredential(
          { ...entry, token: ref },
          credentials.handles,
        ).catch(() => undefined)
      : undefined;
  }

  /** The stored credential for the exact key, and only when the transport is bound to that key. */
  async function stored(forRead = false): Promise<StoredCredential> {
    if (http.origin !== key.origin || http.project !== key.project)
      throw failure(
        "INPUT_INVALID",
        "The cloud transport is bound to a different origin or project than the credential key.",
      );
    try {
      return await resolveCredential(credentials, key, now());
    } catch (error) {
      if (
        forRead &&
        error instanceof ForgeFailure &&
        error.error.code === "AUTH_EXPIRED"
      ) {
        const saved = credentials.lookup(key, -Infinity);
        const next = saved && (await pendingFor(saved));
        if (next) {
          expiredFailures.add(error);
          return { ...next, expired: error };
        }
      }
      throw error;
    }
  }

  /** One request. Whatever the transport throws is rebuilt: only a cancellation keeps its code, never its text. */
  async function exchange<T extends { kind: string }>(
    send: () => Promise<T>,
    unknownRetry: "safe" | "reconcile_first",
    Refusal: typeof ForgeFailure = ForgeFailure,
    operation?: string,
    input?: unknown,
  ): Promise<Extract<T, { kind: "ok" | "approval_required" }>> {
    let result: T;
    try {
      result = await send();
    } catch (error) {
      if (operation === "memory.search" && isCloudConnectionFailure(error))
        throw failure(
          "UNAVAILABLE",
          "The server could not answer. Retry memory search when connected.",
          unknownRetry,
        );
      const stopped =
        error instanceof ForgeFailure &&
        error.error.code === "INVOCATION_CANCELLED";
      if (signal?.aborted === true || stopped)
        throw failure("INVOCATION_CANCELLED", "The request was cancelled.");
      if (error instanceof ForgeFailure && expiredFailures.has(error))
        throw error;
      if (
        error instanceof ForgeFailure &&
        error.error.code === "UNAVAILABLE" &&
        error.error.message === INTERNAL_UNAVAILABLE
      )
        throw failure("UNAVAILABLE", INTERNAL_UNAVAILABLE, unknownRetry);
      throw failure("UNAVAILABLE", UNAVAILABLE, unknownRetry);
    }
    if (result.kind === "ok" || result.kind === "approval_required")
      return result as Extract<T, { kind: "ok" | "approval_required" }>;
    const bad = result as unknown as {
      code: string;
      reasonId?: CloudRefusalReasonId;
      retryAfter?: number;
    } & RefusalDetails;
    const storage = storageRefusal(bad.code, bad.storage, bad.storageMessage);
    if (storage) throw new Refusal(storage);
    const { code, reasonId, retryAfter } = bad;
    const pr =
      typeof input === "object" && input !== null && !Array.isArray(input)
        ? (input as { pr?: unknown }).pr
        : undefined;
    const message =
      code === "RATE_LIMITED" && retryAfter !== undefined
        ? `The Forge cloud rate limit was reached. Wait ${retryAfter} ${retryAfter === 1 ? "second" : "seconds"} and try again.`
        : requireWorkCloud().isCloudRefusalReasonId(reasonId)
          ? typeof pr === "number" &&
            Number.isSafeInteger(pr) &&
            pr > 0 &&
            (reasonId === "receipt.pr_open" ||
              reasonId === "receipt.pr_closed_unmerged")
            ? requireWorkCloud().reasonMessages[reasonId].replace(
                "Pull request ",
                `Pull request #${pr} `,
              )
            : requireWorkCloud().reasonMessages[reasonId]
          : Object.hasOwn(refusalMessages, code)
            ? refusalMessages[code as keyof typeof refusalMessages]
            : "The Forge cloud refused the request.";
    throw new Refusal({
      code,
      message,
      retry:
        code === "UNAVAILABLE" || code === "INTERNAL"
          ? unknownRetry
          : code === "RATE_LIMITED"
            ? "safe"
            : code.startsWith("LEASE_")
              ? "reconcile_first"
              : "never",
      ...(bad.lease === undefined ? {} : { lease: bad.lease }),
      ...(bad.observed === undefined ? {} : { observed: bad.observed }),
      ...(bad.repair === undefined ? {} : { repair: bad.repair }),
    });
  }

  /** The caller's holder in the wire device form; a device that is not the credential's is refused. */
  function wired(holder: LeaseHolder, device: string): LeaseHolder {
    const named = holder.session.device;
    if (named === undefined) return holder;
    if (wireDeviceId(named) !== device)
      throw failure("AUTH_DEVICE_MISMATCH", MISMATCH);
    return { ...holder, session: { ...holder.session, device } };
  }

  /** The caller's context for the wire: this project by name with no root, any named device in wire form. */
  function contextFor(context: AmbientContext, device: string) {
    const named = [context.device?.id, context.session?.device];
    if (named.some((d) => d !== undefined && wireDeviceId(d) !== device))
      throw failure("AUTH_DEVICE_MISMATCH", MISMATCH);
    return {
      ...context,
      project: { id: key.project },
      ...(context.device === undefined ? {} : { device: { id: device } }),
      ...(context.session?.device === undefined
        ? {}
        : { session: { ...context.session, device } }),
    };
  }

  async function retryRead<T extends { kind: string; code?: string }>(
    credential: StoredCredential,
    send: (token: string) => Promise<T>,
  ) {
    const answer = await send(credential.token);
    if (answer.code !== "AUTH_INVALID") return answer;
    let current: StoredCredential;
    try {
      current = await stored(true);
    } catch (error) {
      if (credential.expired) throw credential.expired;
      throw error;
    }
    if (current.id !== credential.id || current.device !== credential.device)
      return answer;
    let next = current.token;
    if (next === credential.token) {
      const resolved = await pendingFor(current);
      if (!resolved || resolved.token === credential.token) {
        if (credential.expired) throw credential.expired;
        return answer;
      }
      next = resolved.token;
    }
    Object.assign(credential, { token: next });
    return send(next);
  }
  return { stored, exchange, wired, contextFor, retryRead };
}

export function createCloudLeaseClient(
  options: CloudLeaseOptions,
): CloudLeaseClient {
  const { key, http, signal } = options;
  const { stored, retryRead, exchange, wired, contextFor } =
    cloudExchange(options);

  async function write(route: LeaseRoute, body: LeaseWriteBody) {
    const { token, device } = await stored();
    const holder = wired(body.holder, device);
    const { lease } = await exchange(
      () => http.leaseWrite(token, route, { ...body, holder }, signal),
      "reconcile_first",
    );
    // A success answer that echoes the presented token is refused whole, as unusable.
    if (lease === null || carriesToken(lease, token))
      throw failure("UNAVAILABLE", UNAVAILABLE, "reconcile_first");
    return lease;
  }

  return {
    async command(call, validate) {
      const unknownRetry = cloudCommandPolicy(call.op).retry;
      const credential = { ...(await stored(unknownRetry === "safe")) };
      const { device } = credential;
      const wire = {
        requestId: call.requestId,
        op: call.op,
        input: call.input,
        ...(call.labelOrder ? { labelOrder: call.labelOrder } : {}),
        context: contextFor(call.context, device),
        ...(call.replayOnly ? { replayOnly: true as const } : {}),
        ...(call.dryRun === undefined ? {} : { dryRun: call.dryRun }),
        ...(call.closeRevision === undefined
          ? {}
          : { closeRevision: call.closeRevision }),
        ...(call.includeDeliveryPolicy === undefined
          ? {}
          : { includeDeliveryPolicy: call.includeDeliveryPolicy }),
      };
      const answer = await exchange(
        () =>
          unknownRetry === "safe"
            ? retryRead(credential, (t) => http.command(t, wire, signal))
            : http.command(credential.token, wire, signal),
        unknownRetry,
        ForgeFailure,
        call.op,
        call.input,
      );
      const { token } = credential;
      const { result } = answer;
      const valid = await Promise.resolve()
        .then(() => {
          if (!call.includeDeliveryPolicy) return validate(result);
          const { deliveryPolicy, ...links } = result;
          return (
            requireWorkCloud().isCloudDeliveryPolicy(deliveryPolicy) &&
            validate(links)
          );
        })
        .catch(() => false);
      if (!valid || carriesToken(result, token))
        throw failure("UNAVAILABLE", UNAVAILABLE, unknownRetry);
      if (answer.kind === "approval_required") {
        const input = call.input as {
          all?: true;
          id?: string;
          approval?: unknown;
        };
        const scope = result.scope as { all?: true; id?: string } | undefined;
        const expiresAt = Date.parse(String(result.expiresAt));
        const expected =
          typeof input?.id === "string"
            ? input.id.replace(/^.*-/, "work-")
            : undefined;
        if (
          call.op !== "lane.resume" ||
          input?.approval !== undefined ||
          Object.keys(result).sort().join() !== "expiresAt,request,scope" ||
          !(expiresAt > options.now()) ||
          typeof result.request !== "string" ||
          (input?.all === true
            ? scope?.all !== true
            : expected === undefined || scope?.id !== expected)
        )
          throw failure("UNAVAILABLE", UNAVAILABLE, unknownRetry);
        const deadline = new Date(expiresAt)
          .toISOString()
          .replace("T", " ")
          .replace(/:00\.000Z$|\.000Z$|Z$/, " UTC");
        const target =
          input?.all === true ? "all stopped lanes" : `lane ${expected}`;
        const ask = `Resume ${target} in Forge project ${key.project}? Forge can dispatch work and start spending calls and time again. Please reply here before ${deadline}.`;
        throw new CloudCommandFailure({ ...result, ask });
      }
      if (call.op === "lane.resume" && "request" in result)
        throw failure("UNAVAILABLE", UNAVAILABLE, unknownRetry);
      return result;
    },
    claim: (input) => write("claim", input),
    renew: (input) => write("renew", input),
    release: (input) => write("release", input),
    async holder(subject) {
      const credential = { ...(await stored(true)) };
      const { lease } = await exchange(
        () =>
          retryRead(credential, (t) => http.leaseHolder(t, subject, signal)),
        "safe",
      );
      if (carriesToken(lease, credential.token))
        throw failure("UNAVAILABLE", UNAVAILABLE, "safe");
      return lease;
    },
  };
}

export interface CloudRecordOptions extends Omit<CloudLeaseOptions, "http"> {
  readonly http: Pick<
    CloudHttp,
    "origin" | "project" | "stateRead" | "stateCommit"
  >;
}
export interface CloudRecordClient {
  read(call: State.StateReadRequest): Promise<State.StateReadResult>;
  /** Observe only the token id from the same lookup, immediately before transport entry. */
  commit(
    call: State.StateCommitRequest,
    principal?: (id: string) => void,
  ): Promise<State.StateCommitResult>;
}

/** A decoded refusal for this attempt, not proof that an earlier attempt did not commit. */
export class CloudRecordRefusal extends ForgeFailure {}

/** One bound project's checked record transport, with no local state or automatic resend. */
export function createCloudRecordClient(
  options: CloudRecordOptions,
): CloudRecordClient {
  const { http, signal } = options;
  const { stored, retryRead, exchange, contextFor } = cloudExchange(options);
  const unknownCommit = () =>
    new ForgeFailure({
      code: "UNAVAILABLE",
      message:
        "Commit acceptance is unknown; reconciliation required with the exact request and request ID.",
      retry: "reconcile_first",
    });
  return {
    async read(call) {
      const credential = { ...(await stored(true)) };
      const { device } = credential;
      const body = { ...call, context: contextFor(call.context, device) };
      const { result } = await exchange(
        () => retryRead(credential, (t) => http.stateRead(t, body, signal)),
        "safe",
        CloudRecordRefusal,
      );
      if (carriesToken(result, credential.token))
        throw failure("UNAVAILABLE", UNAVAILABLE, "safe");
      return result;
    },
    async commit(call, principal) {
      const { token, device, id } = await stored();
      const body = { ...call, context: contextFor(call.context, device) };
      if (signal?.aborted === true)
        throw failure("INVOCATION_CANCELLED", "The request was cancelled.");
      try {
        const { result } = await exchange(
          () => {
            principal?.(id);
            return http.stateCommit(token, body, signal);
          },
          "reconcile_first",
          CloudRecordRefusal,
        );
        if (carriesToken(result, token)) throw unknownCommit();
        return result;
      } catch (error) {
        if (
          error instanceof ForgeFailure &&
          !(error instanceof CloudRecordRefusal) &&
          (error.error.code === "UNAVAILABLE" ||
            error.error.code === "INVOCATION_CANCELLED")
        )
          throw unknownCommit();
        throw error;
      }
    },
  };
}

export function cloudCommandPolicy(op: string): CommandPolicy {
  return requireWorkCloud().cloudCommandPolicy(op);
}

type ProbeResult =
  | { kind: "supported"; value: HomeCapabilities }
  | { kind: "unsupported" | "sign_in_ended" | "unavailable" };
type EditResult =
  | { kind: "accepted"; result: Record<string, unknown> }
  | { kind: "refused"; reason?: string }
  | { kind: "sign_in_ended" | "not_reached" | "unknown" }
  | { kind: "epoch_changed" | "deadline_passed" };
type StoredCommand = Pick<CommandWire, "requestId" | "input" | "context"> & {
  op: "issue.create" | "issue.comment" | "memory.add";
};
function ended(error: unknown) {
  return error instanceof ForgeFailure && error.error.code.startsWith("AUTH_");
}
export interface StoredEditClient {
  probe(): Promise<ProbeResult>;
  send(
    call: StoredCommand,
    guard: EditGuard,
    validate: (result: unknown) => boolean,
  ): Promise<EditResult>;
}
const terminal = new Set(["AUTH_INVALID", "AUTH_REVOKED", "AUTH_EXPIRED"]);
export function createStoredEditClient(
  options: CloudLeaseOptions & {
    http: Pick<CloudHttp, "capabilities">;
    refusedCredential?: (credential: DeviceCredential, code: string) => void;
  },
): StoredEditClient {
  const { stored, retryRead, contextFor } = cloudExchange(options);
  const { http, signal } = options;
  return {
    async probe(): Promise<ProbeResult> {
      try {
        const timeout = AbortSignal.timeout(3000);
        const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const credential = { ...(await stored(true)) };
        const answer = await retryRead(credential, (t) =>
          http.capabilities(t, limit),
        );
        if (answer.kind === "refused") {
          if (terminal.has(answer.code))
            options.refusedCredential?.(credential, answer.code);
          return {
            kind: answer.code.startsWith("AUTH_")
              ? "sign_in_ended"
              : "unavailable",
          };
        }
        if (
          answer.kind === "supported" &&
          carriesToken(answer.value, credential.token)
        )
          return { kind: "unsupported" };
        return answer;
      } catch (error) {
        return { kind: ended(error) ? "sign_in_ended" : "unavailable" };
      }
    },
    async send(
      call: StoredCommand,
      guard: EditGuard,
      validate: (result: unknown) => boolean,
    ): Promise<EditResult> {
      let sent = false;
      try {
        const credential = await stored();
        const { token, device } = credential;
        const { requestId, op, input } = call;
        if (
          !["issue.create", "issue.comment", "memory.add"].includes(op) ||
          typeof guard?.epoch !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(guard.epoch) ||
          !Number.isSafeInteger(guard.deadline) ||
          guard.deadline < 0
        )
          return { kind: "refused" };
        const context = contextFor(call.context, device);
        if (signal?.aborted) return { kind: "not_reached" };
        sent = true;
        const answer = await http.command(
          token,
          {
            requestId,
            op,
            input,
            context,
            guard: { epoch: guard.epoch, deadline: guard.deadline },
          },
          signal,
        );
        if (answer.kind === "refused") {
          if (answer.code === "INPUT_CONFLICT") {
            if (answer.reasonId === "guard.epoch_changed")
              return { kind: "epoch_changed" };
            if (answer.reasonId === "guard.deadline_passed")
              return { kind: "deadline_passed" };
          }
          const { code, reasonId } = answer;
          const refused = () => {
            if (op !== "issue.create") return { kind: "refused" as const };
            const reason = requireWorkCloud().isCloudRefusalReasonId(reasonId)
              ? requireWorkCloud().reasonMessages[reasonId]
              : Object.hasOwn(refusalMessages, code)
                ? refusalMessages[code as keyof typeof refusalMessages]
                : (storageRefusal(code, answer.storage)?.message ??
                  "Home refused the command");
            return { kind: "refused" as const, reason };
          };
          if (
            answer.code === "AUTH_FORBIDDEN" ||
            answer.code === "AUTH_DEVICE_MISMATCH"
          )
            return refused();
          if (terminal.has(answer.code))
            options.refusedCredential?.(credential, answer.code);
          if (answer.code.startsWith("AUTH_")) return { kind: "sign_in_ended" };
          return ["INTERNAL", "UNAVAILABLE", "RATE_LIMITED"].includes(code)
            ? { kind: "unknown" }
            : refused();
        }
        if (
          answer.kind !== "ok" ||
          carriesToken(answer.result, token) ||
          !validate(answer.result)
        )
          return { kind: "unknown" };
        return { kind: "accepted", result: answer.result };
      } catch (error) {
        if (sent) return { kind: "unknown" };
        if (
          error instanceof ForgeFailure &&
          error.error.code === "AUTH_DEVICE_MISMATCH"
        )
          return { kind: "refused" };
        return { kind: ended(error) ? "sign_in_ended" : "not_reached" };
      }
    },
  };
}
