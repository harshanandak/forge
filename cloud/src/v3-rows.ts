import { Buffer } from "node:buffer";
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import type { SqlDatabase, SqlValue } from "../../src/ports/store.ts";
import type { Dek, DekScope } from "./v3-dek.ts";

export const ROW_ENCRYPTION_OVERHEAD = 1 + 4 + 32 + 12 + 16;
export const PLAINTEXT_BODY_BYTES = `length(CAST(body AS BLOB))-CASE WHEN typeof(body)='blob' THEN ${ROW_ENCRYPTION_OVERHEAD} ELSE 0 END`;

const FORMAT_VERSION = 1;
const KEY_BYTES = 32;
const TABLES = [
  "cloud_v3_pages",
  "cloud_v3_commits",
  "cloud_v3_checkpoint_pages",
  "cloud_v3_restore",
];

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

const ciphers = new WeakMap<SqlDatabase, RowCipher>();
const storageCiphers = new WeakMap<object, RowCipher>();

export function bindRowCipher(
  db: SqlDatabase,
  cipher: RowCipher | undefined,
): void {
  if (cipher === undefined) ciphers.delete(db);
  else ciphers.set(db, cipher);
}

export function bindStorageRowCipher(
  storage: object,
  cipher: RowCipher | undefined,
): void {
  if (cipher === undefined) storageCiphers.delete(storage);
  else storageCiphers.set(storage, cipher);
}

export function inheritRowCipher(storage: object, db: SqlDatabase): void {
  const cipher = storageCiphers.get(storage);
  if (cipher !== undefined) ciphers.set(db, cipher);
}

export function copyRowCipher(target: object, source: object): void {
  const cipher = ciphers.get(source as SqlDatabase);
  if (cipher !== undefined) ciphers.set(target as SqlDatabase, cipher);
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
  const cipher = ciphers.get(db);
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
  const cipher = ciphers.get(db);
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

export function hasSealedRows(db: SqlDatabase): boolean {
  for (const table of TABLES) {
    try {
      if (db.get(`SELECT 1 FROM ${table} WHERE typeof(body)='blob' LIMIT 1`))
        return true;
    } catch (error) {
      if (error instanceof Error && /no such table/i.test(error.message))
        continue;
      throw error;
    }
  }
  return false;
}
