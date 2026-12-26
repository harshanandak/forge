import type { SqlDatabase } from "../ports/store.ts";
import type { ServeReply } from "./errors.ts";
import type { DeviceIdentity, DeviceTokenIssuer } from "./tokens.ts";

export type V3Auth =
  { readonly kind: "admin" } | ({ readonly kind: "device" } & DeviceIdentity);

export interface V3Call {
  readonly project: string;
  readonly route: string;
  readonly state: boolean;
  readonly body: string;
  readonly db: SqlDatabase;
  readonly seal: string;
  readonly auth: V3Auth;
  readonly now: number;
  readonly method: string;
  readonly search: string;
  readonly presented: string | undefined;
}

export interface ServeCommandRateLimitOptions {
  readonly windowMs?: number;
  readonly writeTokenLimit?: number;
  readonly writeProjectLimit?: number;
  readonly tokenLimit?: number;
  readonly projectLimit?: number;
  readonly maxTrackedTokens?: number;
}

export interface V3HostOptions {
  readonly prefix?: string;
  readonly env?: unknown;
  readonly commandRateLimit?: ServeCommandRateLimitOptions;
}

export interface SyncPush {
  readonly project: string;
  readonly db: SqlDatabase;
  readonly epoch: string;
  readonly head: number;
  readonly issues: readonly string[];
}

export interface SyncRevoke {
  readonly project: string | undefined;
  readonly db: SqlDatabase;
  readonly tokenIds: readonly string[];
}

export type SyncCatchUp =
  | { readonly kind: "current"; readonly epoch: string; readonly head: number }
  | {
      readonly kind: "changed";
      readonly epoch: string;
      readonly head: number;
      readonly issues: readonly string[];
    }
  | { readonly kind: "restored" }
  | { readonly kind: "bad-frame" };

export type SyncTokenState =
  "live" | "revoked" | "expired" | "missing" | "approval-required";

export interface V3Sync {
  info(
    db: SqlDatabase,
    seal: string,
  ): { readonly epoch: string; readonly head: number } | undefined;
  catchUp(
    db: SqlDatabase,
    seal: string,
    project: string,
    hello: { readonly epoch: string; readonly head: number },
  ): SyncCatchUp;
  tokenState(
    db: SqlDatabase,
    seal: string,
    tokenId: string,
    now: number,
    project?: string,
  ): SyncTokenState;
  touch(
    db: SqlDatabase,
    seal: string,
    identity: { readonly device: string; readonly session: string | null },
    now: number,
  ): void;
  sweep(db: SqlDatabase, seal: string, now: number): number;
  rotateEpoch(db: SqlDatabase): void;
  onPush(listener: (push: SyncPush) => void): () => void;
  onRevoke(listener: (revoke: SyncRevoke) => void): () => void;
}

export interface V3Host {
  readonly handler: (call: V3Call) => Promise<ServeReply>;
  readonly tokens: DeviceTokenIssuer;
  readonly sync: V3Sync;
  readonly checkpoint: (db: SqlDatabase, seal: string) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface ServeStorage {
  readonly sql: {
    exec(
      statement: string,
      ...bindings: (string | number | null | ArrayBuffer)[]
    ): { toArray(): Record<string, unknown>[] };
  };
  transactionSync<T>(body: () => T): T;
  sync?(): Promise<void>;
  get(key: string): Promise<unknown>;
  put(key: string, value: JsonValue | undefined): Promise<void>;
  delete(key: string): Promise<unknown>;
}

export declare function createV3Host(options?: V3HostOptions): V3Host;

export declare function serveStorageFor(db: SqlDatabase): ServeStorage;

interface PendingDevice {
  readonly id: string;
  readonly name: string;
  readonly device: string;
  readonly requester: string;
  readonly session: string;
  readonly agent: string | null;
  readonly harness: string | null;
  readonly ttlMs: number;
  readonly fingerprint: string;
  readonly expiresAt: number;
}
export declare function pending(
  db: SqlDatabase,
  seal: string,
  now: number,
): PendingDevice[];
export declare function approve(
  db: SqlDatabase,
  seal: string,
  id: string,
  now: number,
): PendingDevice & { approverKind: string };
export declare function standaloneDevices(
  db: SqlDatabase,
  seal: string,
): readonly {
  id: string;
  device: string;
  expiresAt: number;
  revokedAt: number | null;
}[];
export declare function initializeServeDirectory(
  db: SqlDatabase,
  tracking: boolean,
): void;
export declare function serveTrackingReady(db: SqlDatabase): boolean;
export declare function needsBinding(
  env: Readonly<Record<string, unknown>>,
  projects: readonly string[],
): boolean;

export declare function deny(
  db: SqlDatabase,
  seal: string,
  id: string,
  now: number,
): { denied: string };
