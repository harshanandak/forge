import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail } from "../../src/serve/errors.ts";
export const TICKET_PREFIX = "ticket:";
const ZERO_HASH = "0".repeat(64);
const ticketHash = (s: string) => createHash("sha256").update(s).digest("hex");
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
type Pending = ApprovalRequest & { status: "pending" };
type Entry =
  | (Pick<ApprovalRequest, "id" | "expiresAt"> & { status: "denied" })
  | Pending
  | (ApprovalRequest & {
      status: "approved";
      approverKind: "local-server-command";
      approvedAt: number;
      tokenHash: string | null;
    });
const table = "serve_approvals";
const linkedHash = (token: string) =>
  createHash("sha256")
    .update(token.slice(token.indexOf(".") + 1))
    .digest("hex");
const mac = (seal: string, data: string) =>
  createHmac("sha256", seal)
    .update(JSON.stringify(["forge/serve/approvals/v2", data]))
    .digest("hex");
function invalid(): never {
  throw fail("UNAVAILABLE", "Invalid approval store");
}
class DamagedApprovals extends ForgeFailure {}
function damaged(): never {
  throw new DamagedApprovals({
    code: "UNAVAILABLE",
    message:
      "Invalid approval store: this project's device approvals are damaged. Nothing was changed.",
    retry: "never",
  });
}
export function refuse(): never {
  throw fail("INPUT_INVALID", "Device request unavailable");
}
function validEntry(entry: Entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const { id, expiresAt, status } = entry;
  const size = Object.keys(entry).length;
  if (
    typeof id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
    !Number.isSafeInteger(expiresAt)
  )
    return false;
  if (status === "denied") return size === 3;
  const {
    device,
    fingerprint,
    name,
    requester,
    session,
    project,
    agent,
    harness,
    ttlMs,
  } = entry;
  if (
    ![device, fingerprint, name, requester, session, project].every(
      (value) =>
        typeof value === "string" && value.length > 0 && value.length <= 512,
    ) ||
    ![agent, harness].every(
      (value) =>
        value === null || (typeof value === "string" && value.length <= 512),
    ) ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0
  )
    return false;
  if (status === "pending") return size === 12;
  return (
    status === "approved" &&
    size === 15 &&
    entry.approverKind === "local-server-command" &&
    Number.isSafeInteger(entry.approvedAt) &&
    entry.approvedAt < expiresAt &&
    (entry.tokenHash === null ||
      (typeof entry.tokenHash === "string" &&
        /^[a-f0-9]{64}$/.test(entry.tokenHash)))
  );
}
function read(db: SqlDatabase, seal: string) {
  const entries = new Map<string, Entry>();
  const tokens = new Set<string>();
  if (!seal) invalid();
  const objects = db.all(
    "SELECT type,name FROM sqlite_schema WHERE name=? COLLATE NOCASE LIMIT 2",
    [table],
  );
  if (!objects.length) return entries;
  if (
    objects.length !== 1 ||
    objects[0]?.type !== "table" ||
    objects[0].name !== table
  )
    damaged();
  const columns = db.get(
    `SELECT json_group_array(name) AS names FROM pragma_table_info('${table}')`,
  );
  if (columns?.names !== '["data","signature"]') damaged();
  const rows = db.all(
    `SELECT iif(typeof(data)='text',data,NULL) AS data,iif(typeof(signature)='text',signature,NULL) AS signature FROM ${table} LIMIT 2`,
  );
  const { data, signature } = rows[0] ?? {};
  if (
    rows.length !== 1 ||
    typeof data !== "string" ||
    typeof signature !== "string" ||
    !same(signature, mac(seal, data))
  )
    damaged();
  let document: unknown;
  try {
    document = JSON.parse(data);
  } catch {
    damaged();
  }
  if (!Array.isArray(document) || document.length > capacity) damaged();
  for (const pair of document) {
    if (!Array.isArray(pair) || pair.length !== 2) damaged();
    const [id, entry] = pair as [unknown, Entry];
    if (!validEntry(entry) || entry.id !== id || entries.has(id)) damaged();
    if (entry.status === "approved" && entry.tokenHash !== null) {
      if (tokens.has(entry.tokenHash)) damaged();
      tokens.add(entry.tokenHash);
    }
    entries.set(id, entry);
  }
  return entries;
}
const capacity = 128;
function checkTime(now: number) {
  if (!Number.isSafeInteger(now)) refuse();
}
function prune(entries: Map<string, Entry>, now: number) {
  for (const [id, e] of entries)
    if (
      e.expiresAt <= now &&
      !(e.status === "approved" && e.tokenHash !== null)
    )
      entries.delete(id);
}
function write(
  db: SqlDatabase,
  seal: string,
  entries: Map<string, Entry>,
  now: number,
  entry: Entry,
) {
  entries.set(entry.id, entry);
  prune(entries, now);
  persist(db, seal, entries);
}
export function forgetApprovals(
  db: SqlDatabase,
  seal: string,
  tokenHashes: readonly string[],
  now: number,
) {
  checkTime(now);
  const retired = new Set(tokenHashes);
  db.transaction(() => {
    let entries: Map<string, Entry>;
    try {
      entries = read(db, seal);
    } catch (error) {
      if (!(error instanceof DamagedApprovals)) throw error;
      const { code } = error.error;
      console.error(JSON.stringify({ event: "serve_approvals_damaged", code }));
      return;
    }
    let changed = false;
    for (const [id, entry] of entries) {
      if (
        entry.status !== "approved" ||
        entry.tokenHash === null ||
        !retired.has(entry.tokenHash)
      )
        continue;
      changed = true;
      if (entry.expiresAt <= now) entries.delete(id);
      else
        entries.set(id, { id, expiresAt: entry.expiresAt, status: "denied" });
    }
    if (changed) persist(db, seal, entries);
  });
}
function persist(db: SqlDatabase, seal: string, entries: Map<string, Entry>) {
  const data = JSON.stringify([...entries]);
  db.run(`DELETE FROM ${table}`);
  const result = db.run(`INSERT INTO ${table}(data,signature) VALUES(?,?)`, [
    data,
    mac(seal, data),
  ]);
  if (
    Number(result.changes) !== 1 ||
    Number(db.get(`SELECT count(*) AS n FROM ${table}`)?.n) !== 1
  )
    invalid();
}
const live = (entry: Entry, now: number): entry is Pending =>
  entry.status === "pending" && entry.expiresAt > now;
export function addPending(
  db: SqlDatabase,
  seal: string,
  request: ApprovalRequest,
  now: number,
) {
  checkTime(now);
  db.transaction(() => {
    const entries = read(db, seal);
    prune(entries, now);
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
    const candidate: Pending = {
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
    };
    if (
      entries.size >= capacity ||
      !validEntry(candidate) ||
      !(expiresAt > now) ||
      entries.has(id) ||
      Array.from(entries.values()).filter((entry) => live(entry, now)).length >=
        16
    )
      refuse();
    db.run(
      `CREATE TABLE IF NOT EXISTS ${table}(data TEXT NOT NULL,signature TEXT NOT NULL)`,
    );
    write(db, seal, entries, now, candidate);
  });
}
const hiddenText =
  /(?! )[\\\u2800\p{C}\p{Z}\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]/gu;
const unusualText = /(?! )[\\\p{C}\P{ASCII}]/gu;
const safe = (s: string) =>
  s.replace(s === s.normalize("NFC") ? hiddenText : unusualText, (c) =>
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
const pendingFrom = (entries: Map<string, Entry>, now: number) =>
  Array.from(entries.values())
    .filter((entry) => live(entry, now))
    .map(details);
const TICKET_LIMIT = 16;
const isOpenTicket = (
  entry: Entry | undefined,
  now: number,
): entry is Extract<Entry, { status: "approved" }> =>
  redeemable(entry, now) && isTicket(entry);
const ticketsFrom = (entries: Map<string, Entry>, now: number) =>
  Array.from(entries.values())
    .filter((entry) => isOpenTicket(entry, now))
    .map((entry) => ({
      id: safe(entry.id),
      device: safe(entry.device),
      issuedAt: entry.approvedAt,
      expiresAt: entry.expiresAt,
    }));
export function pending(db: SqlDatabase, seal: string, now: number) {
  checkTime(now);
  return pendingFrom(read(db, seal), now);
}
export function openApprovals(db: SqlDatabase, seal: string, now: number) {
  checkTime(now);
  const entries = read(db, seal);
  return {
    requests: pendingFrom(entries, now),
    tickets: ticketsFrom(entries, now),
  };
}
function decide(
  db: SqlDatabase,
  seal: string,
  id: string,
  now: number,
  approval?: { readonly fingerprint: string },
) {
  checkTime(now);
  return db.transaction(() => {
    const entries = read(db, seal);
    const entry = entries.get(id);
    if (!entry || !live(entry, now))
      throw fail(
        "INPUT_INVALID",
        "No waiting device request has this id. List the device requests again.",
      );
    if (approval && approval.fingerprint !== entry.fingerprint)
      throw fail(
        "INPUT_INVALID",
        "The fingerprint does not match this device request. Nothing was approved.",
      );
    write(
      db,
      seal,
      entries,
      now,
      approval
        ? {
            ...entry,
            status: "approved",
            approverKind: "local-server-command",
            approvedAt: now,
            tokenHash: null,
          }
        : { id, expiresAt: entry.expiresAt, status: "denied" },
    );
    return details(entry);
  });
}
export function approve(
  db: SqlDatabase,
  seal: string,
  id: string,
  fingerprint: string,
  now: number,
) {
  return decide(db, seal, id, now, { fingerprint });
}
export function deny(db: SqlDatabase, seal: string, id: string, now: number) {
  return decide(db, seal, id, now);
}
const redeemable = (
  entry: Entry | undefined,
  now: number,
): entry is Extract<Entry, { status: "approved" }> =>
  entry?.status === "approved" &&
  entry.tokenHash === null &&
  now >= entry.approvedAt &&
  now < entry.expiresAt;
const isTicket = (e: Entry | undefined): boolean =>
  e?.status === "approved" && e.fingerprint.startsWith(TICKET_PREFIX);
export function addTicket(
  db: SqlDatabase,
  seal: string,
  r: ApprovalRequest,
  now: number,
) {
  checkTime(now);
  db.transaction(() => {
    const entries = read(db, seal);
    prune(entries, now);
    const c: Entry = {
      ...r,
      status: "approved",
      approverKind: "local-server-command",
      approvedAt: now,
      tokenHash: null,
    };
    if (
      !validEntry(c) ||
      !isTicket(c) ||
      !(c.expiresAt > now) ||
      entries.has(c.id)
    )
      refuse();
    if (
      [...entries.values()].filter((e) => isOpenTicket(e, now)).length >=
      TICKET_LIMIT
    )
      throw fail(
        "INPUT_INVALID",
        "16 join tickets are already open. List them with forge serve device requests, then cancel one with forge serve device ticket-cancel or wait for one to expire.",
      );
    if (entries.size >= capacity) refuse();
    db.run(
      `CREATE TABLE IF NOT EXISTS ${table}(data TEXT NOT NULL,signature TEXT NOT NULL)`,
    );
    write(db, seal, entries, now, c);
  });
}
export function cancelTicket(
  db: SqlDatabase,
  seal: string,
  id: string,
  now: number,
) {
  checkTime(now);
  return db.transaction(() => {
    const entries = read(db, seal);
    const entry = entries.get(id);
    if (!redeemable(entry, now) || !isTicket(entry))
      throw fail("INPUT_INVALID", "No unused join ticket has this id.");
    write(db, seal, entries, now, {
      id,
      expiresAt: entry.expiresAt,
      status: "denied",
    });
    return details(entry);
  });
}
export function readApprovedTicket(
  db: SqlDatabase,
  seal: string,
  id: string,
  secret: string,
  now: number,
  project: string,
): ApprovalRequest {
  checkTime(now);
  const entry = read(db, seal).get(id);
  const stored = isTicket(entry)
    ? (entry as ApprovalRequest).fingerprint.slice(TICKET_PREFIX.length)
    : ZERO_HASH;
  if (
    !same(stored, ticketHash(secret)) ||
    !redeemable(entry, now) ||
    entry.project !== project ||
    !isTicket(entry)
  )
    refuse();
  return entry;
}
export function readApproved(
  db: SqlDatabase,
  seal: string,
  id: string,
  now: number,
  expected: Pick<ApprovalRequest, "fingerprint" | "project">,
): ApprovalRequest {
  checkTime(now);
  const entry = read(db, seal).get(id);
  if (
    !redeemable(entry, now) ||
    !matches(entry, { device: entry.device, ...expected })
  )
    refuse();
  return entry;
}
type Identity = Pick<ApprovalRequest, "device" | "fingerprint" | "project">;
function matches(entry: Identity, expected: Identity) {
  return (
    entry.device === expected?.device &&
    entry.fingerprint === expected.fingerprint &&
    entry.project === expected.project
  );
}
export function linkApproval(
  db: SqlDatabase,
  seal: string,
  token: string,
  id: string,
  now: number,
  expected: Identity,
  nextFingerprint?: string,
) {
  checkTime(now);
  db.transaction(() => {
    const entries = read(db, seal);
    const entry = entries.get(id);
    const tokenHash = linkedHash(token);
    if (
      !token ||
      !redeemable(entry, now) ||
      !matches(entry, expected) ||
      Array.from(entries.values()).some(
        (row) => row.status === "approved" && row.tokenHash === tokenHash,
      )
    )
      refuse();
    write(db, seal, entries, now, {
      ...entry,
      tokenHash,
      ...(nextFingerprint ? { fingerprint: nextFingerprint } : {}),
    });
  });
}
export function rotateApproval(
  db: SqlDatabase,
  seal: string,
  old: string,
  hash: string,
  now: number,
) {
  const entries = read(db, seal);
  for (const entry of entries.values()) {
    if (entry.status !== "approved") continue;
    if (entry.tokenHash === hash) refuse();
    if (entry.tokenHash === old)
      write(db, seal, entries, now, { ...entry, tokenHash: hash });
  }
}
export function hasApproval(
  db: SqlDatabase,
  seal: string,
  token: string,
  expected: Identity,
) {
  try {
    const hash = linkedHash(token);
    return Array.from(read(db, seal).values()).some(
      (entry) =>
        entry.status === "approved" &&
        entry.tokenHash === hash &&
        matches(entry, expected),
    );
  } catch {
    return false;
  }
}
