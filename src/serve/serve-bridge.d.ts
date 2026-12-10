import type { SqlDatabase } from "../../src/ports/store.ts";
import type { ServeReply } from "../../src/serve/errors.ts";
import type {
  DeviceIdentity,
  DeviceTokenIssuer,
} from "../../src/serve/tokens.ts";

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

export declare function createV3Host(options?: V3HostOptions): V3Host;
