import { createV3Host, type V3Host } from "#serve-bridge";

export type { V3Call, V3Host, V3HostOptions } from "#serve-bridge";

export function createServeV3Host(options?: {
  readonly prefix?: string;
  readonly env?: unknown;
}): V3Host {
  return createV3Host(options ?? {});
}
