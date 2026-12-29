import { Buffer } from "node:buffer";
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import type { SqlDatabase, SqlRow, SqlValue } from "../../src/ports/store.ts";
import { canonicalStorage, rowStoreOf } from "./store.ts";
import {
  activeDekBinding,
  hasDekRow,
  type Dek,
  type DekScope,
} from "./v3-dek.ts";

export const ROW_ENCRYPTION_OVERHEAD = 1 + 4 + 32 + 12 + 16;
export const PLAINTEXT_BODY_BYTES = `length(CAST(body AS BLOB))-CASE WHEN typeof(body)='blob' THEN ${ROW_ENCRYPTION_OVERHEAD} ELSE 0 END`;

const FORMAT_VERSION = 1;
const KEY_BYTES = 32;

export interface RowCipher {
  readonly project: string;
  readonly scope: string;
  readonly version: number;
  readonly key: Uint8Array;
  readonly kekId: string;
  readonly cacheDeadline: number | undefined;
}

export const rowCipherOf = (scope: DekScope, dek: Dek): RowCipher => ({
  project: scope.project,
  scope: scope.scope,
  version: dek.version,
  key: dek.key,
  kekId: dek.kekId,
  cacheDeadline: dek.cacheDeadline,
});

const storageCiphers = new WeakMap<object, RowCipher | null>();
const resealedStores = new WeakSet<object>();

export function storageRowsResealed(storage: object): boolean {
  return resealedStores.has(canonicalStorage(storage));
}

export function markStorageRowsResealed(storage: object): void {
  resealedStores.add(canonicalStorage(storage));
}

export function bindStorageRowCipher(
  storage: object,
  cipher: RowCipher | null | undefined,
): void {
  const key = canonicalStorage(storage);
  if (cipher === null) resealedStores.delete(key);
  if (cipher === undefined) storageCiphers.delete(key);
  else storageCiphers.set(key, cipher);
}

export function storageRowCipher(
  storage: object,
): RowCipher | null | undefined {
  return storageCiphers.get(canonicalStorage(storage));
}

export const rowCipherExpired = (cipher: RowCipher): boolean =>
  !cipher.kekId.startsWith("kek-") &&
  (cipher.cacheDeadline === undefined || cipher.cacheDeadline <= Date.now());

export function hasStorageRowCipher(storage: object): boolean {
  const cipher = storageRowCipher(storage);
  return cipher !== undefined && cipher !== null && !rowCipherExpired(cipher);
}

function cipherOf(db: SqlDatabase): RowCipher | null | undefined {
  const storage = rowStoreOf(db);
  return storage === undefined ? undefined : storageCiphers.get(storage);
}

export function hasActiveDbRowCipher(db: SqlDatabase): boolean {
  const cipher = cipherOf(db);
  return cipher !== undefined && cipher !== null && !rowCipherExpired(cipher);
}

export const kmsUnavailable = () =>
  new ForgeFailure({
    code: "KMS_UNAVAILABLE",
    message: "The project data key cannot be unwrapped by the configured key",
    retry: "never",
  });

const integrity = () =>
  new ForgeFailure({
    code: "UNAVAILABLE",
    message: "Cloud v3 root is unavailable",
    retry: "never",
  });

function binding(cipher: RowCipher, kind: string, id: string): Buffer {
  return Buffer.from(
    canonicalJson([
      "forge/tier1/row/v1",
      cipher.project,
      cipher.scope,
      cipher.version,
      kind,
      id,
    ]),
  );
}

function rowKey(cipher: RowCipher, salt: Uint8Array, info: Uint8Array) {
  return new Uint8Array(hkdfSync("sha256", cipher.key, salt, info, KEY_BYTES));
}

export function sealBody(
  db: SqlDatabase,
  kind: string,
  id: string,
  text: string,
): SqlValue {
  const cipher = cipherOf(db);
  if (cipher === null) return text;
  if (cipher === undefined) {
    if (hasDekRow(db)) throw kmsUnavailable();
    return text;
  }
  if (rowCipherExpired(cipher)) throw kmsUnavailable();
  if (!cipher.kekId.startsWith("kek-")) {
    const active = activeDekBinding(db);
    if (active?.version !== cipher.version || active.kekId !== cipher.kekId)
      throw kmsUnavailable();
  }
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const aad = binding(cipher, kind, id);
  const key = rowKey(cipher, salt, aad);
  const encrypt = createCipheriv("aes-256-gcm", key, iv);
  encrypt.setAAD(aad);
  const plaintext = Buffer.from(text, "utf8");
  const encrypted = Buffer.concat([encrypt.update(plaintext), encrypt.final()]);
  const out = Buffer.alloc(ROW_ENCRYPTION_OVERHEAD + encrypted.length);
  out.writeUInt8(FORMAT_VERSION, 0);
  out.writeUInt32BE(cipher.version, 1);
  salt.copy(out, 5);
  iv.copy(out, 37);
  encrypted.copy(out, 49);
  encrypt.getAuthTag().copy(out, 49 + encrypted.length);
  return new Uint8Array(out);
}

export function openBody(
  db: SqlDatabase,
  kind: string,
  id: string,
  stored: SqlValue,
): string {
  if (typeof stored === "string") {
    const bound = cipherOf(db);
    if (bound !== undefined && bound !== null && rowCipherExpired(bound))
      throw kmsUnavailable();
    return stored;
  }
  if (!(stored instanceof Uint8Array)) throw integrity();
  if (stored.length < ROW_ENCRYPTION_OVERHEAD || stored[0] !== FORMAT_VERSION)
    throw integrity();
  const cipher = cipherOf(db);
  if (cipher === undefined || cipher === null) throw kmsUnavailable();
  if (rowCipherExpired(cipher)) throw kmsUnavailable();
  const version = Buffer.from(stored.subarray(1, 5)).readUInt32BE(0);
  if (version !== cipher.version) throw kmsUnavailable();
  const salt = stored.subarray(5, 37);
  const iv = stored.subarray(37, 49);
  const tag = stored.subarray(stored.length - 16);
  const encrypted = stored.subarray(49, stored.length - 16);
  const aad = binding(cipher, kind, id);
  const key = rowKey(cipher, salt, aad);
  try {
    const decrypt = createDecipheriv("aes-256-gcm", key, iv);
    decrypt.setAAD(aad);
    decrypt.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decrypt.update(encrypted),
      decrypt.final(),
    ]);
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  } catch {
    throw integrity();
  }
}

export function openBodyRows(
  db: SqlDatabase,
  kind: string,
  rows: readonly SqlRow[],
  id: (row: SqlRow) => string,
): SqlRow[] {
  return rows.map((row) => {
    const stored = row.body as SqlValue;
    return {
      ...row,
      body: stored === null ? null : openBody(db, kind, id(row), stored),
    };
  });
}
