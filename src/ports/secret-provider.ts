import type { Unavailable } from "../generated/types.ts";

export type HandleBackend = "plugin" | "encryption-key" | "os" | "memory";

export interface ForgeHandleStore {
  readonly backend: HandleBackend;
  get(name: string): Promise<string | undefined | Unavailable>;
  set(name: string, value: string): Promise<true | Unavailable>;
  delete(name: string): Promise<true | Unavailable>;
}

export interface BlockSecret {
  readonly reference: string;
  injectInto(childEnv: Record<string, string>, variable: string): void;
}

export interface BlockSecretResolver {
  resolve(reference: string): Promise<BlockSecret | Unavailable>;
}
