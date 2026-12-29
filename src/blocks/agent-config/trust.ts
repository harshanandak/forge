import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import {
  validateWithSchema,
  type SchemaObject,
} from "../../contract/schema.ts";
import { parseUntrustedJson } from "../../contract/untrusted.ts";

export const TRUST_SCHEMA_VERSION = "forge.agent-config-trust/1";
export const PIN_SCHEMA_VERSION = "forge.agent-config-pin/1";

const PROFILE_RE = /^[a-z0-9][a-z0-9-]*$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PUBLIC_KEY_PEM =
  /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\r?\n?$/;

const PROFILE_NAME = {
  type: "string",
  pattern: PROFILE_RE.source,
  maxLength: 64,
};
const DIGEST_PATTERN = { type: "string", pattern: DIGEST_RE.source };

const TRUST_RECORD_SCHEMA: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "profile", "revision", "updatedAt"],
  properties: {
    schemaVersion: { const: TRUST_SCHEMA_VERSION },
    profile: PROFILE_NAME,
    revision: { type: "integer", minimum: 0, maximum: 1_000_000_000 },
    pinnedDigest: DIGEST_PATTERN,
    publicKey: { type: "string", minLength: 1, maxLength: 4096 },
    updatedAt: { type: "string", minLength: 1, maxLength: 64 },
  },
};

const SIGNED_PIN_SCHEMA: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: [
    "schemaVersion",
    "profile",
    "revision",
    "bundleDigest",
    "signature",
  ],
  properties: {
    schemaVersion: { const: PIN_SCHEMA_VERSION },
    profile: PROFILE_NAME,
    revision: { type: "integer", minimum: 1, maximum: 1_000_000_000 },
    bundleDigest: DIGEST_PATTERN,
    signature: { type: "string", pattern: "^[A-Za-z0-9+/]{86}==$" },
  },
};

export interface DeviceTrustRecord {
  readonly schemaVersion: typeof TRUST_SCHEMA_VERSION;
  readonly profile: string;
  readonly revision: number;
  readonly pinnedDigest?: string;
  readonly publicKey?: string;
  readonly updatedAt: string;
}

export interface SignedBundlePin {
  readonly schemaVersion: typeof PIN_SCHEMA_VERSION;
  readonly profile: string;
  readonly revision: number;
  readonly bundleDigest: string;
  readonly signature: string;
}

export type TrustFailureCode =
  | "UNINITIALIZED"
  | "SCOPE_MISMATCH"
  | "PIN_INVALID"
  | "PIN_UNVERIFIED"
  | "UNTRUSTED_BUNDLE"
  | "DIGEST_MISMATCH"
  | "REVISION_ROLLBACK";

export type TrustVerification =
  | {
      readonly ok: true;
      readonly source: "local-pin" | "signed-pin";
      readonly revision: number;
      readonly digest: string;
    }
  | {
      readonly ok: false;
      readonly code: TrustFailureCode;
      readonly message: string;
    };

const fail = (
  code: TrustFailureCode,
  message: string,
): Extract<TrustVerification, { readonly ok: false }> => ({
  ok: false,
  code,
  message,
});

export function pinPayload(
  profile: string,
  revision: number,
  bundleDigest: string,
): string {
  return JSON.stringify({
    schemaVersion: PIN_SCHEMA_VERSION,
    profile,
    revision,
    bundleDigest,
  });
}

export function normalizePublicKeyPem(pem: string): string | undefined {
  const trimmed = pem.trim();
  if (!PUBLIC_KEY_PEM.test(trimmed)) return undefined;
  try {
    const key = createPublicKey(trimmed);
    if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
      return undefined;
    return key.export({ type: "spki", format: "pem" }).toString();
  } catch {
    return undefined;
  }
}

export function signBundlePin(
  profile: string,
  revision: number,
  bundleDigest: string,
  privateKeyPem: string,
): SignedBundlePin {
  if (!PROFILE_RE.test(profile) || profile.length > 64)
    throw new Error("Pin profile must be a valid profile name.");
  if (!Number.isInteger(revision) || revision < 1 || revision > 1_000_000_000)
    throw new Error("Pin revision must be a positive integer.");
  if (!DIGEST_RE.test(bundleDigest))
    throw new Error("Pin bundleDigest must be a sha256 digest.");
  const key = createPrivateKey(privateKeyPem);
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
    throw new Error("Signing key must be an Ed25519 private key.");
  const payload = Buffer.from(pinPayload(profile, revision, bundleDigest));
  const signature = sign(null, payload, key).toString("base64");
  return {
    schemaVersion: PIN_SCHEMA_VERSION,
    profile,
    revision,
    bundleDigest,
    signature,
  };
}

export function verifyBundlePin(
  pin: SignedBundlePin,
  publicKeyPem: string,
): boolean {
  const normalized = normalizePublicKeyPem(publicKeyPem);
  if (normalized === undefined) return false;
  const raw = Buffer.from(pin.signature, "base64");
  if (raw.byteLength !== 64 || raw.toString("base64") !== pin.signature)
    return false;
  const payload = Buffer.from(
    pinPayload(pin.profile, pin.revision, pin.bundleDigest),
  );
  return verify(null, payload, createPublicKey(normalized), raw);
}

function parseClosed(text: string, schema: SchemaObject): unknown {
  const parsed = parseUntrustedJson(text);
  if (!parsed.ok) return undefined;
  let value: unknown;
  try {
    value = parseJsonWithUniqueNames(text);
  } catch {
    return undefined;
  }
  return validateWithSchema(schema, value, "redacted").length === 0
    ? value
    : undefined;
}

export function parseTrustRecord(text: string): DeviceTrustRecord | undefined {
  const value = parseClosed(text, TRUST_RECORD_SCHEMA) as
    DeviceTrustRecord | undefined;
  if (!value) return undefined;
  if (
    value.publicKey !== undefined &&
    normalizePublicKeyPem(value.publicKey) === undefined
  )
    return undefined;
  return value;
}

export function parseSignedPin(bytes: Uint8Array): SignedBundlePin | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const pin = parseClosed(text, SIGNED_PIN_SCHEMA) as
    SignedBundlePin | undefined;
  if (!pin) return undefined;
  const raw = Buffer.from(pin.signature, "base64");
  return raw.byteLength === 64 && raw.toString("base64") === pin.signature
    ? pin
    : undefined;
}

export function verifyBundleTrust(options: {
  readonly trust: DeviceTrustRecord | undefined;
  readonly profile: string;
  readonly bundleDigest: string;
  readonly pinBytes?: Uint8Array | undefined;
  readonly appliedRevision?: number | undefined;
}): TrustVerification {
  const {
    trust,
    profile,
    bundleDigest,
    pinBytes,
    appliedRevision = 0,
  } = options;
  if (!trust)
    return fail(
      "UNINITIALIZED",
      "Run `forge setup init` to bind this device to a profile.",
    );
  if (trust.profile !== profile)
    return fail(
      "SCOPE_MISMATCH",
      "This device is bound to a different profile.",
    );
  const floor = Math.max(trust.revision, Math.max(0, appliedRevision));
  if (pinBytes !== undefined) {
    const pin = parseSignedPin(pinBytes);
    if (!pin) return fail("PIN_INVALID", "bundle.pin.json is malformed.");
    if (!trust.publicKey)
      return fail(
        "PIN_UNVERIFIED",
        "This device has no pinned owner public key for bundle.pin.json.",
      );
    if (pin.profile !== trust.profile)
      return fail(
        "SCOPE_MISMATCH",
        "bundle.pin.json belongs to a different profile.",
      );
    if (!verifyBundlePin(pin, trust.publicKey))
      return fail(
        "PIN_INVALID",
        "bundle.pin.json failed signature verification.",
      );
    if (pin.bundleDigest !== bundleDigest)
      return fail(
        "DIGEST_MISMATCH",
        "The configuration folder does not match bundle.pin.json.",
      );
    if (pin.revision < floor)
      return fail(
        "REVISION_ROLLBACK",
        `bundle.pin.json revision is older than the trusted revision. Ask the owner to sign a new pin at revision ${floor} or higher.`,
      );
    return {
      ok: true,
      source: "signed-pin",
      revision: pin.revision,
      digest: bundleDigest,
    };
  }
  if (trust.publicKey)
    return fail(
      "UNTRUSTED_BUNDLE",
      "Restore the owner-signed bundle.pin.json before trusting or applying this bundle.",
    );
  if (trust.pinnedDigest === undefined || trust.revision < 1)
    return fail(
      "UNTRUSTED_BUNDLE",
      "Approve this bundle with `forge setup trust` before applying.",
    );
  if (trust.pinnedDigest !== bundleDigest)
    return fail(
      "DIGEST_MISMATCH",
      "The configuration folder changed since the last trusted approval.",
    );
  if (trust.revision < appliedRevision)
    return fail(
      "REVISION_ROLLBACK",
      "The trusted revision is older than the applied revision.",
    );
  return {
    ok: true,
    source: "local-pin",
    revision: trust.revision,
    digest: bundleDigest,
  };
}
