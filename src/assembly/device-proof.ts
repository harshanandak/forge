import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { canonicalBinding } from "../contract/scope-binding.ts";
import type { Enrollment } from "./login-enrollment.ts";
import type { DeviceCredential } from "./cloud-profile.ts";
import type { DeviceProof } from "../adapters/http/index.ts";

const enrollments = new WeakMap<DeviceCredential, Enrollment>();
export function rememberEnrollment(
  credential: DeviceCredential,
  enrollment?: Enrollment,
): DeviceCredential {
  if (enrollment) enrollments.set(credential, enrollment);
  return credential;
}
export function restoreEnrollment(
  found: DeviceCredential,
  credential: DeviceCredential,
  privateKey?: string,
): DeviceCredential {
  const enrollment = enrollments.get(found);
  if (enrollment && privateKey)
    rememberEnrollment(credential, { ...enrollment, privateKey });
  return credential;
}
export function deviceProof(
  credential: DeviceCredential,
): DeviceProof | undefined {
  const enrollment = enrollments.get(credential);
  if (!enrollment?.privateKey) return;
  const { binding, signature, privateKey } = enrollment;
  return (origin, project, nonce) => {
    if (
      binding.origin !== origin ||
      binding.project !== project ||
      binding.credentialId !== credential.id ||
      binding.deviceId !== credential.device
    )
      throw new Error("Sign in again with forge auth login.");
    const key = createPrivateKey({
      key: Buffer.from(privateKey, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const publicKey = createPublicKey(key).export({ format: "jwk" }).x;
    const proof =
      nonce === undefined
        ? undefined
        : Array.from(
            sign(
              null,
              Buffer.from(
                JSON.stringify([
                  "forge.scope-possession.v1",
                  new TextDecoder().decode(canonicalBinding(binding)),
                  nonce,
                ]),
              ),
              key,
            ),
          );
    return Buffer.from(
      JSON.stringify({ binding, signature, publicKey, nonce, proof }),
    ).toString("base64url");
  };
}
