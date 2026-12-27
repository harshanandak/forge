import { randomBytes } from "node:crypto";
import type { SqlDatabase } from "../ports/store.ts";
import { fail } from "./errors.ts";
import { hashEqual, sha256Hex } from "./registry.ts";

export const TOKENS_TABLE: string = "domain_serve_tokens";
export const MAX_DEVICE_TTL_MS: number = 7 * 24 * 60 * 60 * 1000;
const TOKEN: RegExp = /^fct_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
const NO_ROW_HASH: string = "0".repeat(64);

export const wellFormedDeviceToken = (presented: string): boolean =>
  TOKEN.test(presented);

export interface DeviceIdentity {
  readonly tokenId: string;
  readonly device: string;
  readonly session: string | null;
  readonly expiresAt: number;
}

export interface DeviceInput {
  readonly device: string;
  readonly session: string;
  readonly agent?: string | null;
  readonly harness?: string | null;
  readonly ttlMs: number;
}

export interface IssuedDeviceToken extends DeviceIdentity {
  readonly id: string;
  readonly token: string;
}

export interface DeviceTokenIssuer {
  issue(
    db: SqlDatabase,
    seal: string,
    input: DeviceInput,
    now: number,
  ): Promise<IssuedDeviceToken>;
  revoke(
    db: SqlDatabase,
    seal: string,
    id: string,
    now: number,
  ): { id: string };
  authorize(
    db: SqlDatabase,
    seal: string,
    presented: string,
    now: number,
    project?: string,
  ): Promise<DeviceIdentity>;
  wellFormed(presented: string): boolean;
  approved?(
    db: SqlDatabase,
    seal: string,
    hash: string,
    device: string,
    project: string,
  ): boolean;
  checkFormat?(db: SqlDatabase): void;
}

export const ensureTokenTable = (db: SqlDatabase): void => {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${TOKENS_TABLE} (id TEXT PRIMARY KEY, hash TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL, agent TEXT, harness TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER)`,
  );
};

const hexId = (): string => randomBytes(8).toString("hex");

export const localDeviceTokenIssuer: DeviceTokenIssuer = {
  issue(db, _seal, input, now) {
    if (
      !Number.isSafeInteger(input.ttlMs) ||
      input.ttlMs <= 0 ||
      input.ttlMs > MAX_DEVICE_TTL_MS
    )
      throw fail("INPUT_INVALID", "ttlMs must be within 7 days");
    if (input.device === "" || input.session === "")
      throw fail("INPUT_INVALID", "device and session are required");
    ensureTokenTable(db);
    const id = hexId();
    const secret = randomBytes(32).toString("base64url");
    const expiresAt = now + input.ttlMs;
    db.run(
      `INSERT INTO ${TOKENS_TABLE} (id, hash, device, session, agent, harness, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      [
        id,
        sha256Hex(secret),
        input.device,
        input.session,
        input.agent ?? null,
        input.harness ?? null,
        expiresAt,
      ],
    );
    return Promise.resolve({
      id,
      token: `fct_${id}.${secret}`,
      tokenId: id,
      device: input.device,
      session: input.session,
      expiresAt,
    });
  },
  revoke(db, _seal, id, now) {
    ensureTokenTable(db);
    const row = db.get(`SELECT id FROM ${TOKENS_TABLE} WHERE id=?`, [id]);
    if (row === undefined) throw fail("INPUT_INVALID", "No such device token");
    db.run(
      `UPDATE ${TOKENS_TABLE} SET revoked_at=? WHERE id=? AND revoked_at IS NULL`,
      [now, id],
    );
    return { id };
  },
  wellFormed(presented) {
    return TOKEN.test(presented);
  },
  authorize(db, _seal, presented, now) {
    const match = TOKEN.exec(presented);
    if (match === null) throw fail("AUTH_INVALID", "Token is not valid");
    const row =
      db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", [
        TOKENS_TABLE,
      ]) === undefined
        ? undefined
        : db.get(`SELECT * FROM ${TOKENS_TABLE} WHERE id=?`, [match[1]!]);
    const matches = hashEqual(
      sha256Hex(match[2]!),
      row === undefined ? NO_ROW_HASH : String(row.hash),
    );
    if (row === undefined || !matches)
      throw fail("AUTH_INVALID", "Token is not valid");
    if (row.revoked_at !== null)
      throw fail("AUTH_REVOKED", "Token was revoked");
    if (Number(row.expires_at) <= now)
      throw fail("AUTH_EXPIRED", "Token expired");
    return Promise.resolve({
      tokenId: String(row.id),
      device: String(row.device),
      session: typeof row.session === "string" ? row.session : null,
      expiresAt: Number(row.expires_at),
    });
  },
};
