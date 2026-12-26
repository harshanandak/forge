import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail } from "../../src/serve/errors.ts";
function same(left: string, right: string) {
  return (
    /^[a-f0-9]{64}$/.test(left) &&
    timingSafeEqual(Buffer.from(left), Buffer.from(right))
  );
}

export interface ApprovalRequest {
  id: string;
  device: string;
  fingerprint: string;
  name: string;
  requester: string;
  session: string;
  agent: string | null;
  harness: string | null;
  ttlMs: number;
  project: string;
  expiresAt: number;
}
type Entry = ApprovalRequest &
  (
    | { status: "pending" | "denied" }
    | {
        status: "approved";
        approverKind: "local-server-command";
        approvedAt: number;
        tokenHash: string | null;
      }
  );
const table = "serve_approvals";
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const mac = (seal: string, id: string, data: string) =>
  createHmac("sha256", seal)
    .update(JSON.stringify(["forge/serve/approval/v1", id, data]))
    .digest("hex");
function invalid(): never {
  throw fail("UNAVAILABLE", "Invalid approval store");
}
function refuse(): never {
  throw fail("INPUT_INVALID", "Device request unavailable");
}
function read(db: SqlDatabase, seal: string) {
  const entries = new Map<string, Entry>();
  const tokens = new Set<string>();
  if (!seal) invalid();
  if (
    !db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", [
      table,
    ])
  )
    return entries;
  for (const { id, data, signature } of db.all(
    `SELECT id,data,signature FROM ${table}`,
  )) {
    if (
      typeof id !== "string" ||
      typeof data !== "string" ||
      typeof signature !== "string" ||
      entries.has(id) ||
      !same(signature, mac(seal, id, data))
    )
      invalid();
    const entry = JSON.parse(data) as Entry;
    if (entry.id !== id) invalid();
    if (entry.status === "approved" && entry.tokenHash !== null) {
      if (tokens.has(entry.tokenHash)) invalid();
      tokens.add(entry.tokenHash);
    }
    entries.set(id, entry);
  }
  return entries;
}
function write(db: SqlDatabase, seal: string, entry: Entry) {
  const data = JSON.stringify(entry);
  const result = db.run(
    `INSERT INTO ${table}(id,data,signature) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,signature=excluded.signature`,
    [entry.id, data, mac(seal, entry.id, data)],
  );
  if (Number(result.changes) !== 1) invalid();
}
const live = (entry: Entry, now: number) =>
  entry.status === "pending" && entry.expiresAt > now;
export function addPending(
  db: SqlDatabase,
  seal: string,
  request: ApprovalRequest,
  now: number,
) {
  db.transaction(() => {
    const entries = read(db, seal);
    const {
      id,
      device,
      fingerprint,
      name,
      requester,
      session,
      agent,
      harness,
      ttlMs,
      project,
      expiresAt,
    } = request;
    if (
      ![id, device, fingerprint, name, requester, session, project].every(
        (value) => typeof value === "string" && value.length > 0,
      ) ||
      ![agent, harness].every(
        (value) => value === null || typeof value === "string",
      ) ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 ||
      !Number.isSafeInteger(expiresAt) ||
      !(expiresAt > now) ||
      entries.has(id) ||
      Array.from(entries.values()).filter((entry) => live(entry, now)).length >=
        16
    )
      refuse();
    db.run(
      `CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY NOT NULL,data TEXT NOT NULL,signature TEXT NOT NULL)`,
    );
    write(db, seal, {
      id,
      device,
      fingerprint,
      name,
      requester,
      session,
      agent,
      harness,
      ttlMs,
      project,
      expiresAt,
      status: "pending",
    });
  });
}
const safe = (s: string) =>
  s.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    (c) =>
      c
        .split("")
        .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
        .join(""),
  );
function details(r: ApprovalRequest) {
  return {
    id: safe(r.id),
    device: safe(r.device),
    fingerprint: safe(r.fingerprint),
    name: safe(r.name),
    requester: safe(r.requester),
    session: safe(r.session),
    agent: r.agent === null ? null : safe(r.agent),
    harness: r.harness === null ? null : safe(r.harness),
    ttlMs: r.ttlMs,
    project: safe(r.project),
    expiresAt: r.expiresAt,
  };
}
export function pending(db: SqlDatabase, seal: string, now: number) {
  return Array.from(read(db, seal).values())
    .filter((entry) => live(entry, now))
    .map(details);
}
function decide(
  db: SqlDatabase,
  seal: string,
  id: string,
  now: number,
  allow: boolean,
) {
  return db.transaction(() => {
    const entry = read(db, seal).get(id);
    if (!entry || !live(entry, now) || !Number.isSafeInteger(now)) refuse();
    write(
      db,
      seal,
      allow
        ? {
            ...entry,
            status: "approved",
            approverKind: "local-server-command",
            approvedAt: now,
            tokenHash: null,
          }
        : { ...entry, status: "denied" },
    );
    return details(entry);
  });
}
export function approve(
  db: SqlDatabase,
  seal: string,
  id: string,
  now: number,
) {
  return decide(db, seal, id, now, true);
}
export function deny(db: SqlDatabase, seal: string, id: string, now: number) {
  return decide(db, seal, id, now, false);
}
export function linkApproval(
  db: SqlDatabase,
  seal: string,
  token: string,
  id: string,
  now: number,
) {
  db.transaction(() => {
    const entries = read(db, seal);
    const entry = entries.get(id);
    const tokenHash = digest(token);
    if (
      !token ||
      entry?.status !== "approved" ||
      entry.tokenHash !== null ||
      !(now >= entry.approvedAt && now < entry.expiresAt) ||
      Array.from(entries.values()).some(
        (row) => row.status === "approved" && row.tokenHash === tokenHash,
      )
    )
      refuse();
    write(db, seal, { ...entry, tokenHash });
  });
}
export function hasApproval(db: SqlDatabase, seal: string, token: string) {
  try {
    const hash = digest(token);
    return Array.from(read(db, seal).values()).some(
      (entry) => entry.status === "approved" && entry.tokenHash === hash,
    );
  } catch {
    return false;
  }
}
