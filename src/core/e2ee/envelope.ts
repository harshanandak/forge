import { Buffer } from "node:buffer";
import { ForgeFailure } from "../../contract/failure.ts";
import { canonicalJson, isObject } from "../config/pointer.ts";

export const E2EE_ALG = "A256GCM";
const KEY_BYTES = 32;
const SALT_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE_FIELDS = ["alg", "ct", "iv", "kid", "originSeq", "salt", "v"];
const WRAPPED_FIELDS = ["alg", "ct", "iv", "salt", "v"];

export type SlotBinding = {
  readonly projectIdentity: string;
  readonly collection: string;
  readonly slotKey: string;
  readonly op: string;
  readonly revision: number;
};

export type SlotEnvelope = {
  readonly v: 1;
  readonly alg: typeof E2EE_ALG;
  readonly kid: number;
  readonly originSeq: number;
  readonly salt: string;
  readonly iv: string;
  readonly ct: string;
};

export type WrappedKey = Omit<SlotEnvelope, "kid" | "originSeq">;

type Sealed = Pick<SlotEnvelope, "salt" | "iv" | "ct">;

const failure = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });

const envelopeInvalid = () =>
  failure("E2EE_ENVELOPE_INVALID", "The e2ee_v1 envelope is malformed");

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

function keyBytes(key: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES)
    throw failure("INPUT_INVALID", "E2EE keys are exactly 32 bytes");
  return new Uint8Array(key);
}

function checkedBinding(binding: SlotBinding, kid: number, originSeq: number) {
  const { projectIdentity, collection, slotKey, op, revision } = binding;
  if (
    ![projectIdentity, collection, slotKey, op].every(isText) ||
    ![revision, kid, originSeq].every(isCount)
  )
    throw failure(
      "INPUT_INVALID",
      "An e2ee_v1 slot needs text identity, collection, slot and op and whole-number revision, kid and originSeq",
    );
  return {
    info: canonicalJson([
      "forge/e2ee/v1/key",
      projectIdentity,
      collection,
      slotKey,
      revision,
      kid,
      originSeq,
    ]),
    aad: canonicalJson([
      "forge/e2ee/v1/aad",
      projectIdentity,
      collection,
      slotKey,
      op,
      revision,
      kid,
      originSeq,
    ]),
  };
}

const text = (value: string) => new TextEncoder().encode(value);
const encoded = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

function decoded(value: unknown, length?: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string") throw envelopeInvalid();
  const bytes = Buffer.from(value, "base64url");
  if (
    bytes.toString("base64url") !== value ||
    (length === undefined ? bytes.length < TAG_BYTES : bytes.length !== length)
  )
    throw envelopeInvalid();
  return new Uint8Array(bytes);
}

async function singleUseKey(
  ikm: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  info: string,
  usage: "encrypt" | "decrypt",
) {
  const base = await crypto.subtle.importKey("raw", ikm, "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: text(info) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

async function seal(
  key: Uint8Array,
  info: string,
  aad: string,
  plaintext: Uint8Array,
): Promise<Sealed> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const recordKey = await singleUseKey(keyBytes(key), salt, info, "encrypt");
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: text(aad) },
    recordKey,
    new Uint8Array(plaintext),
  );
  return {
    salt: encoded(salt),
    iv: encoded(iv),
    ct: encoded(new Uint8Array(ct)),
  };
}

async function open(
  key: Uint8Array,
  info: string,
  aad: string,
  sealed: Readonly<Record<string, unknown>>,
): Promise<Uint8Array> {
  const salt = decoded(sealed.salt, SALT_BYTES);
  const iv = decoded(sealed.iv, IV_BYTES);
  const ct = decoded(sealed.ct);
  const recordKey = await singleUseKey(keyBytes(key), salt, info, "decrypt");
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: text(aad) },
        recordKey,
        ct,
      ),
    );
  } catch {
    throw failure(
      "E2EE_AUTH_TAG_INVALID",
      "The e2ee_v1 ciphertext does not authenticate for this key and slot",
    );
  }
}

function shaped(
  value: unknown,
  fields: readonly string[],
): Readonly<Record<string, unknown>> {
  if (
    !isObject(value) ||
    Object.keys(value).sort().join() !== fields.join() ||
    value.v !== 1 ||
    value.alg !== E2EE_ALG
  )
    throw envelopeInvalid();
  return value;
}

export async function sealSlot(
  pmk: Uint8Array,
  kid: number,
  originSeq: number,
  binding: SlotBinding,
  plaintext: Uint8Array,
): Promise<SlotEnvelope> {
  const { info, aad } = checkedBinding(binding, kid, originSeq);
  const sealed = await seal(pmk, info, aad, plaintext);
  return { v: 1, alg: E2EE_ALG, kid, originSeq, ...sealed };
}

export function envelopeKid(envelope: unknown): number {
  const value = shaped(envelope, ENVELOPE_FIELDS);
  if (!isCount(value.kid) || !isCount(value.originSeq)) throw envelopeInvalid();
  return value.kid;
}

export async function openSlot(
  pmk: Uint8Array,
  envelope: unknown,
  binding: SlotBinding,
): Promise<Uint8Array> {
  envelopeKid(envelope);
  const value = envelope as SlotEnvelope;
  const { info, aad } = checkedBinding(binding, value.kid, value.originSeq);
  return open(pmk, info, aad, value);
}

export async function wrapKey(
  key: Uint8Array,
  context: readonly (string | number)[],
  secret: Uint8Array,
): Promise<WrappedKey> {
  const text = canonicalJson(context);
  const sealed = await seal(key, text, text, secret);
  return { v: 1, alg: E2EE_ALG, ...sealed };
}

export function unwrapKey(
  key: Uint8Array,
  context: readonly (string | number)[],
  blob: unknown,
): Promise<Uint8Array> {
  const text = canonicalJson(context);
  return open(key, text, text, shaped(blob, WRAPPED_FIELDS));
}

const recoveryContext = (projectIdentity: string) => {
  if (!isText(projectIdentity))
    throw failure("INPUT_INVALID", "Recovery wraps need a project identity");
  return ["forge/e2ee/v1/recovery", projectIdentity];
};

export const wrapWithRecovery = async (
  recoveryKey: Uint8Array,
  projectIdentity: string,
  secret: Uint8Array,
): Promise<WrappedKey> =>
  wrapKey(recoveryKey, recoveryContext(projectIdentity), secret);

export const unwrapWithRecovery = async (
  recoveryKey: Uint8Array,
  projectIdentity: string,
  blob: unknown,
): Promise<Uint8Array> =>
  unwrapKey(recoveryKey, recoveryContext(projectIdentity), blob);
