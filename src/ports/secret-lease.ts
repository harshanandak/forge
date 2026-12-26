import type { ClockPort } from "./clock.ts";
export type Binding = { readonly deviceId: string; readonly digest: string };
type Use = { use<T>(consume: (bytes: Uint8Array) => T): T };
export type SecretLeasePort = {
  lease(
    request: Binding & { readonly level: 1 | 2 | 3; readonly seconds: number },
  ): Use & { readonly id: string };
  revoke(leaseId: string): void;
  close(): void;
};
export type LeaseFactory = (
  secret: Use,
  policy: { readonly deviceId: string; readonly digests: ReadonlySet<string> },
  current: () => Binding,
  clock: ClockPort & { monotonic(): number },
) => SecretLeasePort;
