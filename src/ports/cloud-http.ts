import type { HomeStart } from "../contract/home-start.ts";
import type {
  AmbientContext,
  LeaseConflict,
  LeaseHolder,
  LeaseRecord,
} from "../generated/types.ts";
import type * as State from "./state-protocol.ts";

export interface StorageDetails {
  readonly dimension: string;
  readonly usedBytes: number;
  readonly limitBytes: number;
  readonly buckets: number;
  readonly fillBytes: number;
}

export interface Blocker {
  readonly id: string;
  readonly holder?: LeaseHolder;
  readonly holderUnverified?: true;
}
export interface RefusalDetails {
  readonly lease?: LeaseConflict;
  readonly observed?: { readonly blockers: readonly Blocker[] };
  readonly repair?: string;
  readonly storageMessage?: string;
  readonly storage?: StorageDetails;
}

export type StateAnswer<T> =
  | { readonly kind: "ok"; readonly result: T }
  | {
      readonly kind: "refused";
      readonly code: string;
      readonly lease?: LeaseConflict;
    };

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
  | { readonly kind: "grant"; readonly grant: string }
  | { readonly kind: "credential"; readonly credential: string }
  | {
      readonly kind: "refused";
      readonly error: string;
      readonly interval?: number;
    };

export type LeaseRoute = "claim" | "renew" | "release";
export interface LeaseWriteBody {
  readonly subject: string;
  readonly holder: LeaseHolder;
  readonly requestId: string;
  readonly ttlMs?: number;
  readonly generation?: number;
}
export type LeaseRefusalCode =
  | "QUOTA_EXHAUSTED"
  | "STORAGE_LIMIT_EXCEEDED"
  | "LEASE_HELD"
  | "LEASE_STALE"
  | "LEASE_NOT_HELD"
  | "LEASE_EXPIRED"
  | "INPUT_CONFLICT"
  | "INPUT_INVALID"
  | "AUTH_REQUIRED"
  | "AUTH_INVALID"
  | "AUTH_REVOKED"
  | "AUTH_EXPIRED"
  | "AUTH_DEVICE_MISMATCH";
export type LeaseResult =
  | { readonly kind: "ok"; readonly lease: LeaseRecord | null }
  | {
      readonly kind: "refused";
      readonly code: LeaseRefusalCode;
      readonly lease?: LeaseConflict;
    };
export interface CommandPolicy {
  readonly retry: "safe" | "reconcile_first";
  readonly reason: (
    id: unknown,
    code: string,
    intent: boolean,
    guarded: boolean,
  ) => string | undefined;
}
export type CommandResult =
  | { readonly kind: "ok"; readonly result: Record<string, unknown> }
  | {
      readonly kind: "approval_required";
      readonly result: Record<string, unknown>;
    }
  | ({
      readonly kind: "refused";
      readonly code: string;
      readonly reasonId?: string;
      readonly retryAfter?: number;
    } & RefusalDetails);
export interface CloudHttp {
  capabilities(
    token: string,
    signal?: AbortSignal,
  ): Promise<
    | { kind: "supported"; value: HomeCapabilities }
    | { kind: "unsupported" }
    | { kind: "refused"; code: string }
  >;
  stream(
    token: string,
    route: "read" | "append",
    body: object,
    signal?: AbortSignal,
  ): Promise<{ status: number; value: Record<string, unknown> }>;
  readonly origin: string;
  readonly project: string;
  loginStart(
    device: string,
    signal?: AbortSignal,
    session?: string,
    fanout?: boolean,
    deviceKeyId?: string,
    homeStart?: HomeStart,
  ): Promise<StartResult>;
  loginPoll(
    deviceCode: string,
    signal?: AbortSignal,
    homeStart?: boolean,
  ): Promise<PollResult>;
  leaseWrite(
    token: string,
    route: LeaseRoute,
    body: LeaseWriteBody,
    signal?: AbortSignal,
  ): Promise<LeaseResult>;
  leaseHolder(
    token: string,
    subject: string,
    signal?: AbortSignal,
  ): Promise<LeaseResult>;
  command(
    token: string,
    body: {
      readonly requestId: string;
      readonly guard?: EditGuard;
      readonly op: string;
      readonly input: unknown;
      readonly labelOrder?: readonly string[];
      readonly context: AmbientContext;
    },
    signal?: AbortSignal,
  ): Promise<CommandResult>;
  stateRead(
    token: string,
    body: State.StateReadRequest,
    signal?: AbortSignal,
  ): Promise<StateAnswer<State.StateReadResult>>;
  stateCommit(
    token: string,
    body: State.StateCommitRequest,
    signal?: AbortSignal,
  ): Promise<StateAnswer<State.StateCommitResult>>;
}
export interface HomeCapabilities {
  readonly epoch: string;
  readonly now: number;
  readonly expiresAt: number;
}
export interface EditGuard {
  readonly epoch: string;
  readonly deadline: number;
}
