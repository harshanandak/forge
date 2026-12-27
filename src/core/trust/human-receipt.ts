import {
  createHash,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

export interface HumanApproval {
  readonly requestId: string;
  readonly op: string;
  readonly deviceId: string;
  readonly projectId: string | null;
  readonly digest: string;
  readonly effects: readonly string[];
}
interface TimedApproval extends HumanApproval {
  readonly issuedAt: number;
  readonly expiresAt: number;
}
const schemaVersion = "forge.human-approval/1";
export interface HumanReceipt extends TimedApproval {
  readonly schemaVersion: typeof schemaVersion;
  readonly keyId: string;
  readonly signature: string;
}

type Refusal =
  | "malformed"
  | "mismatch"
  | "expired"
  | "future"
  | "lifetime"
  | "unknown-key"
  | "revoked"
  | "key-type"
  | "signature";
type Verification =
  { ok: true; receipt: HumanReceipt } | { ok: false; reason: Refusal };

export function keyIdOf(key: KeyObject): string {
  const raw = key.export({ format: "jwk" }).x;
  if (!raw) throw new TypeError("Missing public key");
  return createHash("sha256")
    .update(Buffer.from(raw, "base64url"))
    .digest("hex");
}

function message(r: TimedApproval, keyId: string): Buffer {
  return Buffer.from(
    JSON.stringify([
      "forge.human-approval.v1",
      r.requestId,
      r.op,
      r.deviceId,
      r.projectId,
      r.digest,
      r.effects,
      r.issuedAt,
      r.expiresAt,
      keyId,
    ]),
  );
}

function data(obj: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(obj, key);
  return descriptor?.enumerable && Object.hasOwn(descriptor, "value")
    ? descriptor.value
    : undefined;
}
function validText(v: unknown): v is string {
  return typeof v === "string" && v.length <= 256 && v.trim().length > 0;
}
function timestamp(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function snapshot(value: unknown): HumanReceipt | undefined {
  if (!value || typeof value !== "object") return;
  const proto: unknown = Object.getPrototypeOf(value);
  if (
    (proto !== null && proto !== Object.prototype) ||
    Reflect.ownKeys(value).length !== 11
  )
    return;
  const requestId = data(value, "requestId");
  const op = data(value, "op");
  const deviceId = data(value, "deviceId");
  const projectId = data(value, "projectId");
  const digest = data(value, "digest");
  const list = data(value, "effects");
  const issuedAt = data(value, "issuedAt");
  const expiresAt = data(value, "expiresAt");
  const keyId = data(value, "keyId");
  const signature = data(value, "signature");
  if (
    data(value, "schemaVersion") !== schemaVersion ||
    !validText(requestId) ||
    !validText(op) ||
    !validText(deviceId) ||
    (projectId !== null && !validText(projectId)) ||
    !validText(digest) ||
    !/^sha256:[0-9a-f]{64}$/.test(digest) ||
    !validText(keyId) ||
    !/^[0-9a-f]{64}$/.test(keyId) ||
    !validText(signature) ||
    !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(signature) ||
    !timestamp(issuedAt) ||
    !timestamp(expiresAt) ||
    !Array.isArray(list)
  )
    return;
  const length = list.length;
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > 64 ||
    Reflect.ownKeys(list).length !== length + 1
  )
    return;
  const effects: string[] = [];
  for (let i = 0; i < length; i++) {
    const item = data(list, String(i));
    if (!validText(item) || item <= (effects[i - 1] ?? "")) return;
    effects.push(item);
  }
  const receipt: HumanReceipt = {
    schemaVersion,
    requestId,
    op,
    deviceId,
    projectId,
    digest,
    effects,
    issuedAt,
    expiresAt,
    keyId,
    signature,
  };
  if (Buffer.byteLength(JSON.stringify(receipt)) <= 16384) return receipt;
}

function validLifetime(r: TimedApproval): boolean {
  return r.expiresAt > r.issuedAt && r.expiresAt - r.issuedAt <= 900_000;
}
export function signHumanReceipt(
  input: TimedApproval,
  privateKey: KeyObject,
): HumanReceipt {
  if (
    privateKey.type !== "private" ||
    privateKey.asymmetricKeyType !== "ed25519"
  )
    throw new TypeError("Expected Ed25519 private key");
  const keyId = keyIdOf(createPublicKey(privateKey));
  const r = snapshot({
    ...input,
    schemaVersion,
    keyId,
    signature: "A".repeat(86),
  });
  if (!r || !validLifetime(r)) throw new TypeError("Invalid approval");
  return {
    ...r,
    signature: sign(null, message(r, keyId), privateKey).toString("base64url"),
  };
}

export function verifyHumanReceipt(
  value: unknown,
  expected: HumanApproval,
  trusted: ReadonlyMap<string, KeyObject>,
  revoked: ReadonlySet<string>,
  now: number,
): Verification {
  try {
    const r = snapshot(value);
    if (!r || !timestamp(now)) return { ok: false, reason: "malformed" };
    if (!validLifetime(r)) return { ok: false, reason: "lifetime" };
    if (r.expiresAt <= now) return { ok: false, reason: "expired" };
    if (r.issuedAt - now > 60_000) return { ok: false, reason: "future" };
    if (
      r.requestId !== expected.requestId ||
      r.op !== expected.op ||
      r.deviceId !== expected.deviceId ||
      r.projectId !== expected.projectId ||
      r.digest !== expected.digest ||
      !Array.isArray(expected.effects) ||
      r.effects.length !== expected.effects.length ||
      r.effects.some((item, i) => item !== expected.effects[i])
    )
      return { ok: false, reason: "mismatch" };
    if (revoked.has(r.keyId)) return { ok: false, reason: "revoked" };
    const key = trusted.get(r.keyId);
    if (!key) return { ok: false, reason: "unknown-key" };
    if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
      return { ok: false, reason: "key-type" };
    if (keyIdOf(key) !== r.keyId) return { ok: false, reason: "unknown-key" };
    if (
      !verify(
        null,
        message(r, r.keyId),
        key,
        Buffer.from(r.signature, "base64url"),
      )
    )
      return { ok: false, reason: "signature" };
    return { ok: true, receipt: r };
  } catch {
    return { ok: false, reason: "malformed" };
  }
}
