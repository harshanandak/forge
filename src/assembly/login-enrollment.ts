import { createHash, generateKeyPairSync } from "node:crypto";
import { ForgeFailure } from "../contract/failure.ts";
import {
  isValidHostId,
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
export interface PinCandidate {
  readonly signingPublicKey: string;
  readonly projectId: string;
  readonly zoneId: string;
  readonly assignmentGeneration: number;
  readonly kid?: string;
}
export interface PinTarget {
  readonly origin: string;
  readonly project: string;
}
export interface PinCheckResult {
  readonly firstTrust: boolean;
  readonly acceptedRotation: boolean;
  readonly acceptedOrgMove: boolean;
  readonly fingerprint?: string;
  readonly previousFingerprint?: string;
  readonly previousZoneId?: string;
  readonly zoneId?: string;
  readonly previousGeneration?: number;
  readonly generation?: number;
}

export const PERSON_REQUIRED =
  "A person must review and accept this change in their own terminal.";
const KEY_CHANGED_DURING_LOGIN =
  "The host's signing key changed between login start and approval.";
const KEY_PATTERN = /^[\w-]{43}$/;
const CODE_PATTERN = /^[0-9a-f]{64}$/;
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

export function hostChangeCode(change: {
  readonly origin: string;
  readonly project: string;
  readonly oldKeyFingerprint?: string;
  readonly newKeyFingerprint: string;
  readonly oldProjectId?: string;
  readonly newProjectId: string;
  readonly oldZoneId?: string;
  readonly newZoneId: string;
  readonly oldGeneration?: number;
  readonly newGeneration: number;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "forge.host-change.v1",
        change.origin,
        change.project,
        change.oldKeyFingerprint ?? null,
        change.newKeyFingerprint,
        change.oldProjectId ?? null,
        change.newProjectId,
        change.oldZoneId ?? null,
        change.newZoneId,
        change.oldGeneration ?? null,
        change.newGeneration,
      ]),
    )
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

export function checkPin(
  previous: HostPin | undefined,
  next: PinCandidate | undefined,
  target: PinTarget,
  acceptHostChange?: string,
  attended = false,
): PinCheckResult {
  if (acceptHostChange !== undefined && !attended) refuse(PERSON_REQUIRED);
  if (acceptHostChange !== undefined && !CODE_PATTERN.test(acceptHostChange))
    refuse(
      "--accept-host-change must be a 64-character lowercase hexadecimal confirmation code.",
    );
  if (!next) {
    if (previous?.signingPublicKey !== undefined)
      refuse(
        "This host previously signed device approvals. A signed approval is required.",
      );
    if (acceptHostChange !== undefined)
      refuse("--accept-host-change is only valid when a host change occurred.");
    return {
      firstTrust: false,
      acceptedRotation: false,
      acceptedOrgMove: false,
    };
  }
  if (!target.origin.startsWith("https://"))
    refuse("Signed device approvals require an HTTPS origin.");
  if (
    !isValidHostId(next.projectId) ||
    !isValidHostId(next.zoneId) ||
    (next.kid !== undefined && !isValidHostId(next.kid))
  )
    refuse("The host returned an invalid project, organization, or key id.");
  if (!validGen(next.assignmentGeneration))
    refuse("The host's assignment generation must be at least 1.");
  if (!isCanonicalSigningKey(next.signingPublicKey))
    refuse("The host returned an invalid signing key.");
  const pinnedProject = previous?.project;
  if (pinnedProject && next.projectId !== pinnedProject.projectId)
    refuse(
      "The host's project identity changed. This looks like a different project or a replaced server; confirm with the host owner and use a separate checkout or inspect ~/.forge/cloud/host-pins.json before removing the old pin.",
    );
  const pinnedKey = previous?.signingPublicKey;
  const previousFingerprint =
    pinnedKey === undefined ? undefined : signingKeyFingerprint(pinnedKey);
  const fingerprint = signingKeyFingerprint(next.signingPublicKey);
  const keyChanged =
    pinnedKey !== undefined && pinnedKey !== next.signingPublicKey;
  const orgChanged =
    pinnedProject !== undefined && next.zoneId !== pinnedProject.zoneId;
  if (
    orgChanged &&
    next.assignmentGeneration <= pinnedProject.assignmentGeneration
  )
    refuse(
      "The project's organization changed, but its assignment generation did not increase. Refusing login.",
    );
  if (
    !orgChanged &&
    pinnedProject !== undefined &&
    next.assignmentGeneration < pinnedProject.assignmentGeneration
  )
    refuse("The host's assignment generation moved backwards.");
  if (!keyChanged && !orgChanged) {
    if (acceptHostChange !== undefined)
      refuse("--accept-host-change is only valid when a host change occurred.");
    return {
      firstTrust: pinnedKey === undefined,
      acceptedRotation: false,
      acceptedOrgMove: false,
      fingerprint,
    };
  }
  const unknown = "not known on this device";
  const reasons: string[] = [];
  if (keyChanged) reasons.push("Signing key changed.");
  if (orgChanged) reasons.push("Organization changed.");
  reasons.push(
    `Key fingerprint: old=${previousFingerprint ?? unknown}, new=${fingerprint}.`,
    `Project id: old=${pinnedProject?.projectId ?? unknown}, new=${next.projectId}.`,
    `Organization: old=${pinnedProject?.zoneId ?? unknown}, new=${next.zoneId}.`,
    `Generation: old=${pinnedProject?.assignmentGeneration ?? unknown}, new=${next.assignmentGeneration}.`,
  );
  const code = hostChangeCode({
    origin: target.origin,
    project: target.project,
    ...(previousFingerprint === undefined
      ? {}
      : { oldKeyFingerprint: previousFingerprint }),
    newKeyFingerprint: fingerprint,
    ...(pinnedProject === undefined
      ? {}
      : { oldProjectId: pinnedProject.projectId }),
    newProjectId: next.projectId,
    ...(pinnedProject === undefined ? {} : { oldZoneId: pinnedProject.zoneId }),
    newZoneId: next.zoneId,
    ...(pinnedProject === undefined
      ? {}
      : { oldGeneration: pinnedProject.assignmentGeneration }),
    newGeneration: next.assignmentGeneration,
  });
  if (!attended) refuse(`${reasons.join(" ")} ${PERSON_REQUIRED}`);
  if (acceptHostChange !== code)
    refuse(
      `${reasons.join(" ")} Confirm with the host owner, then run forge auth login --accept-host-change ${code} to accept it.`,
    );
  return {
    firstTrust: false,
    acceptedRotation: keyChanged,
    acceptedOrgMove: orgChanged,
    fingerprint,
    ...(previousFingerprint === undefined ? {} : { previousFingerprint }),
    ...(pinnedProject === undefined
      ? {}
      : {
          previousZoneId: pinnedProject.zoneId,
          previousGeneration: pinnedProject.assignmentGeneration,
        }),
    zoneId: next.zoneId,
    generation: next.assignmentGeneration,
  };
}

export function checkStartPin(
  pin: HostPin | undefined,
  scope: unknown,
  target: PinTarget,
  acceptHostChange?: string,
  attended = false,
): PinCheckResult {
  if (scope === undefined)
    return checkPin(pin, undefined, target, acceptHostChange, attended);
  if (!isObj(scope)) refuse();
  return checkPin(
    pin,
    {
      signingPublicKey:
        typeof scope.signingPublicKey === "string"
          ? scope.signingPublicKey
          : "",
      projectId: typeof scope.projectId === "string" ? scope.projectId : "",
      zoneId: typeof scope.zoneId === "string" ? scope.zoneId : "",
      assignmentGeneration:
        typeof scope.assignmentGeneration === "number"
          ? scope.assignmentGeneration
          : 0,
      kid: typeof scope.kid === "string" ? scope.kid : "",
    },
    target,
    acceptHostChange,
    attended,
  );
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
  target: PinTarget,
  keys: ReturnType<typeof deviceKeys>,
  now: number,
  pin: HostPin | undefined,
  acceptHostChange?: string,
  attended = false,
): Promise<{
  text: string;
  enrollment?: Enrollment;
  pinCheck?: PinCheckResult;
}> {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text) as Record<string, unknown>;
  } catch {
    if (scope === undefined && pin?.signingPublicKey === undefined) {
      checkPin(pin, undefined, target, acceptHostChange, attended);
      return { text };
    }
    return refuse();
  }
  const unsigned = scope === undefined && pin?.signingPublicKey === undefined;
  if (unsigned && (!value || value.binding === undefined)) {
    checkPin(pin, undefined, target, acceptHostChange, attended);
    return { text };
  }
  try {
    if (value.binding === undefined)
      checkPin(pin, undefined, target, acceptHostChange, attended);
    const { binding, signature, signingPublicKey } = storedEnrollment(
      value.binding,
    );
    const expected = scope as Partial<BindingV1> & {
      signingPublicKey?: unknown;
    };
    if (!expected) return refuse();
    const keyChanged = expected.signingPublicKey !== signingPublicKey;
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
      binding.iat > seconds + 60 ||
      binding.exp <= seconds ||
      binding.exp !== Math.floor(Date.parse(String(value.expiresAt)) / 1000)
    )
      return refuse(keyChanged ? KEY_CHANGED_DURING_LOGIN : undefined);
    const candidate = {
      signingPublicKey,
      projectId: binding.projectId,
      zoneId: binding.zoneId,
      assignmentGeneration: binding.assignmentGeneration,
      kid: binding.kid,
    };
    if (keyChanged) {
      try {
        checkPin(pin, candidate, target, undefined, attended);
      } catch (error) {
        if (error instanceof ForgeFailure)
          refuse(`${KEY_CHANGED_DURING_LOGIN} ${error.error.message}`);
        throw error;
      }
      refuse(KEY_CHANGED_DURING_LOGIN);
    }
    const pinCheck = checkPin(
      pin,
      candidate,
      target,
      acceptHostChange,
      attended,
    );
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
