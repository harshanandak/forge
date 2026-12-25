import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { signPublisher, verifyPublisher, type Seal } from "./v3-seal.ts";

interface Scope {
  project: string;
  source: string;
  generation: number;
  expiresAt: number;
}
declare const trusted: unique symbol;
export type TrustedPublisherGrant = Readonly<Scope> & {
  readonly [trusted]: true;
};
interface Row extends Scope {
  hash: string;
  revokedAt: number | null;
  approver: string;
}
function deny(code: string): never {
  throw new ForgeFailure({
    code,
    message: "Publisher request refused",
    retry: "never",
  });
}
const digest = (token: string) => createHash("sha256").update(token).digest();
function read(db: SqlDatabase, seal: Seal) {
  if (
    !db.get(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name='cloud_v3_publisher'",
    )
  )
    return;
  const row = db.get("SELECT body,mac FROM cloud_v3_publisher WHERE id=1");
  if (
    typeof row?.body !== "string" ||
    !verifyPublisher(seal, row.body, row.mac)
  )
    deny("UNAVAILABLE");
  return JSON.parse(row.body) as Row;
}
function scope({ project, source, generation, expiresAt }: Row) {
  return { project, source, generation, expiresAt };
}
const grants = new WeakSet<TrustedPublisherGrant>();
export function isPublisherGrant(
  grant: TrustedPublisherGrant | undefined,
  project: string,
): boolean {
  return grant !== undefined && grants.has(grant) && grant.project === project;
}
export function authorize(
  db: SqlDatabase,
  seal: Seal,
  project: string,
  source: string,
  token: string,
  now: number,
): TrustedPublisherGrant {
  const row = read(db, seal);
  if (
    !row ||
    !/^fpt_[a-f0-9]{16}\.[A-Za-z0-9_-]{43}$/.test(token) ||
    !timingSafeEqual(digest(token), Buffer.from(row.hash, "hex"))
  )
    deny("AUTH_INVALID");
  if (row.project !== project || row.source !== source) deny("AUTH_FORBIDDEN");
  if (row.revokedAt !== null) deny("AUTH_REVOKED");
  if (!(now < row.expiresAt)) deny("AUTH_EXPIRED");
  const grant = Object.freeze(scope(row)) as TrustedPublisherGrant;
  grants.add(grant);
  return grant;
}
export function publisher(
  db: SqlDatabase,
  seal: Seal,
  project: string,
  approver: string | undefined,
  input: Record<string, unknown> | undefined,
  now: number,
) {
  const old = read(db, seal);
  if (old && old.project !== project) deny("AUTH_FORBIDDEN");
  if (!input) return old ? { ...scope(old), revokedAt: old.revokedAt } : null;
  const { action, source, ttlMs } = input;
  const generation = (old?.generation ?? 0) + 1;
  function save(row: Row) {
    const body = JSON.stringify(row);
    db.exec(
      "CREATE TABLE IF NOT EXISTS cloud_v3_publisher (id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL,mac TEXT NOT NULL) WITHOUT ROWID",
    );
    db.run("INSERT OR REPLACE INTO cloud_v3_publisher VALUES (1,?,?)", [
      body,
      signPublisher(seal, body),
    ]);
    return { ...scope(row), revokedAt: row.revokedAt };
  }
  if (action === "revoke") {
    if (!old) deny("INPUT_CONFLICT");
    return save({ ...old, generation, revokedAt: now });
  }
  if (!approver) deny("AUTH_FORBIDDEN");
  if (
    (action !== "create" && action !== "rotate") ||
    typeof source !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(source) ||
    source.startsWith("fpt_") ||
    typeof ttlMs !== "number" ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    ttlMs > 604800000
  )
    deny("INPUT_INVALID");
  if (
    action === "create"
      ? old?.revokedAt === null && old.expiresAt > now
      : !old || old.source !== source
  )
    deny("INPUT_CONFLICT");
  const token =
    "fpt_" +
    randomBytes(8).toString("hex") +
    "." +
    randomBytes(32).toString("base64url");
  return {
    ...save({
      project,
      source,
      generation,
      expiresAt: now + ttlMs,
      revokedAt: null,
      approver,
      hash: digest(token).toString("hex"),
    }),
    token,
  };
}
