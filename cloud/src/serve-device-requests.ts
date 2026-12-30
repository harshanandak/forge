import { strongKey } from "../../src/contract/strong-key.ts";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail } from "../../src/serve/errors.ts";
import {
  addPending,
  type ApprovalRequest,
  linkApproval,
  readApproved,
  refuse,
} from "./serve-approvals.ts";
import { admitV3TokenInput } from "./v3-tokens.ts";

const DEVICE_LOGIN_DOMAIN = "forge/serve/device-login/v1";
const DEVICE_REQUEST_MS = 10 * 60 * 1000;
const REQUEST_FIELDS = new Set([
  "publicKey",
  "device",
  "name",
  "requester",
  "session",
  "agent",
  "harness",
  "ttlMs",
]);

const canonical = (value: unknown, bytes: number): value is string => {
  if (typeof value !== "string") return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === bytes && decoded.toString("base64url") === value;
};
const fingerprintOf = (publicKey: string) =>
  createHash("sha256")
    .update(Buffer.from(publicKey, "base64url"))
    .digest("hex");
const record = (input: unknown): input is Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input);

export const deviceLoginMessage = (
  project: string,
  id: string,
  publicKey: string,
) => Buffer.from(JSON.stringify([DEVICE_LOGIN_DOMAIN, project, id, publicKey]));

export function requestDevice(
  db: SqlDatabase,
  seal: string,
  project: string,
  input: unknown,
  now: number,
): { id: string; expiresAt: number; fingerprint: string } {
  if (
    !record(input) ||
    Object.keys(input).some((key) => !REQUEST_FIELDS.has(key))
  )
    throw fail("INPUT_INVALID", "Device request has unknown fields");
  const { publicKey, agent = null, harness = null, ...labels } = input;
  if (!strongKey(publicKey))
    throw fail("INPUT_INVALID", "publicKey must be a base64url Ed25519 key");
  if (
    ![labels.device, labels.name, labels.requester, labels.session].every(
      (value) => typeof value === "string",
    ) ||
    ![agent, harness].every(
      (value) => value === null || typeof value === "string",
    ) ||
    typeof labels.ttlMs !== "number"
  )
    throw fail("INPUT_INVALID", "Device request fields are invalid");
  const request = {
    ...labels,
    agent,
    harness,
    id: randomBytes(32).toString("base64url"),
    fingerprint: fingerprintOf(publicKey),
    project,
    expiresAt: now + DEVICE_REQUEST_MS,
  } as unknown as ApprovalRequest;
  admitV3TokenInput(request);
  addPending(db, seal, request, now);
  return {
    id: request.id,
    expiresAt: request.expiresAt,
    fingerprint: request.fingerprint,
  };
}

function proven(project: string, input: unknown) {
  if (!record(input)) refuse();
  const keyed = input.renewable === true;
  if (Object.keys(input).length !== (keyed ? 4 : 3)) refuse();
  const { id, publicKey, signature } = input;
  if (!canonical(id, 32) || !strongKey(publicKey) || !canonical(signature, 64))
    refuse();
  verifyDevice(
    publicKey,
    signature,
    keyed
      ? Buffer.from(
          JSON.stringify([
            "forge/serve/device-login-renewable/v1",
            project,
            id,
            publicKey,
          ]),
        )
      : deviceLoginMessage(project, id, publicKey),
  );
  return {
    id,
    fingerprint: fingerprintOf(publicKey),
    key: keyed ? publicKey : undefined,
  };
}
export function verifyDevice(
  publicKey: string,
  signature: unknown,
  message: Buffer,
) {
  if (!canonical(signature, 64) || !strongKey(publicKey)) refuse();
  let valid = false;
  try {
    valid = verify(
      null,
      message,
      createPublicKey({
        format: "jwk",
        key: { kty: "OKP", crv: "Ed25519", x: publicKey },
      }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    refuse();
  }
  if (!valid) refuse();
}

type Terms = Pick<
  ApprovalRequest,
  "device" | "session" | "agent" | "harness" | "ttlMs"
>;

export async function redeemDevice<T extends { readonly token: string }>(
  db: SqlDatabase,
  seal: string,
  project: string,
  input: unknown,
  now: number,
  issue: (key?: string) => Promise<(approved: Terms, now: number) => T>,
): Promise<T> {
  const { id, fingerprint, key } = proven(project, input);
  const insert = await issue(key);
  return db.transaction(() => {
    const approved = readApproved(db, seal, id, now, { fingerprint, project });
    const { device, session, agent, harness, ttlMs } = approved;
    const issued = insert({ device, session, agent, harness, ttlMs }, now);
    linkApproval(db, seal, issued.token, id, now, approved);
    return issued;
  });
}
