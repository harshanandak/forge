import {
  canonicalBinding,
  validBinding,
  verifyBindingSignature,
  type BindingV1,
  type SignedBinding,
  type IssuerKeys,
} from "../../src/contract/scope-binding.ts";

type Failure = {
  ok: false;
  code:
    | "BINDING_INVALID"
    | "BINDING_EXPIRED"
    | "BINDING_AUDIENCE"
    | "BINDING_ZONE"
    | "BINDING_REPLAY"
    | "BINDING_POSSESSION";
};
type Result<T> = { ok: true; value: T } | Failure;

export interface NonceStore {
  consumeOnce(nonce: string, binding: Readonly<BindingV1>): Promise<boolean>;
}

interface Verification {
  projectStore: { highestGeneration(): number };
  pins: IssuerKeys;
  audience: Pick<BindingV1, "origin" | "project" | "projectId">;
  zone: Pick<BindingV1, "zoneId" | "assignmentGeneration">;
  nowSeconds: number;
  enrolled: { deviceId: string; deviceKeyId: string; key: CryptoKey };
  nonces: NonceStore;
  proof?: { nonce: string; signature: Uint8Array<ArrayBuffer> };
}

export async function issueBinding(
  input: BindingV1,
  key: CryptoKey,
): Promise<Result<SignedBinding>> {
  try {
    const binding = { ...input };
    if (!validBinding(binding) || key.algorithm.name !== "Ed25519")
      return { ok: false, code: "BINDING_INVALID" };
    const signature = new Uint8Array(
      await crypto.subtle.sign("Ed25519", key, canonicalBinding(binding)),
    );
    return { ok: true, value: { binding, signature } };
  } catch {
    return { ok: false, code: "BINDING_INVALID" };
  }
}

export function possessionBytes(binding: BindingV1, nonce: string) {
  return new TextEncoder().encode(
    JSON.stringify([
      "forge.scope-possession.v1",
      new TextDecoder().decode(canonicalBinding(binding)),
      nonce,
    ]),
  );
}

export async function verifyBinding(
  signed: SignedBinding,
  context: Verification,
): Promise<Result<BindingV1>> {
  const { pins, nowSeconds, nonces } = context;
  const { zoneId, assignmentGeneration } = context.zone;
  const audience = { ...context.audience };
  const { deviceId, deviceKeyId, key } = context.enrolled;
  const { nonce, signature } = context.proof ?? {};
  const binding = await verifyBindingSignature(signed, pins);
  if (!binding) return { ok: false, code: "BINDING_INVALID" };
  if (
    binding.origin !== audience.origin ||
    binding.project !== audience.project ||
    binding.projectId !== audience.projectId
  )
    return { ok: false, code: "BINDING_AUDIENCE" };
  if (
    !Number.isSafeInteger(nowSeconds) ||
    nowSeconds < binding.iat ||
    nowSeconds >= binding.exp
  )
    return { ok: false, code: "BINDING_EXPIRED" };
  const denied: Failure = { ok: false, code: "BINDING_POSSESSION" };
  if (
    typeof nonce !== "string" ||
    !nonce ||
    !signature ||
    binding.deviceId !== deviceId ||
    binding.deviceKeyId !== deviceKeyId ||
    key.algorithm.name !== "Ed25519"
  )
    return denied;
  try {
    if (
      !(await crypto.subtle.verify(
        "Ed25519",
        key,
        signature,
        possessionBytes(binding, nonce),
      ))
    )
      return denied;
  } catch {
    return denied;
  }
  if (
    !Number.isSafeInteger(assignmentGeneration) ||
    assignmentGeneration < 1 ||
    binding.zoneId !== zoneId ||
    binding.assignmentGeneration !== assignmentGeneration
  )
    return { ok: false, code: "BINDING_ZONE" };
  try {
    const current = () => {
      const floor = context.projectStore.highestGeneration();
      return (
        Number.isSafeInteger(floor) &&
        floor >= 0 &&
        assignmentGeneration >= floor
      );
    };
    const stale = { ok: false, code: "BINDING_ZONE" } as const;
    if (!current()) return stale;
    if (await nonces.consumeOnce(nonce, Object.freeze(binding)))
      return current() ? { ok: true, value: binding } : stale;
  } catch {
    return { ok: false, code: "BINDING_INVALID" };
  }
  return { ok: false, code: "BINDING_REPLAY" };
}
