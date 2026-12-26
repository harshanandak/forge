import { wrapKey, unwrapKey, type WrappedKey } from "./envelope.ts";
type Device = { readonly id: string; readonly key: Uint8Array };
export type SecretEnvelopeV1 = {
  readonly v: 1;
  readonly secretId: string;
  readonly keyEpoch: number;
  readonly wrappedDeks: Readonly<Record<string, WrappedKey>>;
  readonly ciphertext: WrappedKey;
};
export type SecretValue = { use<T>(consume: (bytes: Uint8Array) => T): T };
function check(ok: boolean): asserts ok {
  if (!ok) throw new Error("Invalid secret envelope");
}
function context(id: string, epoch: number) {
  check(Boolean(id) && Number.isSafeInteger(epoch) && epoch > 0);
  return ["forge.secret.v1", id, epoch];
}
async function create(
  id: string,
  epoch: number,
  value: Uint8Array,
  devices: readonly Device[],
): Promise<SecretEnvelopeV1> {
  const binding = context(id, epoch);
  check(
    devices.length > 0 &&
      new Set(devices.map((d) => d.id)).size === devices.length,
  );
  const dek = crypto.getRandomValues(new Uint8Array(32));
  try {
    const wraps = new Map<string, WrappedKey>();
    for (const device of devices) {
      check(Boolean(device.id));
      wraps.set(
        device.id,
        await wrapKey(device.key, [...binding, device.id], dek),
      );
    }
    return {
      v: 1,
      secretId: id,
      keyEpoch: epoch,
      wrappedDeks: Object.fromEntries(wraps),
      ciphertext: await wrapKey(dek, binding, value),
    };
  } finally {
    dek.fill(0);
  }
}
export function sealSecret(
  id: string,
  value: Uint8Array,
  devices: readonly Device[],
): Promise<SecretEnvelopeV1> {
  return create(id, 1, value, devices);
}
async function read<T>(
  e: SecretEnvelopeV1,
  d: Device,
  consume: (dek: Uint8Array, value: Uint8Array) => Promise<T>,
) {
  check(e.v === 1 && Object.hasOwn(e.wrappedDeks, d.id));
  const binding = context(e.secretId, e.keyEpoch);
  const dek = await unwrapKey(d.key, [...binding, d.id], e.wrappedDeks[d.id]);
  try {
    const value = await unwrapKey(dek, binding, e.ciphertext);
    try {
      return await consume(dek, value);
    } finally {
      value.fill(0);
    }
  } finally {
    dek.fill(0);
  }
}
export function openSecret(
  e: SecretEnvelopeV1,
  d: Device,
): Promise<SecretValue> {
  return read(e, d, (_, value) => {
    const stored = value.slice();
    return Promise.resolve({
      use<T>(consume: (bytes: Uint8Array) => T) {
        return consume(stored.slice());
      },
    });
  });
}
export function addDevice(
  e: SecretEnvelopeV1,
  d: Device,
  next: Device,
): Promise<SecretEnvelopeV1> {
  return read(e, d, async (dek) => {
    check(Boolean(next.id) && !Object.hasOwn(e.wrappedDeks, next.id));
    const wrap = await wrapKey(
      next.key,
      [...context(e.secretId, e.keyEpoch), next.id],
      dek,
    );
    return { ...e, wrappedDeks: { ...e.wrappedDeks, [next.id]: wrap } };
  });
}
export function removeDevice(
  e: SecretEnvelopeV1,
  d: Device,
  id: string,
  remaining: readonly Device[],
): Promise<SecretEnvelopeV1> {
  return read(e, d, (_, value) => {
    check(
      Object.hasOwn(e.wrappedDeks, id) &&
        remaining.length === Object.keys(e.wrappedDeks).length - 1 &&
        remaining.every(
          (r) => r.id !== id && Object.hasOwn(e.wrappedDeks, r.id),
        ),
    );
    return create(e.secretId, e.keyEpoch + 1, value, remaining);
  });
}
