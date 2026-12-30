import { forgetStreamRequests } from "./stream-store.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase, SqlRow } from "../../src/ports/store.ts";
import { TABLE_PROBE } from "./store.ts";
import { pseudonymizeTokenAudit } from "./safe-log.ts";
import {
  type DeviceInput,
  holderOf,
  isReservedDevice,
  mint,
  same,
  sha256,
} from "./tokens.ts";
import * as store from "./v3-store.ts";
import {
  type Seal,
  signToken,
  signRenewal,
  verifyRenewal,
  type TokenFields,
  verifyToken,
} from "./v3-seal.ts";

const { fail, readV3Root, V3_TOKENS } = store;
const RENEWALS = "serve_renewals";
export function renewal(db: SqlDatabase, seal: Seal, id: string) {
  const row =
    db.get(TABLE_PROBE, [RENEWALS]) &&
    db.get(
      `SELECT body,mac FROM ${RENEWALS} WHERE id=? AND length(CAST(body AS BLOB))<=512 AND length(mac)=81`,
      [id],
    );
  return typeof row?.body === "string" &&
    verifyRenewal(seal, id, row.body, row.mac)
    ? row.body
    : undefined;
}
function forgetRenewal(db: SqlDatabase, id: string) {
  if (db.get(TABLE_PROBE, [RENEWALS]))
    db.run(`DELETE FROM ${RENEWALS} WHERE id=?`, [id]);
}
const TEXT_BYTES = 8192;
const DEVICE_CHARS = 256;
const LABEL_CHARS = 200;
const LAST_TIME = 8_640_000_000_000_000;
const NO_ROW_HASH = "0".repeat(64);
const ID = /^[0-9a-f]{16}$/;
const HASH = /^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;
const MAX_TOKENS = 64;
const RETENTION_MS = 7 * DAY_MS;
export const V3_MAX_TTL_MS = 7 * DAY_MS;

const exact = (column: string, bytes: number) =>
  `typeof(${column})='text' AND length(CAST(${column} AS BLOB))=${bytes}`;
const label = (column: string, optional: boolean) =>
  `${optional ? `${column} IS NULL OR ` : ""}(typeof(${column})='text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND ${TEXT_BYTES})`;
const time = (column: string, optional: boolean) =>
  `${optional ? `${column} IS NULL OR ` : ""}(typeof(${column})='integer' AND ${column} BETWEEN 0 AND ${LAST_TIME})`;

const SHAPES: Record<string, string> = {
  id: exact("id", 16),
  hash: exact("hash", 64),
  device: label("device", false),
  session: label("session", false),
  agent: label("agent", true),
  harness: label("harness", true),
  expires_at: time("expires_at", false),
  revoked_at: time("revoked_at", true),
  mac: exact("mac", 81),
  approver: `approver IS NULL OR ${exact("approver", 64)}`,
};
const COLUMNS = Object.keys(SHAPES);

const tokenRead = (withApprover: boolean) => {
  const columns = COLUMNS.filter(
    (column) => withApprover || column !== "approver",
  );
  const selected = columns.map(
    (c) => `CASE WHEN ${c}_ok THEN ${c} END AS ${c}`,
  );
  if (!withApprover) selected.push("NULL AS approver");
  return `WITH guarded AS (SELECT ${columns.map((c) => `(${SHAPES[c]}) AS ${c}_ok`).join(", ")}, ${columns.join(", ")} FROM ${V3_TOKENS} WHERE id=?) SELECT (${columns.map((c) => `${c}_ok`).join(" AND ")}) AS shape_ok, ${selected.join(", ")} FROM guarded`;
};
export const TOKEN_READ = tokenRead(true);
const TOKEN_READ_LEGACY = tokenRead(false);
const TOKEN_BATCH_MAX = 64;
const TOKEN_BATCH_GUARDED = `${COLUMNS.map((c) => `(${SHAPES[c]}) AS ${c}_ok`).join(", ")}, ${COLUMNS.join(", ")}`;
const TOKEN_BATCH_SELECTED = `(${COLUMNS.map((c) => `${c}_ok`).join(" AND ")}) AS shape_ok, ${COLUMNS.map((c) => `CASE WHEN ${c}_ok THEN ${c} END AS ${c}`).join(", ")}`;
const tokenBatchRead = (count: number) =>
  `WITH guarded AS (SELECT id AS match_id, ${TOKEN_BATCH_GUARDED} FROM ${V3_TOKENS} WHERE id IN (${Array.from({ length: count }, () => "?").join(", ")})) SELECT match_id, ${TOKEN_BATCH_SELECTED} FROM guarded`;

const CREATE = `CREATE TABLE IF NOT EXISTS ${V3_TOKENS} (id TEXT PRIMARY KEY, hash TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL, agent TEXT, harness TEXT, expires_at INTEGER NOT NULL, revoked_at INTEGER, mac TEXT NOT NULL, approver TEXT) WITHOUT ROWID`;
const APPROVER_COLUMN = `SELECT 1 FROM pragma_table_info('${V3_TOKENS}') WHERE name='approver'`;

function openTokenTable(db: SqlDatabase) {
  if (db.get(TABLE_PROBE, [V3_TOKENS]) === undefined) return false;
  if (db.get(APPROVER_COLUMN) === undefined)
    db.exec(`ALTER TABLE ${V3_TOKENS} ADD COLUMN approver TEXT`);
  return true;
}

const IDS = `SELECT CASE WHEN ${SHAPES.id} THEN id END AS id FROM ${V3_TOKENS} ORDER BY ${V3_TOKENS}.id LIMIT ${MAX_TOKENS + 1}`;

const unavailable = () =>
  fail("UNAVAILABLE", "Cloud v3 token storage is unavailable");
const invalid = () => fail("AUTH_INVALID", "Token is not valid");
const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);
const holder = (t: TokenFields) =>
  holderOf({
    device: t.device,
    session: t.session,
    agent: t.agent,
    harness: t.harness,
    expires_at: t.expiresAt,
  });

function tokenRow(row: SqlRow | undefined, id: string) {
  if (row === undefined) return undefined;
  const { hash, device, session, agent, harness, mac, approver } = row;
  const expiresAt = row.expires_at;
  const revokedAt = row.revoked_at;
  if (
    row.shape_ok !== 1 ||
    row.id !== id ||
    !ID.test(id) ||
    typeof hash !== "string" ||
    !HASH.test(hash) ||
    typeof device !== "string" ||
    typeof session !== "string" ||
    (agent !== null && typeof agent !== "string") ||
    (harness !== null && typeof harness !== "string") ||
    typeof mac !== "string" ||
    !whole(expiresAt) ||
    (revokedAt !== null && !whole(revokedAt)) ||
    (approver !== null &&
      (typeof approver !== "string" || !HASH.test(approver)))
  )
    throw unavailable();
  const fields: TokenFields = {
    id,
    hash,
    device,
    session,
    agent,
    harness,
    expiresAt,
    revokedAt,
    approver: typeof approver === "string" ? approver : null,
  };
  return { fields, mac };
}

const readStored = (db: SqlDatabase, id: string, approver: boolean) =>
  tokenRow(db.get(approver ? TOKEN_READ : TOKEN_READ_LEGACY, [id]), id);

function stored(db: SqlDatabase, id: string) {
  if (!openTokenTable(db)) return undefined;
  return readStored(db, id, true);
}

function storedReadOnly(db: SqlDatabase, id: string) {
  if (db.get(TABLE_PROBE, [V3_TOKENS]) === undefined) return undefined;
  return readStored(db, id, db.get(APPROVER_COLUMN) !== undefined);
}

export function authenticV3Token(
  db: SqlDatabase,
  seal: Seal,
  id: string,
  read: typeof stored = stored,
): TokenFields | undefined {
  const found = read(db, id);
  if (found && !verifyToken(seal, found.fields, found.mac)) throw unavailable();
  return found?.fields;
}

export function authenticV3Tokens(
  db: SqlDatabase,
  seal: Seal,
  ids: readonly string[],
): Map<string, TokenFields | "corrupt"> {
  const out = new Map<string, TokenFields | "corrupt">();
  const unique = [...new Set(ids)];
  if (unique.length === 0 || !openTokenTable(db)) return out;
  for (let offset = 0; offset < unique.length; offset += TOKEN_BATCH_MAX) {
    const slice = unique.slice(offset, offset + TOKEN_BATCH_MAX);
    const rows = db.all(tokenBatchRead(slice.length), slice);
    for (const row of rows) {
      const id = row.match_id;
      if (typeof id !== "string") continue;
      try {
        const found = tokenRow(row, id);
        if (found && verifyToken(seal, found.fields, found.mac))
          out.set(id, found.fields);
        else out.set(id, "corrupt");
      } catch {
        out.set(id, "corrupt");
      }
    }
  }
  return out;
}

function inventory(
  db: SqlDatabase,
  seal: Seal,
  read: (id: string) => ReturnType<typeof tokenRow>,
) {
  const ids = db.all(IDS).map((row) => row.id);
  if (
    ids.length > MAX_TOKENS ||
    ids.some((id) => typeof id !== "string") ||
    new Set(ids).size !== ids.length
  )
    throw unavailable();
  return (ids as string[]).map((id) => {
    const found = read(id);
    if (!found || !verifyToken(seal, found.fields, found.mac))
      throw unavailable();
    return found;
  });
}

export function tokenInventory(db: SqlDatabase, seal: Seal) {
  if (!openTokenTable(db)) return [];
  return inventory(db, seal, (id) => readStored(db, id, true));
}

export const TOKEN_INVENTORY_READS = [
  TABLE_PROBE,
  APPROVER_COLUMN,
  IDS,
  TOKEN_READ,
  TOKEN_READ_LEGACY,
] as const;

export function tokenInventoryReadOnly(db: SqlDatabase, seal: Seal) {
  if (db.get(TABLE_PROBE, [V3_TOKENS]) === undefined) return [];
  const approver = db.get(APPROVER_COLUMN) !== undefined;
  return inventory(db, seal, (id) => readStored(db, id, approver));
}

const audit = (line: object) => console.log(JSON.stringify(line));

const tokenPurgeAt = ({
  expiresAt,
  revokedAt,
}: Pick<TokenFields, "expiresAt" | "revokedAt">) =>
  Math.max(expiresAt, revokedAt ?? 0) + RETENTION_MS;

export function tokenRetentionPlan(
  db: SqlDatabase,
  seal: Seal,
  now: number,
): {
  due: { fields: TokenFields; mac: string }[];
  kept: number;
  next: number | null;
} {
  if (db.get(TABLE_PROBE, [V3_TOKENS]) === undefined)
    return { due: [], kept: 0, next: null };
  const rows = tokenInventoryReadOnly(db, seal);
  const due = rows.filter(({ fields }) => tokenPurgeAt(fields) <= now);
  const next = rows.reduce<number | null>((earliest, { fields }) => {
    const at = tokenPurgeAt(fields);
    return at > now && (earliest === null || at < earliest) ? at : earliest;
  }, null);
  return { due, kept: rows.length - due.length, next };
}

export type RetireTokens = (hashes: readonly string[], now: number) => void;

export function purgeExpiredTokens(
  db: SqlDatabase,
  seal: Seal,
  now: number,
  retire?: RetireTokens,
): { purged: number; kept: number; next: number | null } {
  return db.transaction(() => {
    const { activationDigest } = readV3Root(db, seal);
    const { due, kept, next } = tokenRetentionPlan(db, seal, now);
    for (const { fields, mac } of due) {
      const { changes } = db.run(
        `DELETE FROM ${V3_TOKENS} WHERE id=? AND mac=?`,
        [fields.id, mac],
      );
      if (changes !== 1) throw unavailable();
      forgetRenewal(db, fields.id);
    }
    if (due.length && activationDigest === undefined) {
      const removed = new Set(due.map(({ fields }) => fields.device));
      for (const { fields } of tokenInventoryReadOnly(db, seal))
        removed.delete(fields.device);
      for (const device of removed) forgetStreamRequests(db, device);
    }
    if (due.length)
      retire?.(
        due.map(({ fields }) => fields.hash),
        now,
      );
    return { purged: due.length, kept, next };
  });
}

export function liveV3Token(
  db: SqlDatabase,
  seal: Seal,
  id: string,
  now: number,
  hash: string,
  read: typeof stored = stored,
) {
  let token: TokenFields | undefined;
  try {
    token = authenticV3Token(db, seal, id, read);
  } catch (error) {
    if (error instanceof ForgeFailure && error.error.code === "UNAVAILABLE")
      audit({
        auth: "refused",
        code: "UNAVAILABLE",
        ...(ID.test(id) ? { id } : {}),
      });
    throw error;
  }
  const match = same(hash, token?.hash ?? NO_ROW_HASH);
  if (token === undefined || !match) {
    audit({ auth: "refused", code: "AUTH_INVALID" });
    throw invalid();
  }
  const auditKey = seal.keys[0].bytes;
  const refuse = (code: string, message: string) => {
    audit({
      auth: "refused",
      code,
      ...pseudonymizeTokenAudit(holder(token), auditKey),
    });
    return fail(code, message);
  };
  if (isReservedDevice(token.device))
    throw refuse("AUTH_INVALID", "Token device label is reserved");
  if (token.revokedAt !== null)
    throw refuse("AUTH_REVOKED", "Token was revoked");
  if (token.expiresAt <= now) throw refuse("AUTH_EXPIRED", "Token expired");
  audit({
    auth: "granted",
    ...pseudonymizeTokenAudit(holder(token), auditKey),
  });
  return token;
}

export function authorizeV3Token(
  db: SqlDatabase,
  seal: Seal,
  parts: { id: string; hash: string },
  now: number,
  read: typeof stored = stored,
) {
  const { id, device, session, agent, harness, expiresAt, approver } =
    liveV3Token(db, seal, parts.id, now, parts.hash, read);
  return { id, device, session, agent, harness, expiresAt, approver };
}

export const authorizeV3TokenReadOnly = (
  db: SqlDatabase,
  seal: Seal,
  parts: { id: string; hash: string },
  now: number,
) => authorizeV3Token(db, seal, parts, now, storedReadOnly);

const requiredApprover = (value: unknown) => {
  if (typeof value !== "string" || !HASH.test(value))
    throw fail("INPUT_INVALID", "approver must be 64 lowercase hex characters");
  return value;
};

export async function prepareV3Token() {
  const { id, secret } = mint();
  return { id, secret, hash: await sha256(secret) };
}

export function admitV3TokenInput(
  input: DeviceInput,
): asserts input is DeviceInput & { session: string } {
  if (input.ttlMs > V3_MAX_TTL_MS)
    throw fail("INPUT_INVALID", "ttlMs is over 7 days");
  const { device, session, agent, harness } = input;
  if (session === null) throw fail("INPUT_INVALID", "session is required");
  for (const [value, max] of [
    [device, DEVICE_CHARS],
    [session, LABEL_CHARS],
    [agent, LABEL_CHARS],
    [harness, LABEL_CHARS],
  ] as const)
    if (
      value !== null &&
      (value === "" || /\p{Surrogate}/u.test(value) || [...value].length > max)
    )
      throw fail("INPUT_INVALID", "device labels must be well-formed text");
  if (isReservedDevice(device))
    throw fail("INPUT_INVALID", "device label is reserved");
}

export function insertV3Token(
  db: SqlDatabase,
  seal: Seal,
  prepared: Awaited<ReturnType<typeof prepareV3Token>>,
  input: DeviceInput,
  now: number,
  approver: string | null = null,
  retire?: RetireTokens,
  binding?: () => string,
): Record<string, string> & { id: string; token: string } {
  const approverDigest = approver === null ? null : requiredApprover(approver);
  admitV3TokenInput(input);
  const { device, session, agent, harness } = input;
  const { id, secret, hash } = prepared;
  const fields: TokenFields = {
    id,
    hash,
    device,
    session,
    agent,
    harness,
    expiresAt: now + input.ttlMs,
    revokedAt: null,
    approver: approverDigest,
  };
  db.transaction(() => {
    readV3Root(db, seal);
    const plan = tokenRetentionPlan(db, seal, now);
    if (plan.kept >= MAX_TOKENS)
      throw fail(
        "STORAGE_LIMIT_EXCEEDED",
        "This project keeps at most 64 device tokens. A row can be removed during a later issue only when both its expiry and any revoke are at least 7 days old.",
      );
    purgeExpiredTokens(db, seal, now, retire);
    if (!openTokenTable(db)) db.exec(CREATE);
    if (binding) {
      const body = binding();
      db.exec(
        `CREATE TABLE IF NOT EXISTS ${RENEWALS} (id TEXT PRIMARY KEY, body TEXT NOT NULL, mac TEXT NOT NULL) WITHOUT ROWID`,
      );
      db.run(`INSERT INTO ${RENEWALS} VALUES (?,?,?)`, [
        id,
        body,
        signRenewal(seal, id, body),
      ]);
    }
    db.run(
      `INSERT INTO ${V3_TOKENS} (id, hash, device, session, agent, harness, expires_at, revoked_at, mac, approver) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      [
        id,
        fields.hash,
        device,
        session,
        agent,
        harness,
        fields.expiresAt,
        signToken(seal, fields),
        approverDigest,
      ],
    );
  });
  return { id, token: `fct_${id}.${secret}`, ...holder(fields) };
}

export async function issueV3Token(
  db: SqlDatabase,
  seal: Seal,
  input: DeviceInput,
  now: number,
  approver: string | null = null,
  retire?: RetireTokens,
): Promise<Record<string, unknown>> {
  const prepared = await prepareV3Token();
  return insertV3Token(db, seal, prepared, input, now, approver, retire);
}

function siblingExpiry(
  rows: ReturnType<typeof tokenInventory>,
  token: TokenFields,
  excluded: ReadonlySet<string>,
  now: number,
) {
  let until = now;
  for (const { fields } of rows) {
    if (
      fields.device === token.device &&
      fields.session === token.session &&
      fields.revokedAt === null &&
      !excluded.has(fields.id)
    )
      until = Math.max(until, fields.expiresAt);
  }
  return until;
}

export function revokeV3Token(
  db: SqlDatabase,
  seal: Seal,
  id: string,
  now: number,
  loadImage: () => store.V3Image,
  gone?: (device: string, session: string) => void,
  retire?: RetireTokens,
) {
  let image: store.V3Image | undefined;
  let left: readonly [string, string] | undefined;
  const reply = db.transaction(() => {
    const { activationDigest } = readV3Root(db, seal);
    let token = authenticV3Token(db, seal, id);
    if (token === undefined)
      throw fail("INPUT_INVALID", "No such device token");
    const { device, session } = token;
    const peers =
      !activationDigest && token.revokedAt === null
        ? tokenInventory(db, seal)
        : [];
    const coveredUntil = siblingExpiry(peers, token, new Set([id]), now);
    const sibling = coveredUntil > now;
    if (token.revokedAt === null && !sibling) left = [device, session];
    const released =
      !activationDigest && (!sibling || coveredUntil < token.expiresAt)
        ? store.revokeV3Leases(
            db,
            seal,
            (image = loadImage()),
            { ...token, coveredUntil },
            now,
          )
        : [];
    if (token.revokedAt === null) {
      token = { ...token, revokedAt: now };
      const { changes } = db.run(
        `UPDATE ${V3_TOKENS} SET revoked_at=?, mac=? WHERE id=? AND revoked_at IS NULL`,
        [now, signToken(seal, token), id],
      );
      if (changes !== 1) throw unavailable();
    }
    forgetRenewal(db, token.id);
    retire?.([token.hash], now);
    const value = { ...holder(token), leasesReleased: released.length > 0 };
    return released.length ? { ...value, released } : value;
  });
  if (image?.staged.length) store.publishV3(image);
  if (left) gone?.(...left);
  return reply;
}

export function revokeV3TokensByApprover(
  db: SqlDatabase,
  seal: Seal,
  approver: string,
  now: number,
  loadImage: () => store.V3Image,
  gone?: (device: string, session: string) => void,
  retire?: RetireTokens,
) {
  const wanted = requiredApprover(approver);
  let image: store.V3Image | undefined;
  const leaving = new Map<string, readonly [string, string]>();
  const ids = db.transaction(() => {
    const { activationDigest } = readV3Root(db, seal);
    const rows = tokenInventory(db, seal);
    const targets = rows.filter(
      ({ fields }) => fields.approver === wanted && fields.revokedAt === null,
    );
    if (targets.length === 0) return [];
    const targetIds = new Set(targets.map(({ fields }) => fields.id));
    const releasing = new Map<string, TokenFields & { coveredUntil: number }>();
    for (const { fields: found } of targets) {
      let token = authenticV3Token(db, seal, found.id);
      if (token === undefined) throw unavailable();
      const { device, session } = token;
      const coveredUntil = siblingExpiry(rows, token, targetIds, now);
      const sibling = coveredUntil > now;
      const key = JSON.stringify([device, session]);
      if (!sibling) leaving.set(key, [device, session]);
      if (
        !activationDigest &&
        token.expiresAt >
          (releasing.get(key)?.expiresAt ?? (sibling ? coveredUntil : 0))
      )
        releasing.set(key, { ...token, coveredUntil });
      token = { ...token, revokedAt: now };
      const { changes } = db.run(
        `UPDATE ${V3_TOKENS} SET revoked_at=?, mac=? WHERE id=? AND revoked_at IS NULL`,
        [now, signToken(seal, token), token.id],
      );
      if (changes !== 1) throw unavailable();
      forgetRenewal(db, token.id);
    }
    if (releasing.size)
      store.revokeV3LeasesForTokens(
        db,
        seal,
        (image = loadImage()),
        [...releasing.values()],
        now,
      );
    retire?.(
      targets.map(({ fields }) => fields.hash),
      now,
    );
    return targets.map(({ fields }) => fields.id).sort();
  });
  if (image?.staged.length) store.publishV3(image);
  for (const pair of leaving.values()) gone?.(...pair);
  return ids;
}
