// One bearer token per device. A token looks like fct_<id>.<secret>: the id is public and picks the
// row, the secret is shown once and only its SHA-256 is stored. The hashes are compared in constant
// time. Admin calls (issue, revoke) use a separate admin token held as a Worker secret.
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase, SqlRow } from "../../src/ports/store.ts";
import { pseudonymizeTokenAudit } from "./safe-log.ts";
import { TABLE_PROBE } from "./store.ts";

export const TOKENS = "domain_cloud_tokens";
export const TOKEN_MIGRATION = {
  id: "002_cloud_tokens",
  statements: [
    `CREATE TABLE IF NOT EXISTS ${TOKENS} (id TEXT PRIMARY KEY, hash TEXT NOT NULL, device TEXT NOT NULL, session TEXT, agent TEXT, harness TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER)`,
  ],
};
export const TOKEN_APPROVER_MIGRATION = {
  id: "014_cloud_token_approver",
  statements: [`ALTER TABLE ${TOKENS} ADD COLUMN approver TEXT`],
};

/** The one token-by-id lookup. The read-only command view may run only this statement. */
export const TOKEN_LOOKUP = `SELECT * FROM ${TOKENS} WHERE id=?`;
export const TOKEN_APPROVER_PROBE = `SELECT name FROM pragma_table_info('${TOKENS}') WHERE name='approver'`;

const TOKEN = /^fct_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
const NO_ROW_HASH = "0".repeat(64);
const textEncoder = new TextEncoder();
export const MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const denied = (code: string, message: string): ForgeFailure =>
  new ForgeFailure({ code, message, retry: "never" });
const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const random = (length: number): Uint8Array =>
  crypto.getRandomValues(new Uint8Array(length));

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(value),
  );
  return hex(new Uint8Array(digest));
}

export function approverOf(identity: {
  readonly issuer: string;
  readonly subject: string;
}): Promise<string> {
  return sha256(JSON.stringify([identity.issuer, identity.subject]));
}

interface Subtle {
  timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean;
}

/** Constant-time compare of two digests. Different lengths are simply not equal: the native call would throw. */
export function same(left: string, right: string): boolean {
  const a = textEncoder.encode(left);
  const b = textEncoder.encode(right);
  if (a.byteLength !== b.byteLength) return false;
  return (crypto.subtle as unknown as Subtle).timingSafeEqual(a, b);
}

/** True when the text has the shape of a device token; the Worker refuses anything else unseen. */
export const wellFormed = (presented: string): boolean => TOKEN.test(presented);

/** True when the text carries a device token, whole or inside other text: its `fct_` marker, in any case. */
export const carriesToken = (text: string): boolean => /fct_/i.test(text);

export const carriesPublisher = (request: Request): boolean =>
  /(?:^|[\s,])fpt_/i.test(request.headers.get("authorization") ?? "");

export function bearer(request: Request): string | undefined {
  return /^Bearer (\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
}

const revoked = (row: SqlRow): boolean => row.revoked_at !== null;

/** The holder a token names: shown in every refusal and in the audit line of every grant. */
export function holderOf(row: SqlRow): Record<string, string> {
  const named: Record<string, string> = { device: String(row.device) };
  for (const key of ["session", "agent", "harness"])
    if (typeof row[key] === "string") named[key] = row[key];
  named.expiresAt = new Date(Number(row.expires_at)).toISOString();
  return named;
}
const naming = (row: SqlRow): string =>
  Object.entries(holderOf(row))
    .map(([key, value]) => `${key} ${value}`)
    .join(", ");

export interface DeviceInput {
  device: string;
  session: string | null;
  agent: string | null;
  harness: string | null;
  ttlMs: number;
  approver?: string;
}

export function mint(): { id: string; secret: string } {
  const secret = btoa(String.fromCharCode(...random(32)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return { id: hex(random(8)), secret };
}

export const RESERVED_DEVICE_PREFIX = "oauth-owner:";
export const isReservedDevice = (device: string): boolean =>
  device.startsWith(RESERVED_DEVICE_PREFIX);

export async function issueToken(
  db: SqlDatabase,
  input: DeviceInput,
  now: number,
): Promise<Record<string, unknown>> {
  if (input.ttlMs > MAX_TTL_MS)
    throw denied("INPUT_INVALID", "ttlMs is over 90 days");
  if (isReservedDevice(input.device))
    throw denied("INPUT_INVALID", "device label is reserved");
  const { id, secret } = mint();
  const expiresAt = now + input.ttlMs;
  const row: SqlRow = { ...input, expires_at: expiresAt };
  db.run(
    `INSERT INTO ${TOKENS} (id, hash, device, session, agent, harness, expires_at, approver) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      await sha256(secret),
      input.device,
      input.session,
      input.agent,
      input.harness,
      expiresAt,
      input.approver ?? null,
    ],
  );
  return { id, token: `fct_${id}.${secret}`, ...holderOf(row) };
}

export function revokeToken(db: SqlDatabase, id: string, now: number) {
  const row = db.get(TOKEN_LOOKUP, [id]);
  if (row === undefined) throw denied("INPUT_INVALID", "No such device token");
  db.run(
    `UPDATE ${TOKENS} SET revoked_at=? WHERE id=? AND revoked_at IS NULL`,
    [now, id],
  );
  return holderOf(row);
}

export interface OwnedDevice {
  readonly id: string;
  readonly device: string;
  readonly expiresAt: string;
  readonly naming: readonly (readonly [string, string])[];
}

const approverColumn = (db: SqlDatabase): boolean =>
  db.get(TABLE_PROBE, [TOKENS]) !== undefined &&
  db.get(TOKEN_APPROVER_PROBE, []) !== undefined;

export function tokensByApprover(
  db: SqlDatabase,
  approver: string,
  now: number,
): OwnedDevice[] {
  if (!approverColumn(db)) return [];
  return db
    .all(
      `SELECT * FROM ${TOKENS} WHERE approver=? AND revoked_at IS NULL AND expires_at>? ORDER BY rowid`,
      [approver, now],
    )
    .map((row) => {
      const named = Object.entries(holderOf(row)).filter(
        ([key]) => key !== "device" && key !== "expiresAt",
      );
      return {
        id: String(row.id),
        device: String(row.device),
        expiresAt: new Date(Number(row.expires_at)).toISOString(),
        naming: named,
      };
    });
}

export function ownedToken(
  db: SqlDatabase,
  id: string,
  approver: string,
): SqlRow | undefined {
  if (!approverColumn(db)) return undefined;
  const row = db.get(TOKEN_LOOKUP, [id]);
  return row === undefined ||
    revoked(row) ||
    typeof row.approver !== "string" ||
    !same(String(row.approver), approver)
    ? undefined
    : row;
}

export function revokeTokensByApprover(
  db: SqlDatabase,
  approver: string,
  now: number,
) {
  const rows = db.all(
    `SELECT * FROM ${TOKENS} WHERE approver=? AND revoked_at IS NULL ORDER BY rowid`,
    [approver],
  );
  db.run(
    `UPDATE ${TOKENS} SET revoked_at=? WHERE approver=? AND revoked_at IS NULL`,
    [now, approver],
  );
  return rows.map(holderOf);
}

/** First half of a device check: split the token and hash its secret. Reads no state. */
export async function tokenParts(presented: string) {
  const match = TOKEN.exec(presented);
  if (match === null) throw denied("AUTH_INVALID", "Token is not valid");
  return { id: match[1]!, hash: await sha256(match[2]!) };
}

// Every refusal and grant leaves one audit line that names the holder.
function refuse(
  code: string,
  what: string,
  row: SqlRow,
  auditKey?: Uint8Array,
): ForgeFailure {
  console.log(
    JSON.stringify({
      auth: "refused",
      code,
      ...pseudonymizeTokenAudit(holderOf(row), auditKey),
    }),
  );
  return denied(code, `Token ${what}: ${naming(row)}`);
}

/**
 * Second half, with no await after it: look the token up, then refuse a wrong, revoked or expired
 * one. Callers run their write right after, so a revoke can never fall between the check and the write.
 */
export function authorizeToken(
  db: SqlDatabase,
  parts: { id: string; hash: string },
  now: number,
  auditKey?: Uint8Array,
): {
  id: string;
  device: string;
  session: string | null;
  expiresAt: number;
  approver: string | null;
} {
  const row = db.get(TOKEN_LOOKUP, [parts.id]);
  const match = same(
    parts.hash,
    row === undefined ? NO_ROW_HASH : String(row.hash),
  );
  if (row === undefined || !match)
    throw denied("AUTH_INVALID", "Token is not valid");
  if (isReservedDevice(String(row.device))) {
    console.log(
      JSON.stringify({
        auth: "refused",
        code: "AUTH_INVALID",
        ...pseudonymizeTokenAudit(holderOf(row), auditKey),
      }),
    );
    throw denied("AUTH_INVALID", "Token device label is reserved");
  }
  if (revoked(row)) throw refuse("AUTH_REVOKED", "was revoked", row, auditKey);
  if (Number(row.expires_at) <= now)
    throw refuse("AUTH_EXPIRED", "expired", row, auditKey);
  console.log(
    JSON.stringify({
      auth: "granted",
      ...pseudonymizeTokenAudit(holderOf(row), auditKey),
    }),
  );
  return {
    id: String(row.id),
    device: String(row.device),
    session: typeof row.session === "string" ? row.session : null,
    expiresAt: Number(row.expires_at),
    approver: typeof row.approver === "string" ? row.approver : null,
  };
}

/** The device a valid token names. */
export const authorize = (
  db: SqlDatabase,
  parts: { id: string; hash: string },
  now: number,
  auditKey?: Uint8Array,
): string => authorizeToken(db, parts, now, auditKey).device;
