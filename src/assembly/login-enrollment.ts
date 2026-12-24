import { createHash, generateKeyPairSync } from "node:crypto";
import { ForgeFailure } from "../contract/failure.ts";
import {
  verifyBindingSignature,
  type BindingV1,
} from "../contract/scope-binding.ts";

export interface Enrollment {
  signingPublicKey: string;
  binding: BindingV1;
  signature: number[];
  privateKey?: string;
}

export function deviceKeys(): { deviceKeyId: string; privateKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return {
    deviceKeyId: createHash("sha256").update(raw).digest("hex"),
    privateKey: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64"),
  };
}

function refuse(
  message = "The signed device approval failed verification. Run forge auth login again.",
): never {
  throw new ForgeFailure({ code: "LOGIN_REFUSED", message, retry: "never" });
}

export function checkPin(
  previous: Enrollment | undefined,
  next: Enrollment | undefined,
): void {
  if (!previous) return;
  if (!next)
    refuse(
      "This host previously signed device approvals. A signed approval is required.",
    );
  checkSigningKey(previous.signingPublicKey, next.signingPublicKey);
  if (
    previous.binding.projectId !== next.binding.projectId ||
    previous.binding.zoneId !== next.binding.zoneId
  )
    refuse();
}

export function storedEnrollment(value: unknown): Enrollment {
  const item = value as Enrollment;
  if (
    !item ||
    typeof item.signingPublicKey !== "string" ||
    !/^[\w-]{43}$/.test(item.signingPublicKey) ||
    !item.binding?.projectId ||
    !item.binding.zoneId ||
    !Array.isArray(item.signature) ||
    (item.privateKey !== undefined && typeof item.privateKey !== "string")
  )
    refuse();
  return item;
}

export async function verifyLogin(
  text: string,
  scope: unknown,
  target: { origin: string; project: string },
  keys: ReturnType<typeof deviceKeys>,
  now: number,
  pin: string | undefined,
): Promise<{ text: string; enrollment?: Enrollment }> {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text) as Record<string, unknown>;
  } catch {
    if (scope === undefined) return { text };
    return refuse();
  }
  if (scope === undefined && !value) return { text };
  try {
    if (value.binding === undefined && scope === undefined) return { text };
    const { binding, signature, signingPublicKey } = storedEnrollment(
      value.binding,
    );
    checkSigningKey(pin, signingPublicKey);
    const expected = scope as Partial<BindingV1>;
    if (
      !expected ||
      signature.length !== 64 ||
      !signature.every(
        (byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255,
      )
    )
      return refuse();
    const raw = Buffer.from(pin ?? signingPublicKey, "base64url");
    if (raw.toString("base64url") !== signingPublicKey) return refuse();
    const key = await crypto.subtle.importKey("raw", raw, "Ed25519", false, [
      "verify",
    ]);
    const verified = await verifyBindingSignature(
      { binding, signature: Uint8Array.from(signature) },
      new Map([[target.origin, new Map([[expected.kid!, key]])]]),
    );
    const seconds = Math.floor(now / 1000);
    if (
      !verified ||
      !target.origin.startsWith("https://") ||
      binding.origin !== target.origin ||
      binding.project !== target.project ||
      binding.projectId !== expected.projectId ||
      binding.zoneId !== expected.zoneId ||
      binding.assignmentGeneration !== expected.assignmentGeneration ||
      binding.deviceId !== value.device ||
      binding.credentialId !== value.id ||
      binding.deviceKeyId !== keys.deviceKeyId ||
      binding.iat > seconds ||
      binding.exp <= seconds ||
      binding.exp !== Math.floor(Date.parse(String(value.expiresAt)) / 1000)
    )
      return refuse();
    delete value.binding;
    return {
      text: JSON.stringify(value),
      enrollment: {
        binding,
        signature,
        signingPublicKey,
        privateKey: keys.privateKey,
      },
    };
  } catch (error) {
    if (error instanceof ForgeFailure) throw error;
    return refuse();
  }
}

function checkSigningKey(pin: string | undefined, received: string) {
  if (pin !== undefined && pin !== received)
    refuse(
      "The host's signing key changed. This can be a planned change or an attack. Ask the host's owner, then disconnect and connect again to accept it.",
    );
}
