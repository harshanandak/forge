import { Buffer } from "node:buffer";
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { contextOf, platformKeyWrap, type DekScope } from "./v3-dek.ts";
import { PORTABLE_MAX_BYTES } from "./v3-restore.ts";
import { storageRowCipher } from "./v3-rows.ts";
import type { PortableObjectStore } from "./v3-store.ts";

interface PortableBinding {
  put(key: string, bytes: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{
    arrayBuffer(): Promise<ArrayBuffer>;
    size?: unknown;
  } | null>;
}

const MAGIC = Buffer.from("FORGER2E");
const VERSION = 1;
const KEY_BYTES = 32;
const MAX_KEK_ID_BYTES = 128;
const MAX_WRAPPED_BYTES = 4096;
const FIXED_OVERHEAD = 8 + 1 + 4 + 2 + 4 + 32 + 12 + 16;
const SEALED_CAP =
  PORTABLE_MAX_BYTES + FIXED_OVERHEAD + MAX_KEK_ID_BYTES + MAX_WRAPPED_BYTES;

const kmsUnavailable = () =>
  new ForgeFailure({
    code: "KMS_UNAVAILABLE",
    message: "The project data key cannot be unwrapped by the configured key",
    retry: "never",
  });

const integrity = () =>
  new ForgeFailure({
    code: "UNAVAILABLE",
    message: "Cloud v3 portable object is unavailable",
    retry: "never",
  });

const utf8 = (bytes: Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw integrity();
  }
};

const binding = (domain: string, parts: readonly (string | number)[]) =>
  Buffer.from(canonicalJson([domain, ...parts]));

const aad = (
  scope: DekScope,
  version: number,
  kekId: string,
  wrapped: string,
  name: string,
) =>
  binding("forge/tier1/object/v1", [
    scope.project,
    scope.scope,
    version,
    kekId,
    wrapped,
    name,
  ]);

const info = (scope: DekScope, version: number, name: string) =>
  binding("forge/tier1/object-key/v1", [
    scope.project,
    scope.scope,
    version,
    name,
  ]);

async function sealObject(
  scope: DekScope,
  version: number,
  dek: Uint8Array,
  wrap: NonNullable<ReturnType<typeof platformKeyWrap>>,
  name: string,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const wrapped = await wrap.wrap(dek, contextOf(scope, version, wrap.kekId));
  const kekId = Buffer.from(wrap.kekId);
  const wrappedBytes = Buffer.from(wrapped);
  if (
    kekId.length > MAX_KEK_ID_BYTES ||
    wrappedBytes.length > MAX_WRAPPED_BYTES
  )
    throw kmsUnavailable();
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = new Uint8Array(
    hkdfSync("sha256", dek, salt, info(scope, version, name), KEY_BYTES),
  );
  const encrypt = createCipheriv("aes-256-gcm", key, iv);
  encrypt.setAAD(aad(scope, version, wrap.kekId, wrapped, name));
  const encrypted = Buffer.concat([
    encrypt.update(Buffer.from(plaintext)),
    encrypt.final(),
  ]);
  const head = Buffer.alloc(7);
  head.writeUInt8(VERSION, 0);
  head.writeUInt32BE(version, 1);
  head.writeUInt16BE(kekId.length, 5);
  const wrappedLength = Buffer.alloc(4);
  wrappedLength.writeUInt32BE(wrappedBytes.length);
  return new Uint8Array(
    Buffer.concat([
      MAGIC,
      head,
      kekId,
      wrappedLength,
      wrappedBytes,
      salt,
      iv,
      encrypted,
      encrypt.getAuthTag(),
    ]),
  );
}

function parseObject(stored: Uint8Array) {
  if (
    stored.length < FIXED_OVERHEAD ||
    !MAGIC.equals(Buffer.from(stored.subarray(0, MAGIC.length))) ||
    stored[MAGIC.length] !== VERSION
  )
    throw integrity();
  const buffer = Buffer.from(stored);
  let at = MAGIC.length + 1;
  const version = buffer.readUInt32BE(at);
  at += 4;
  if (version < 1) throw integrity();
  const take = (length: number, max: number, tail: number) => {
    if (length < 1 || length > max || at + length + tail > stored.length)
      throw integrity();
    const part = stored.subarray(at, at + length);
    at += length;
    return part;
  };
  const kekLength = buffer.readUInt16BE(at);
  at += 2;
  const kekId = utf8(take(kekLength, MAX_KEK_ID_BYTES, 4 + 32 + 12 + 16));
  const wrappedLength = buffer.readUInt32BE(at);
  at += 4;
  const wrapped = utf8(take(wrappedLength, MAX_WRAPPED_BYTES, 32 + 12 + 16));
  const salt = take(32, 32, 12 + 16);
  const iv = take(12, 12, 16);
  return {
    version,
    kekId,
    wrapped,
    salt,
    iv,
    encrypted: stored.subarray(at, stored.length - 16),
    tag: stored.subarray(stored.length - 16),
  };
}

const isSealed = (bytes: Uint8Array) =>
  bytes.length >= MAGIC.length &&
  MAGIC.equals(Buffer.from(bytes.subarray(0, MAGIC.length)));

function decryptObject(
  parsed: ReturnType<typeof parseObject>,
  scope: DekScope,
  name: string,
  dek: Uint8Array,
): Uint8Array | undefined {
  if (dek.length !== KEY_BYTES) return undefined;
  const keyInfo = info(scope, parsed.version, name);
  const key = new Uint8Array(
    hkdfSync("sha256", dek, parsed.salt, keyInfo, KEY_BYTES),
  );
  try {
    const decrypt = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(parsed.iv),
    );
    decrypt.setAAD(
      aad(scope, parsed.version, parsed.kekId, parsed.wrapped, name),
    );
    decrypt.setAuthTag(Buffer.from(parsed.tag));
    return new Uint8Array(
      Buffer.concat([
        decrypt.update(Buffer.from(parsed.encrypted)),
        decrypt.final(),
      ]),
    );
  } catch {
    return undefined;
  }
}

async function openObject(
  env: unknown,
  storage: object | undefined,
  scopeOf: (() => DekScope | undefined) | undefined,
  name: string,
  stored: Uint8Array,
): Promise<Uint8Array> {
  if (!isSealed(stored)) {
    if (stored.length > PORTABLE_MAX_BYTES) throw integrity();
    return stored;
  }
  const parsed = parseObject(stored);
  const cipher = storage === undefined ? undefined : storageRowCipher(storage);
  const scope = cipher
    ? { project: cipher.project, scope: cipher.scope }
    : scopeOf?.();
  if (scope === undefined) throw kmsUnavailable();
  let plaintext: Uint8Array | undefined;
  if (cipher && cipher.version === parsed.version)
    plaintext = decryptObject(parsed, scope, name, cipher.key);
  if (plaintext === undefined) {
    const wrap = platformKeyWrap(
      (env ?? {}) as Readonly<Record<string, unknown>>,
    );
    if (wrap === undefined) throw kmsUnavailable();
    let dek: Uint8Array;
    try {
      dek = await wrap.unwrap(
        parsed.kekId,
        parsed.wrapped,
        contextOf(scope, parsed.version, parsed.kekId),
      );
    } catch {
      throw kmsUnavailable();
    }
    plaintext = decryptObject(parsed, scope, name, dek);
  }
  if (plaintext === undefined || plaintext.length > PORTABLE_MAX_BYTES)
    throw integrity();
  return plaintext;
}

export function portableObjectStore(
  env: unknown,
  storage?: object,
  scopeOf?: () => DekScope | undefined,
): PortableObjectStore | undefined {
  const binding = (env ?? {}) as { FORGE_V3_PORTABLE_R2?: unknown };
  const candidate = binding.FORGE_V3_PORTABLE_R2 as PortableBinding | undefined;
  if (candidate === undefined || candidate === null) return undefined;
  if (
    typeof candidate.put !== "function" ||
    typeof candidate.get !== "function"
  )
    throw new TypeError("FORGE_V3_PORTABLE_R2 must be an R2 bucket binding");
  return {
    async put(key, bytes) {
      if (bytes.length > PORTABLE_MAX_BYTES) throw integrity();
      const cipher =
        storage === undefined ? undefined : storageRowCipher(storage);
      if (!cipher) {
        await candidate.put(key, bytes);
        return;
      }
      const wrap = platformKeyWrap(
        (env ?? {}) as Readonly<Record<string, unknown>>,
      );
      if (wrap === undefined) throw kmsUnavailable();
      await candidate.put(
        key,
        await sealObject(
          { project: cipher.project, scope: cipher.scope },
          cipher.version,
          cipher.key,
          wrap,
          key,
          bytes,
        ),
      );
    },
    async get(key) {
      const object = await candidate.get(key);
      if (object === null) return null;
      if (
        typeof object.size === "number" &&
        (!Number.isSafeInteger(object.size) || object.size > SEALED_CAP)
      )
        throw integrity();
      const stored = new Uint8Array(await object.arrayBuffer());
      if (stored.length > SEALED_CAP) throw integrity();
      return openObject(env, storage, scopeOf, key, stored);
    },
  };
}
