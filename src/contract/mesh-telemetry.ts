import {
  createHash,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { ForgeFailure } from "./failure.ts";

export interface Metrics {
  cpuPressurePct: number;
  freeMemoryMb: number;
  freeDiskMb: number;
}
export interface Sample extends Metrics {
  nodeId: string;
  role: "hub" | "worker";
  seq: number;
  sampledAtMs: number;
  ttlMs: number;
}
export interface Telemetry extends Sample {
  v: 1;
  keyId: string;
  signature: string;
}
export type Lookup = (
  id: string,
) => { role: Sample["role"]; publicKey: KeyObject } | undefined;
export function invalidTelemetry(): never {
  throw new ForgeFailure({
    code: "MESH_TELEMETRY_INVALID",
    message: "Invalid mesh telemetry",
    retry: "never",
  });
}
export function natural(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
}
export function nextTelemetrySeq(last: number, now: number): number {
  if (!natural(last) || !natural(now) || last === Number.MAX_SAFE_INTEGER)
    invalidTelemetry();
  return Math.max(last + 1, now);
}
function keyId(key: KeyObject) {
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
    invalidTelemetry();
  return (
    "sha256:" +
    createHash("sha256")
      .update(key.export({ type: "spki", format: "der" }))
      .digest("hex")
  );
}
const fields = [
  "v",
  "nodeId",
  "role",
  "keyId",
  "seq",
  "sampledAtMs",
  "ttlMs",
  "cpuPressurePct",
  "freeMemoryMb",
  "freeDiskMb",
] as const;
function bytes(t: Telemetry) {
  if (
    Reflect.ownKeys(t).length !== fields.length + 1 ||
    ![...fields, "signature"].every((k) => Object.hasOwn(t, k)) ||
    t.v !== 1 ||
    typeof t.keyId !== "string" ||
    typeof t.nodeId !== "string" ||
    !t.nodeId.trim() ||
    t.nodeId.trim() !== t.nodeId ||
    t.nodeId.includes("\0") ||
    (t.role !== "hub" && t.role !== "worker") ||
    !natural(t.seq) ||
    !t.seq ||
    !natural(t.sampledAtMs) ||
    !natural(t.ttlMs) ||
    t.ttlMs < 5000 ||
    t.ttlMs > 300000 ||
    !natural(t.freeMemoryMb) ||
    !natural(t.freeDiskMb) ||
    !Number.isFinite(t.cpuPressurePct) ||
    Object.is(t.cpuPressurePct, -0) ||
    t.cpuPressurePct < 0 ||
    t.cpuPressurePct > 100
  )
    invalidTelemetry();
  return Buffer.from(
    JSON.stringify(["forge-mesh-telemetry-v1", ...fields.map((k) => t[k])]),
  );
}
export function signTelemetry(sample: Sample, key: KeyObject): Telemetry {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
    invalidTelemetry();
  const t: Telemetry = {
    ...sample,
    v: 1,
    keyId: keyId(createPublicKey(key)),
    signature: "",
  };
  t.signature = sign(null, bytes(t), key).toString("base64");
  return t;
}
export function verifyTelemetry(
  raw: unknown,
  lookup: Lookup,
  now: number,
  last: number,
): Telemetry {
  if (
    !raw ||
    typeof raw !== "object" ||
    Object.getPrototypeOf(raw) !== Object.prototype
  )
    invalidTelemetry();
  const t = raw as Telemetry;
  const data = bytes(t);
  const peer = lookup(t.nodeId);
  if (
    !peer ||
    peer.role !== t.role ||
    keyId(peer.publicKey) !== t.keyId ||
    !natural(now) ||
    !natural(last) ||
    t.seq <= last ||
    t.sampledAtMs - now > 60000 ||
    now - t.sampledAtMs >= t.ttlMs ||
    typeof t.signature !== "string" ||
    t.signature.length !== 88
  )
    invalidTelemetry();
  const sig = Buffer.from(t.signature, "base64");
  if (
    sig.length !== 64 ||
    sig.toString("base64") !== t.signature ||
    !verify(null, data, peer.publicKey, sig)
  )
    invalidTelemetry();
  return t;
}
export function encodeTelemetry(value: Telemetry): Buffer {
  bytes(value);
  if (
    !/^sha256:[0-9a-f]{64}$/.test(value.keyId) ||
    typeof value.signature !== "string" ||
    !/^[A-Za-z0-9+/]{86}==$/.test(value.signature)
  )
    invalidTelemetry();
  return Buffer.from(JSON.stringify(value, [...fields, "signature"]));
}
