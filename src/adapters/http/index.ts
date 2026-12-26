// Outbound HTTPS to one Forge cloud origin and project: the device login routes and the lease routes.
// It follows no redirect, sends a bearer token only on a lease request and only in the Authorization
// header, bounds every request by a deadline and a size, and never repeats server text or the token.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import {
  checkedCloudRefusalReason,
  type CloudRefusalReasonId,
} from "../../blocks/work/cloud-refusal.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import { parseUntrustedJson } from "../../contract/untrusted.ts";
import { parseRestoreJson } from "../../core/state/restore-json.ts";
import type * as State from "../../ports/state-protocol.ts";
import { decodeState, type StateAnswer } from "./state-response.ts";
import { validateLeaseRecord } from "../../generated/validators.ts";
import {
  conflictOf,
  refusalDetails,
  type RefusalDetails,
} from "./command-refusal.ts";
import {
  invalid as inputInvalid,
  validateProject,
  validateStoredOrigin,
} from "./origin.ts";
export {
  validateOrigin,
  validateProject,
  validateRemoteOrigin,
  validateStoredOrigin,
  isPrivateOriginHost,
} from "./origin.ts";
export { carriesToken } from "./command-refusal.ts";
export type { Blocker, RefusalDetails } from "./command-refusal.ts";
import type {
  AmbientContext,
  LeaseConflict,
  LeaseHolder,
  LeaseRecord,
} from "../../generated/types.ts";

export interface CloudRequestInit {
  readonly method: "POST" | "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly redirect: "manual";
  readonly signal: AbortSignal;
}
export type CloudFetch = (
  url: string,
  init: CloudRequestInit,
) => Promise<Response>;

export interface LoginChallenge {
  readonly scope?: unknown;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly expiresIn: number;
  readonly interval: number;
  readonly device: string;
}
export type StartResult =
  | { readonly kind: "started"; readonly challenge: LoginChallenge }
  | {
      readonly kind: "refused";
      readonly error: string;
      readonly interval?: number;
    };
export type PollResult =
  | { readonly kind: "credential"; readonly credential: string }
  | {
      readonly kind: "refused";
      readonly error: string;
      readonly interval?: number;
    };

export interface CloudHttpOptions {
  readonly origin: string;
  readonly project: string;
  readonly fetch?: CloudFetch;
  /** Explicit deadline for every route, headers and body together. */
  readonly timeoutMs?: number;
  /** Largest response body accepted. */
  readonly maxBytes?: number;
  /** Largest command response accepted: the server's 1 MiB show-envelope cap. */
  readonly commandMaxBytes?: number;
}
export type LeaseRoute = "claim" | "renew" | "release";
export interface LeaseWriteBody {
  readonly subject: string;
  readonly holder: LeaseHolder;
  readonly requestId: string;
  readonly ttlMs?: number;
  readonly generation?: number;
}
export type LeaseRefusalCode = keyof typeof REFUSAL_STATUS;
/** A write always carries a lease; a holder read may carry `null`, an expired or a released record. */
export type LeaseResult =
  | { readonly kind: "ok"; readonly lease: LeaseRecord | null }
  | {
      readonly kind: "refused";
      readonly code: LeaseRefusalCode;
      /** Present for the four LEASE_* refusals, with the details the server named. */
      readonly lease?: LeaseConflict;
    };
/** What a typed command sends; the adapter sends exactly these fields. */
export interface CommandWire {
  readonly requestId: string;
  readonly op: string;
  readonly input: unknown;
  readonly context: AmbientContext;
  readonly dryRun?: boolean;
  readonly closeRevision?: number | "replay";
  readonly includeDeliveryPolicy?: true;
}
export type CommandRefusalCode = keyof typeof COMMAND_STATUS;
export type CommandResult =
  | { readonly kind: "ok"; readonly result: Record<string, unknown> }
  | {
      readonly kind: "approval_required";
      readonly result: Record<string, unknown>;
    }
  | ({
      readonly kind: "refused";
      readonly code: CommandRefusalCode;
      readonly reasonId?: CloudRefusalReasonId;
      readonly retryAfter?: number;
    } & RefusalDetails);
type Answer = {
  status: number;
  value: Record<string, unknown>;
  retryAfter?: number;
};
export type DeviceProof = (
  origin: string,
  project: string,
  nonce?: string,
) => string;
export interface CloudHttp {
  /** The validated origin and project every request of this adapter goes to. */
  readonly origin: string;
  readonly project: string;
  loginStart(
    device: string,
    signal?: AbortSignal,
    session?: string,
    fanout?: boolean,
    deviceKeyId?: string,
  ): Promise<StartResult>;
  loginPoll(deviceCode: string, signal?: AbortSignal): Promise<PollResult>;
  leaseWrite(
    token: string,
    route: LeaseRoute,
    body: LeaseWriteBody,
    signal?: AbortSignal,
    proof?: DeviceProof,
  ): Promise<LeaseResult>;
  leaseHolder(
    token: string,
    subject: string,
    signal?: AbortSignal,
    proof?: DeviceProof,
  ): Promise<LeaseResult>;
  command(
    token: string,
    body: CommandWire,
    signal?: AbortSignal,
    proof?: DeviceProof,
  ): Promise<CommandResult>;
  stateRead(
    token: string,
    body: State.StateReadRequest,
    signal?: AbortSignal,
    proof?: DeviceProof,
  ): Promise<StateAnswer<State.StateReadResult>>;
  stateCommit(
    token: string,
    body: State.StateCommitRequest,
    signal?: AbortSignal,
    proof?: DeviceProof,
  ): Promise<StateAnswer<State.StateCommitResult>>;
}

type ReadResult =
  | { readonly done: true; readonly value?: undefined }
  | { readonly done: false; readonly value: Uint8Array };
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/;
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXYZ]{4}-[BCDFGHJKLMNPQRSTVWXYZ]{4}$/;
const MAX_CREDENTIAL = 16_384;
const TOKEN = /^fct_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/;
// The refusals a lease route sends, each with the one status the Worker gives it.
const REFUSAL_STATUS = {
  QUOTA_EXHAUSTED: 503,
  STORAGE_LIMIT_EXCEEDED: 503,
  LEASE_HELD: 409,
  LEASE_STALE: 409,
  LEASE_NOT_HELD: 409,
  LEASE_EXPIRED: 409,
  INPUT_CONFLICT: 409,
  INPUT_INVALID: 400,
  AUTH_REQUIRED: 401,
  AUTH_INVALID: 401,
  AUTH_REVOKED: 401,
  AUTH_EXPIRED: 401,
  AUTH_DEVICE_MISMATCH: 403,
} as const;
// The refusals the command route sends, each with the one status the Worker gives it.
export const COMMAND_STATUS = {
  QUOTA_EXHAUSTED: 503,
  RATE_LIMITED: 429,
  STORAGE_LIMIT_EXCEEDED: 503,
  APPROVAL_REQUIRED: 409,
  INPUT_INVALID: 400,
  CONTEXT_MISSING: 400,
  UNKNOWN_COMMAND: 404,
  NOT_FOUND: 404,
  INPUT_CONFLICT: 409,
  RECEIPT_REQUIRED: 400,
  RECEIPT_INVALID: 400,
  RECEIPT_HEAD_MISMATCH: 409,
  PR_NOT_MERGED: 409,
  REVISION_CONFLICT: 409,
  LEASE_HELD: 409,
  CLAIM_BLOCKED: 409,
  LEASE_NOT_HELD: 409,
  LEASE_STALE: 409,
  LEASE_EXPIRED: 409,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  AUTH_REQUIRED: 401,
  AUTH_INVALID: 401,
  AUTH_REVOKED: 401,
  AUTH_EXPIRED: 401,
  AUTH_DEVICE_MISMATCH: 403,
  AUTH_FORBIDDEN: 403,
} as const;
/** Refusal names the Worker is known to send; any other name is reported as "unknown". */
const REFUSALS = new Set([
  "QUOTA_EXHAUSTED",
  "STORAGE_LIMIT_EXCEEDED",
  "authorization_pending",
  "slow_down",
  "expired_token",
  "access_denied",
  "invalid_grant",
  "invalid_user_code",
  "rate_limited",
  "capacity_exceeded",
  "issuance_failed",
  "unavailable",
  "AUTH_FORBIDDEN",
  "AUTH_CONFIG_UNAVAILABLE",
  "AUTH_REQUIRED",
  "AUTH_INVALID",
  "INPUT_INVALID",
  "UNKNOWN_COMMAND",
]);

type Retry = "never" | "safe" | "reconcile_first";
export const INTERNAL_UNAVAILABLE = "The Forge cloud had an internal error.";
const CLOUD_READ_OPS = new Set(
  "issue.show issue.orient issue.comments issue.links issue.list issue.preflight issue.ready issue.blocked issue.stale lane.control memory.search memory.show decision.list cloud.memory-list cloud.decision-show cloud.block-list cloud.block-show cloud.head-show".split(
    " ",
  ),
);
export const unknownCloudRetry = (op: string): "safe" | "reconcile_first" =>
  CLOUD_READ_OPS.has(op) ? "safe" : "reconcile_first";

// The failures this adapter made itself. A ForgeFailure from anywhere else, such as the transport
// or its stream, is not passed on: its text could hold the bearer token.
const own = new WeakSet<ForgeFailure>();
const connectionFailures = new WeakSet<ForgeFailure>();
export const isCloudConnectionFailure = (error: unknown): boolean =>
  error instanceof ForgeFailure && connectionFailures.has(error);
const mine = (failure: ForgeFailure): ForgeFailure => (
  own.add(failure),
  failure
);
const invalid = (message: string): ForgeFailure => mine(inputInvalid(message));
const unavailable = (why: string, retry: Retry = "never"): ForgeFailure =>
  mine(
    new ForgeFailure({
      code: "UNAVAILABLE",
      message: `The Forge cloud gave no usable answer: ${why}.`,
      retry,
    }),
  );
const cancelled = (): ForgeFailure =>
  mine(
    new ForgeFailure({
      code: "INVOCATION_CANCELLED",
      message: "The request was cancelled.",
      retry: "never",
    }),
  );

/** Node's https module never follows a redirect, so a 3xx arrives as an ordinary response. */
export const defaultCloudFetch: CloudFetch = (url, init) =>
  new Promise<Response>((resolve, reject) => {
    const transport = url.startsWith("https:") ? httpsRequest : httpRequest;
    const req = transport(
      url,
      {
        method: init.method,
        headers: {
          ...init.headers,
          ...(init.body === undefined
            ? {}
            : { "content-length": String(Buffer.byteLength(init.body)) }),
        },
        signal: init.signal,
        agent: false,
      },
      (res) => {
        try {
          const status = res.statusCode ?? 0;
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers))
            if (value !== undefined)
              headers.set(
                name,
                Array.isArray(value) ? value.join(", ") : value,
              );
          if (status === 204 || status === 205 || status === 304) {
            res.resume();
            resolve(new Response(null, { status, headers }));
          } else
            resolve(new Response(Readable.toWeb(res), { status, headers }));
        } catch (error) {
          res.destroy();
          reject(error instanceof Error ? error : new Error("response"));
        }
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });

/** Reads at most `max` bytes, giving up at the signal, and cancels the stream however it ends. */
async function readBody(
  response: Response,
  max: number,
  signal: AbortSignal,
): Promise<string> {
  if (Number(response.headers.get("content-length")) > max) {
    void response.body?.cancel().catch(() => undefined);
    throw unavailable("the response is too large");
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  let onAbort: () => void = () => undefined;
  const stop = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  stop.catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk: ReadResult = await Promise.race([reader.read(), stop]);
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > max) throw unavailable("the response is too large");
      chunks.push(chunk.value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw unavailable("the response is not text");
  }
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const integer = (
  value: unknown,
  min: number,
  max: number,
): number | undefined =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= min &&
  value <= max
    ? value
    : undefined;

/** A refusal's name from the fixed vocabulary, and its interval when it is a sane one. */
function refusal(body: Record<string, unknown>) {
  const error = body.error;
  const name = typeof error === "string" ? error : object(error)?.code;
  if (typeof name !== "string")
    throw unavailable("the answer has no known shape");
  const interval = integer(body.interval, 1, 300);
  return {
    kind: "refused" as const,
    error: REFUSALS.has(name) ? name : "unknown",
    ...(interval === undefined ? {} : { interval }),
  };
}

/** A lease route's `{ ok, value }` or `{ ok, error }` envelope; anything that contradicts itself is unavailable. */
function decodeLease(
  { status, value: body }: Answer,
  subject: string,
  writes: boolean,
): LeaseResult {
  const retry = writes ? "reconcile_first" : "safe";
  const bad = () => unavailable("the lease answer failed its checks", retry);
  // Exactly { ok, value } or { ok, error }: an envelope that carries both is contradictory.
  const keys = Object.keys(body).sort().join();
  if (keys !== (body.ok === true ? "ok,value" : "error,ok")) throw bad();
  if (body.ok === true) {
    if (status !== 200) throw bad();
    if (body.value === null && !writes) return { kind: "ok", lease: null };
    const checked = validateLeaseRecord(body.value);
    if (!checked.ok || checked.value.subject !== subject) throw bad();
    return { kind: "ok", lease: checked.value };
  }
  const error = object(body.error);
  const code = error?.code as LeaseRefusalCode;
  if (
    body.ok !== false ||
    typeof code !== "string" ||
    !Object.hasOwn(REFUSAL_STATUS, code) ||
    REFUSAL_STATUS[code] !== status
  )
    throw bad();
  if (!code.startsWith("LEASE_")) return { kind: "refused", code };
  const lease = conflictOf(error?.lease, subject);
  if (lease === undefined) throw bad();
  return { kind: "refused", code, lease };
}

/** A command answer: exactly { ok, op, status, result, warnings } or { ok, status, error, warnings }. Only the result, or the error code with its checked details, is kept. */
function parseRetryAfter(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  return seconds >= 1 && seconds <= 60 ? seconds : undefined;
}

function decodeCommand(
  { status, value: body, retryAfter }: Answer,
  call: CommandWire,
  token: string,
): CommandResult {
  const { op } = call;
  const retry = unknownCloudRetry(op);
  const bad = () => unavailable("the command answer failed its checks", retry);
  const keys = Object.keys(body).sort().join();
  const result = object(body.result);
  if (body.ok === true) {
    if (status !== 200 || keys !== "ok,op,result,status,warnings") throw bad();
    if (body.op !== op || body.status !== "OK" || result === undefined)
      throw bad();
    if (!Array.isArray(body.warnings)) throw bad();
    return { kind: "ok", result };
  }
  const error = object(body.error);
  const code = error?.code as CommandRefusalCode;
  const linked =
    code === "APPROVAL_REQUIRED" &&
    keys === "error,ok,op,result,status,warnings";
  const bare = keys === "error,ok";
  if (
    body.ok === false &&
    bare &&
    code === "INTERNAL" &&
    status === COMMAND_STATUS.INTERNAL
  )
    throw mine(
      new ForgeFailure({
        code: "UNAVAILABLE",
        message: INTERNAL_UNAVAILABLE,
        retry,
      }),
    );
  if (
    body.ok !== false ||
    (!bare &&
      ((keys !== "error,ok,status,warnings" && !linked) ||
        body.status !== "FAIL" ||
        !Array.isArray(body.warnings))) ||
    typeof code !== "string" ||
    !Object.hasOwn(COMMAND_STATUS, code) ||
    COMMAND_STATUS[code] !== status ||
    (bare && code === "INTERNAL")
  )
    throw bad();
  if (linked) {
    if (op !== "lane.resume" || body.op !== op || result === undefined)
      throw bad();
    return { kind: "approval_required", result };
  }
  const { reasonId: wireReasonId, ...errorDetails } = error ?? {};
  const details = refusalDetails(code, call, errorDetails, token);
  if (details === undefined) throw bad();
  const reasonId = checkedCloudRefusalReason(wireReasonId, code, op);
  const refused = {
    kind: "refused" as const,
    code,
    ...details,
    ...(code === "RATE_LIMITED" && retryAfter !== undefined
      ? { retryAfter }
      : {}),
  };
  return reasonId === undefined ? refused : { ...refused, reasonId };
}

export function createCloudHttp(options: CloudHttpOptions): CloudHttp {
  const origin = validateStoredOrigin(options.origin);
  const project = validateProject(options.project);
  const send = options.fetch ?? defaultCloudFetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? 65_536;
  const commandMax = options.commandMaxBytes ?? 1_048_576;

  async function exchange(
    method: "POST" | "GET",
    path: string,
    body: string | undefined,
    token: string | undefined,
    caller: AbortSignal | undefined,
    limit = maxBytes,
    retry: Retry = "never",
    proof?: DeviceProof,
  ): Promise<Answer> {
    // Commands include the server's GitHub read plus policy, commit and transport work.
    const deadline = AbortSignal.timeout(
      path === "command" ? (options.timeoutMs ?? 30_000) : timeoutMs,
    );
    const signal =
      caller === undefined ? deadline : AbortSignal.any([caller, deadline]);
    let onAbort: () => void = () => undefined;
    const stop = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      signal.throwIfAborted();
      const init: CloudRequestInit = {
        method,
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal,
      };
      const url = `${origin}/p/${project}/${path}`;
      const pending = send(url, init);
      void pending.then(
        (response) => {
          if (signal.aborted)
            void response.body?.cancel().catch(() => undefined);
        },
        () => undefined,
      );
      let response = await Promise.race([pending, stop]);
      if (
        response.status === 403 &&
        response.headers.get("X-Forge-Sign-In") === "required" &&
        proof &&
        token
      ) {
        void response.body?.cancel().catch(() => undefined);
        const binding = await challengeProof(
          origin,
          project,
          token,
          proof,
          signal,
          send,
        );
        response = await Promise.race([
          send(url, {
            ...init,
            headers: { ...init.headers, "X-Forge-Binding": binding },
          }),
          stop,
        ]);
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        throw unavailable("a redirect was refused");
      }
      let parsed: unknown;
      try {
        const text = await readBody(response, limit, signal);
        if (path.startsWith("state/")) {
          const checked = parseUntrustedJson(
            text,
            {
              maxBytes: limit,
              maxDepth: 64,
              maxNodes: 100_000,
              maxStringLength: limit,
            },
            (v) => {
              if (typeof v === "number" && !Number.isFinite(v))
                throw unavailable("the answer has invalid numbers");
            },
          );
          if (!checked.ok) throw unavailable("the answer exceeds JSON limits");
          parsed = parseRestoreJson(text);
        } else parsed = JSON.parse(text);
      } catch (error) {
        if (error instanceof ForgeFailure) throw error;
        if (signal.aborted) throw error;
        throw unavailable("the answer is not JSON");
      }
      const value = object(parsed);
      if (value === undefined) throw unavailable("the answer is not an object");
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      return {
        status: response.status,
        value,
        ...(retryAfter === undefined ? {} : { retryAfter }),
      };
    } catch (error) {
      if (caller?.aborted === true) throw cancelled();
      if (error instanceof ForgeFailure && own.has(error))
        throw error.error.code === "UNAVAILABLE"
          ? mine(new ForgeFailure({ ...error.error, retry }))
          : error;
      const failure = unavailable(
        deadline.aborted ? "the request timed out" : "the request failed",
        retry,
      );
      connectionFailures.add(failure);
      throw failure;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
  const post = async (
    route: "loginstart" | "loginpoll",
    body: Readonly<Record<string, string | boolean>>,
    caller: AbortSignal | undefined,
  ) =>
    (await exchange("POST", route, JSON.stringify(body), undefined, caller))
      .value;
  async function lease(
    token: string,
    path: string,
    body: string | undefined,
    subject: string,
    caller: AbortSignal | undefined,
    proof?: DeviceProof,
  ): Promise<LeaseResult> {
    if (!TOKEN.test(token))
      throw invalid("the device token is not well formed");
    const method = body === undefined ? "GET" : "POST";
    const retry = body === undefined ? "safe" : "reconcile_first";
    const answer = await exchange(
      method,
      path,
      body,
      token,
      caller,
      maxBytes,
      retry,
      proof,
    );
    return decodeLease(answer, subject, body !== undefined);
  }
  async function state<
    T extends State.StateReadResult | State.StateCommitResult,
  >(
    token: string,
    body: State.StateReadRequest | State.StateCommitRequest,
    signal?: AbortSignal,
    proof?: DeviceProof,
  ): Promise<StateAnswer<T>> {
    if (!TOKEN.test(token))
      throw invalid("the device token is not well formed");
    const wire = JSON.stringify(body);
    const call = JSON.parse(wire) as typeof body;
    const retry = call.kind === "read" ? "safe" : "reconcile_first";
    const answer = await exchange(
      "POST",
      `state/${call.kind}`,
      wire,
      token,
      signal,
      Math.min(commandMax, 1_048_576),
      retry,
      proof,
    );
    try {
      return decodeState<T>(answer.status, answer.value, call, project, token);
    } catch (error) {
      if (error instanceof ForgeFailure && error.error.code === "UNAVAILABLE")
        throw mine(new ForgeFailure({ ...error.error, retry }));
      throw error;
    }
  }

  return {
    origin,
    project,
    stateRead: (token, body, signal) =>
      state<State.StateReadResult>(token, body, signal),
    stateCommit: (token, body, signal) =>
      state<State.StateCommitResult>(token, body, signal),
    async loginStart(device, signal, session, fanout, deviceKeyId) {
      const body = await post(
        "loginstart",
        {
          device,
          ...(session === undefined ? {} : { session }),
          ...(fanout === true ? { fanout } : {}),
          ...(deviceKeyId ? { deviceKeyId } : {}),
        },
        signal,
      );
      if (body.ok !== true) return refusal(body);
      const challenge = {
        deviceCode: body.device_code,
        userCode: body.user_code,
        expiresIn: integer(body.expires_in, 1, 3_600),
        interval: integer(body.interval, 1, 300),
        device: body.device,
      };
      if (
        typeof challenge.deviceCode !== "string" ||
        !DEVICE_CODE.test(challenge.deviceCode) ||
        typeof challenge.userCode !== "string" ||
        !USER_CODE.test(challenge.userCode) ||
        challenge.expiresIn === undefined ||
        challenge.interval === undefined ||
        (body.verification_uri !== "/device" &&
          body.verification_uri !== `/p/${project}/device`) ||
        body.project !== project ||
        challenge.device !== device ||
        body.session !== session
      )
        throw unavailable("the login answer failed its checks");
      return {
        kind: "started",
        challenge: {
          ...(body.scope === undefined ? {} : { scope: body.scope }),
          deviceCode: challenge.deviceCode,
          userCode: challenge.userCode,
          expiresIn: challenge.expiresIn,
          interval: challenge.interval,
          device,
        },
      };
    },
    async loginPoll(deviceCode, signal) {
      const body = await post("loginpoll", { device_code: deviceCode }, signal);
      if (body.ok !== true) return refusal(body);
      if (
        typeof body.credential !== "string" ||
        body.credential.length > MAX_CREDENTIAL
      )
        throw unavailable("the login answer failed its checks");
      return { kind: "credential", credential: body.credential };
    },
    leaseWrite: (token, route, body, signal, proof) =>
      lease(token, route, JSON.stringify(body), body.subject, signal, proof),
    leaseHolder: (token, subject, signal, proof) =>
      lease(
        token,
        `holder?subject=${encodeURIComponent(subject)}`,
        undefined,
        subject,
        signal,
        proof,
      ),
    async command(token, body, signal, proof) {
      if (!TOKEN.test(token))
        throw invalid("the device token is not well formed");
      const wire = JSON.stringify(body);
      const answer = await exchange(
        "POST",
        "command",
        wire,
        token,
        signal,
        commandMax,
        unknownCloudRetry(body.op),
        proof,
      );
      return decodeCommand(answer, body, token);
    },
  };
}

export async function challengeProof(
  origin: string,
  project: string,
  token: string,
  proof: DeviceProof,
  signal: AbortSignal,
  send: CloudFetch = defaultCloudFetch,
): Promise<string> {
  const response = await send(`${origin}/p/${project}/bindingchallenge`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "X-Forge-Binding": proof(origin, project),
    },
    signal,
    redirect: "manual",
  });
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => undefined);
    throw unavailable("Sign in again with forge auth login.");
  }
  const nonce = object(
    JSON.parse(await readBody(response, 512, signal)),
  )?.nonce;
  if (typeof nonce !== "string" || !/^[0-9a-f-]{36}$/.test(nonce))
    throw unavailable("Invalid challenge");
  return proof(origin, project, nonce);
}
