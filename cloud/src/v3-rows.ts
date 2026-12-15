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
import type { Dek, DekScope } from "./v3-dek.ts";

export const ROW_ENCRYPTION_OVERHEAD = 1 + 4 + 32 + 12 + 16;
export const PLAINTEXT_BODY_BYTES = `length(CAST(body AS BLOB))-CASE WHEN typeof(body)='blob' THEN ${ROW_ENCRYPTION_OVERHEAD} ELSE 0 END`;

const FORMAT_VERSION = 1;
const KEY_BYTES = 32;

export interface RowCipher {
  readonly project: string;
  readonly scope: string;
  readonly version: number;
  readonly key: Uint8Array;
}

export const rowCipherOf = (scope: DekScope, dek: Dek): RowCipher => ({
  project: scope.project,
  scope: scope.scope,
  version: dek.version,
  key: dek.key,
});

const storageCiphers = new WeakMap<object, RowCipher>();
const databaseStores = new WeakMap<SqlDatabase, object>();

export function bindStorageRowCipher(
  storage: object,
  cipher: RowCipher | undefined,
): void {
  if (cipher === undefined) storageCiphers.delete(storage);
  else storageCiphers.set(storage, cipher);
}

export function hasStorageRowCipher(storage: object): boolean {
  return storageCiphers.has(storage);
}

export function registerRowStore(storage: object, db: SqlDatabase): void {
  databaseStores.set(db, storage);
}

export function inheritRowStore(target: object, source: object): void {
  const storage = databaseStores.get(source as SqlDatabase);
  if (storage !== undefined) databaseStores.set(target as SqlDatabase, storage);
}

function cipherOf(db: SqlDatabase): RowCipher | undefined {
  const storage = databaseStores.get(db);
  return storage === undefined ? undefined : storageCiphers.get(storage);
}

const kmsUnavailable = () =>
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
  if (cipher === undefined) return text;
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
  if (typeof stored === "string") return stored;
  if (!(stored instanceof Uint8Array)) throw integrity();
  const cipher = cipherOf(db);
  if (cipher === undefined) throw kmsUnavailable();
  if (stored.length < ROW_ENCRYPTION_OVERHEAD || stored[0] !== FORMAT_VERSION)
    throw integrity();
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
