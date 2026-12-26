import { timingSafeEqual } from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import { isObject } from "../config/pointer.ts";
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
function check(ok: unknown): asserts ok {
  if (!ok)
    throw new ForgeFailure({
      code: "SECRET_ENVELOPE_INVALID",
      message: "Invalid secret envelope",
      retry: "never",
    });
}
const text = (id: string) => typeof id === "string" && id.trim() !== "";
function context(id: string, n: number) {
  check(text(id) && Number.isSafeInteger(n) && n > 0);
  return ["forge.secret.v1", id, n];
}
function device(d: Device) {
  check(d && text(d.id) && d.key instanceof Uint8Array && d.key.length === 32);
}
function members(ds: readonly Device[]) {
  check(Boolean(Array.isArray(ds) && ds.length));
  const ids = new Set<string>();
  for (const d of ds) {
    device(d);
    check(!ids.has(d.id));
    ids.add(d.id);
  }
}
async function encrypt(
  id: string,
  n: number,
  wrappedDeks: SecretEnvelopeV1["wrappedDeks"],
  dek: Uint8Array,
  value: Uint8Array,
): Promise<SecretEnvelopeV1> {
  const ciphertext = await wrapKey(
    dek,
    [...context(id, n), ...Object.keys(wrappedDeks).sort()],
    value,
  );
  return { v: 1, secretId: id, keyEpoch: n, wrappedDeks, ciphertext };
}
async function create(
  id: string,
  n: number,
  value: Uint8Array,
  ds: readonly Device[],
): Promise<SecretEnvelopeV1> {
  const binding = context(id, n);
  check(value instanceof Uint8Array);
  members(ds);
  const dek = crypto.getRandomValues(new Uint8Array(32));
  try {
    const wraps = new Map<string, WrappedKey>();
    for (const d of ds)
      wraps.set(d.id, await wrapKey(d.key, [...binding, d.id], dek));
    return await encrypt(id, n, Object.fromEntries(wraps), dek, value);
  } finally {
    dek.fill(0);
  }
}
export function sealSecret(
  id: string,
  value: Uint8Array,
  ds: readonly Device[],
): Promise<SecretEnvelopeV1> {
  return create(id, 1, value, ds);
}
async function read<T>(
  e: SecretEnvelopeV1,
  d: Device,
  id: string,
  n: number,
  exact: boolean,
  consume: (dek: Uint8Array, value: Uint8Array) => Promise<T>,
) {
  device(d);
  context(id, n);
  check(
    isObject(e) &&
      Reflect.ownKeys(e).length === 5 &&
      ["v", "secretId", "keyEpoch", "wrappedDeks", "ciphertext"].every((k) =>
        Object.hasOwn(e, k),
      ) &&
      e.v === 1 &&
      e.secretId === id &&
      (exact ? e.keyEpoch === n : e.keyEpoch >= n),
  );
  const binding = context(id, e.keyEpoch);
  const wraps = e.wrappedDeks;
  check(isObject(wraps) && Object.hasOwn(wraps, d.id));
  const ids = Object.keys(wraps).sort();
  check(ids.length === Reflect.ownKeys(wraps).length && ids.every(text));
  for (const w of Object.values(wraps))
    check(
      isObject(w) &&
        w.v === 1 &&
        w.alg === "A256GCM" &&
        Object.keys(w).length === 5 &&
        [w.iv, w.ct, w.salt].every(text),
    );
  const dek = await unwrapKey(d.key, [...binding, d.id], wraps[d.id]);
  try {
    const value = await unwrapKey(dek, [...binding, ...ids], e.ciphertext);
    try {
      return await consume(dek, value);
    } finally {
      value.fill(0);
    }
  } finally {
    dek.fill(0);
  }
}
export function consumeCopy<T>(
  stored: Uint8Array,
  consume: (bytes: Uint8Array) => T,
): T {
  const copy = new Uint8Array(stored);
  try {
    const result = consume(copy);
    if (typeof (result as { then?: unknown } | null)?.then === "function") {
      void Promise.resolve(result).catch(() => undefined);
      throw new Error();
    }
    return result;
  } catch {
    throw new ForgeFailure({
      code: "SECRET_CONSUMER_FAILED",
      message: "Secret consumer failed",
      retry: "never",
    });
  } finally {
    copy.fill(0);
  }
}
export function openSecret(
  e: SecretEnvelopeV1,
  d: Device,
  id: string,
  minEpoch: number,
): Promise<SecretValue> {
  return read(e, d, id, minEpoch, false, (_, value) => {
    const stored = value.slice();
    return Promise.resolve<SecretValue>({
      use: (fn) => consumeCopy(stored, fn),
    });
  });
}
export function addDevice(
  e: SecretEnvelopeV1,
  d: Device,
  next: Device,
  id: string,
  n: number,
): Promise<SecretEnvelopeV1> {
  return read(e, d, id, n, true, async (dek, value) => {
    device(next);
    check(!Object.hasOwn(e.wrappedDeks, next.id));
    const wrap = await wrapKey(next.key, [...context(id, n), next.id], dek);
    return encrypt(id, n, { ...e.wrappedDeks, [next.id]: wrap }, dek, value);
  });
}
export function removeDevice(
  e: SecretEnvelopeV1,
  d: Device,
  removed: string,
  remaining: readonly Device[],
  id: string,
  n: number,
): Promise<SecretEnvelopeV1> {
  return read(e, d, id, n, true, async (dek, value) => {
    members(remaining);
    const wraps = e.wrappedDeks;
    check(
      text(removed) &&
        Object.hasOwn(wraps, removed) &&
        remaining.length === Object.keys(wraps).length - 1,
    );
    for (const r of remaining) {
      check(r.id !== removed && Object.hasOwn(wraps, r.id));
      const other = await unwrapKey(
        r.key,
        [...context(id, n), r.id],
        wraps[r.id],
      );
      try {
        check(other.length === dek.length && timingSafeEqual(other, dek));
      } finally {
        other.fill(0);
      }
    }
    return create(id, n + 1, value, remaining);
  });
}
