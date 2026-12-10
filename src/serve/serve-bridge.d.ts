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

export interface V3HostOptions {
  readonly prefix?: string;
  readonly env?: unknown;
}

export interface V3Host {
  readonly handler: (call: V3Call) => Promise<ServeReply>;
  readonly tokens: DeviceTokenIssuer;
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
