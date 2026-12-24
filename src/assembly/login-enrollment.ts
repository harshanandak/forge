import { createHash, generateKeyPairSync } from "node:crypto";
import { ForgeFailure } from "../contract/failure.ts";
import {
  validBinding,
  verifyBindingSignature,
  type BindingV1,
} from "../contract/scope-binding.ts";

export interface Enrollment {
  signingPublicKey: string;
  binding: BindingV1;
  signature: number[];
  privateKey?: string;
}
export interface ProjectPin {
  readonly projectId: string;
  readonly zoneId: string;
  readonly assignmentGeneration: number;
}
export interface HostPin {
  readonly signingPublicKey?: string;
  readonly project?: ProjectPin;
}
export interface PinAccept {
  readonly acceptHostKey?: string;
  readonly acceptOrganization?: string;
}
export interface PinCheckResult {
  readonly firstTrust: boolean;
  readonly acceptedRotation: boolean;
  readonly fingerprint?: string;
  readonly previousFingerprint?: string;
}

const KEY_PATTERN = /^[\w-]{43}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const ENROLLMENT_KEYS = ["signingPublicKey", "binding", "signature"];

export function isCanonicalSigningKey(value: unknown): value is string {
  if (typeof value !== "string" || !KEY_PATTERN.test(value)) return false;
  const raw = Buffer.from(value, "base64url");
  return raw.length === 32 && raw.toString("base64url") === value;
}

export function signingKeyFingerprint(signingPublicKey: string): string {
  return createHash("sha256")
    .update(Buffer.from(signingPublicKey, "base64url"))
    .digest("hex");
}

export function isChangingTunnelHost(origin: string): boolean {
  try {
    return new URL(origin).hostname.endsWith(".trycloudflare.com");
  } catch {
    return false;
  }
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
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const validGen = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

function checkProjectPin(
  pin: ProjectPin | undefined,
  scope: Record<string, unknown>,
  acceptOrganization?: string,
): void {
  if (!pin) return;
  if (scope.projectId !== pin.projectId)
    refuse(
      "The host's project identity changed. This looks like a different project or a replaced server; confirm with the host owner and use a separate checkout or inspect ~/.forge/cloud/host-pins.json before removing the old pin.",
    );
  const moved = scope.zoneId !== pin.zoneId;
  if (moved) {
    const next =
      typeof scope.zoneId === "string" && scope.zoneId.trim()
        ? scope.zoneId
        : "<unknown>";
    if (acceptOrganization !== scope.zoneId)
      refuse(
        `The project's organization changed (old: ${pin.zoneId}, new: ${next}). Confirm with the host owner, then run forge auth login --accept-organization ${next} to accept it.`,
      );
    if (
      !validGen(scope.assignmentGeneration) ||
      scope.assignmentGeneration <= pin.assignmentGeneration
    )
      refuse(
        "The project's organization changed, but its assignment generation did not increase. Refusing login.",
      );
    return;
  }
  if (acceptOrganization !== undefined && acceptOrganization !== scope.zoneId)
    refuse(
      "The accepted organization does not match the organization reported by the host.",
    );
  if (
    !validGen(scope.assignmentGeneration) ||
    scope.assignmentGeneration < pin.assignmentGeneration
  )
    refuse("The host's assignment generation moved backwards.");
}

export function checkStartPin(
  pin: HostPin | undefined,
  scope: unknown,
  acceptOrganization?: string,
): void {
  if (pin?.signingPublicKey !== undefined && scope === undefined)
    refuse(
      "This host previously signed device approvals. A signed approval is required.",
    );
  if (pin?.project === undefined || scope === undefined) return;
  if (!isObj(scope)) refuse();
  checkProjectPin(pin.project, scope, acceptOrganization);
}

export function checkPin(
  previous: HostPin | undefined,
  next: Enrollment | undefined,
  accept: PinAccept = {},
): PinCheckResult {
  const { acceptHostKey, acceptOrganization } = accept;
  if (acceptHostKey !== undefined && !FINGERPRINT_PATTERN.test(acceptHostKey))
    refuse(
      "--accept-host-key must be a 64-character lowercase hexadecimal SHA-256 fingerprint.",
    );
  if (!next) {
    if (previous?.signingPublicKey !== undefined)
      refuse(
        "This host previously signed device approvals. A signed approval is required.",
      );
    return { firstTrust: false, acceptedRotation: false };
  }
  if (!validGen(next.binding.assignmentGeneration))
    refuse("The host's assignment generation must be at least 1.");
  const fingerprint = signingKeyFingerprint(next.signingPublicKey);
  const pinned = previous?.signingPublicKey;
  const previousFingerprint =
    pinned === undefined ? undefined : signingKeyFingerprint(pinned);
  const rotated = pinned !== undefined && pinned !== next.signingPublicKey;
  if (rotated && acceptHostKey !== fingerprint)
    refuse(
      `The host's signing key changed (old: ${previousFingerprint}, new: ${fingerprint}). This can be a planned change or an attack. Confirm with the host owner, then run forge auth login --accept-host-key ${fingerprint} to accept it.`,
    );
  if (acceptHostKey !== undefined && acceptHostKey !== fingerprint)
    refuse(
      "The accepted host key fingerprint does not match the signing key received from the host.",
    );
  if (
    previous?.project === undefined &&
    acceptOrganization !== undefined &&
    acceptOrganization !== next.binding.zoneId
  )
    refuse(
      "The accepted organization does not match the organization reported by the host.",
    );
  checkProjectPin(
    previous?.project,
    next.binding as unknown as Record<string, unknown>,
    acceptOrganization,
  );
  return {
    firstTrust: pinned === undefined,
    acceptedRotation: rotated,
    fingerprint,
    ...(previousFingerprint === undefined ? {} : { previousFingerprint }),
  };
}

export function storedEnrollment(
  value: unknown,
  onInvalid?: () => never,
): Enrollment {
  const fail = onInvalid ?? refuse;
  if (!isObj(value)) return fail();
  const keys = Object.hasOwn(value, "privateKey")
    ? [...ENROLLMENT_KEYS, "privateKey"]
    : ENROLLMENT_KEYS;
  if (
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key)) ||
    !isCanonicalSigningKey(value.signingPublicKey) ||
    !isObj(value.binding) ||
    !validBinding(value.binding as unknown as BindingV1) ||
    !validGen(value.binding.assignmentGeneration) ||
    !Array.isArray(value.signature) ||
    value.signature.length !== 64 ||
    !value.signature.every((b) => Number.isInteger(b) && b >= 0 && b <= 255) ||
    (value.privateKey !== undefined && typeof value.privateKey !== "string")
  )
    return fail();
  return value as unknown as Enrollment;
}

export async function verifyLogin(
  text: string,
  scope: unknown,
  target: { origin: string; project: string },
  keys: ReturnType<typeof deviceKeys>,
  now: number,
  pin: HostPin | undefined,
  accept: PinAccept = {},
): Promise<{
  text: string;
  enrollment?: Enrollment;
  pinCheck?: PinCheckResult;
}> {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text) as Record<string, unknown>;
  } catch {
    if (scope === undefined && pin?.signingPublicKey === undefined)
      return { text };
    return refuse();
  }
  const unsigned = scope === undefined && pin?.signingPublicKey === undefined;
  if (unsigned && (!value || value.binding === undefined)) return { text };
  try {
    const { binding, signature, signingPublicKey } = storedEnrollment(
      value.binding,
    );
    const pinCheck = checkPin(
      pin,
      { binding, signature, signingPublicKey },
      accept,
    );
    const expected = scope as Partial<BindingV1>;
    if (!expected) return refuse();
    const raw = Buffer.from(signingPublicKey, "base64url");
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
      pinCheck,
    };
  } catch (error) {
    if (error instanceof ForgeFailure) throw error;
    return refuse();
  }
}
