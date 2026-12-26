type Binding = { readonly deviceId: string; readonly digest: string };
type Lease = {
  readonly id: string;
  use<T>(binding: Binding, consume: (bytes: Uint8Array) => T): T;
};
export type SecretLeasePort = {
  lease(
    request: Binding & { readonly level: 1 | 2 | 3; readonly seconds: number },
  ): Lease;
  revoke(leaseId: string): void;
};
