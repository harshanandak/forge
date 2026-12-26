import { createHmac, createHash, verify, createPublicKey } from "node:crypto";
import { same } from "./tokens.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, type ServeReply } from "../../src/serve/errors.ts";
import {
  createDeviceLogin,
  consumeDeviceApproval,
  DeviceLoginFailure,
  type ChallengeState,
  type ChallengeRecord,
} from "./auth/device-login.ts";

const table = "serve_device_requests";
const kind = "local-server-command";

const mac = (seal: string, data: string) =>
  createHmac("sha256", seal)
    .update("forge/serve/requests/v1:")
    .update(data)
    .digest("hex");
function read(db: SqlDatabase, seal: string): ChallengeState {
  const row = db.get(`SELECT data,mac FROM ${table} WHERE id=1`);
  if (!row) return { challenges: [], attempts: {} };
  if (
    typeof row.data !== "string" ||
    typeof row.mac !== "string" ||
    !same(row.mac, mac(seal, row.data))
  )
    throw fail("UNAVAILABLE", "Invalid device request store");
  return JSON.parse(row.data) as ChallengeState;
}
function update<T>(
  db: SqlDatabase,
  seal: string,
  fn: (state: ChallengeState) => T,
): T {
  return db.transaction(() => {
    db.run(
      `CREATE TABLE IF NOT EXISTS ${table}(id INTEGER PRIMARY KEY,data TEXT NOT NULL,mac TEXT NOT NULL)`,
    );
    const state = read(db, seal);
    const result = fn(state);
    const data = JSON.stringify(state);
    db.run(`INSERT OR REPLACE INTO ${table} VALUES(1,?,?)`, [
      data,
      mac(seal, data),
    ]);
    return result;
  });
}
const safe = (s: string) =>
  s
    .replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
    )
    .slice(0, 100);
function details(row: ChallengeRecord) {
  const [device, name, requester, , agent, harness, ttlMs] = JSON.parse(
    row.deviceInfo.label,
  ) as [string, string, string, string, string | null, string | null, number];
  return {
    id: row.id!,
    device: safe(device),
    name: safe(name),
    requester: safe(requester),
    session: safe(row.deviceInfo.session ?? ""),
    agent: agent === null ? null : safe(agent),
    harness: harness === null ? null : safe(harness),
    ttlMs,
    fingerprint: row.deviceInfo.deviceKeyId!,
    expiresAt: row.expiresAt,
  };
}
export function pending(db: SqlDatabase, seal: string, now: number) {
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE name=?", [table])) return [];
  return read(db, seal)
    .challenges.filter((r) => r.status === "pending" && r.expiresAt > now)
    .map(details);
}
export function deny(db: SqlDatabase, seal: string, id: string, now: number) {
  return update(db, seal, (state) => {
    const index = state.challenges.findIndex(
      (row) => row.id === id && row.status === "pending" && row.expiresAt > now,
    );
    if (index < 0)
      throw fail("INPUT_INVALID", "No matching pending device request");
    state.challenges.splice(index, 1);
    return { denied: id };
  });
}
export function approve(
  db: SqlDatabase,
  seal: string,
  id: string,
  now: number,
) {
  return update(db, seal, (state) => {
    const row: ChallengeRecord | undefined = state.challenges.find(
      (r) => r.id === id,
    );
    if (!row || row.status !== "pending" || row.expiresAt <= now)
      throw fail("INPUT_INVALID", "No matching pending device request");
    row.status = "approved";
    row.approverKind = kind;
    db.run(
      "CREATE TABLE IF NOT EXISTS serve_device_approvals(request_id TEXT PRIMARY KEY,approver_kind TEXT NOT NULL,fingerprint TEXT NOT NULL,device TEXT NOT NULL,approved_at INTEGER NOT NULL)",
    );
    db.run("INSERT INTO serve_device_approvals VALUES(?,?,?,?,?)", [
      id,
      kind,
      details(row).fingerprint,
      details(row).device,
      now,
    ]);
    const result = { ...details(row), approverKind: kind };
    db.run(
      "CREATE TABLE IF NOT EXISTS serve_approval_details(request_id TEXT PRIMARY KEY,data TEXT NOT NULL)",
    );
    db.run("INSERT INTO serve_approval_details VALUES(?,?)", [
      id,
      JSON.stringify(result),
    ]);
    db.run(
      "CREATE TABLE IF NOT EXISTS serve_approval_seals(request_id TEXT PRIMARY KEY,mac TEXT NOT NULL)",
    );
    db.run("INSERT INTO serve_approval_seals VALUES(?,?)", [
      id,
      historySeal(db, seal, id),
    ]);
    return result;
  });
}
function historySeal(db: SqlDatabase, seal: string, id: string) {
  const row = db.get(
    "SELECT a.request_id,a.approver_kind,a.fingerprint,a.device,a.approved_at,d.data FROM serve_device_approvals a JOIN serve_approval_details d USING(request_id) WHERE a.request_id=?",
    [id],
  );
  if (!row) throw fail("UNAVAILABLE", "Missing device approval history");
  return mac(
    seal,
    JSON.stringify([
      "approval",
      row.request_id,
      row.approver_kind,
      row.fingerprint,
      row.device,
      Number(row.approved_at),
      row.data,
    ]),
  );
}
function authenticHistory(db: SqlDatabase, seal: string, id: string) {
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE name='serve_approval_seals'"))
    return false;
  const row = db.get(
    "SELECT mac FROM serve_approval_seals WHERE request_id=?",
    [id],
  );
  return (
    typeof row?.mac === "string" && same(row.mac, historySeal(db, seal, id))
  );
}
const refusal = {
  ok: false,
  error: {
    code: "AUTH_FORBIDDEN",
    message:
      "The server owner must run forge serve device approve on the server.",
  },
};
const rejection = (code: string, message: string, status = 403) => ({
  status,
  body: { ok: false, error: { code, message } },
});
const badKey = rejection(
  "DEVICE_KEY_INVALID",
  "Supply a readable Ed25519 public key.",
);
const badCode = rejection(
  "DEVICE_CODE_INVALID",
  "Invalid or expired device code",
);

const digest = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
export class InvalidDeviceCode extends Error {}
export async function requireLocalApproval(
  db: SqlDatabase,
  seal: string,
  project: string,
  input: Record<string, unknown>,
  now: number,
): Promise<ServeReply | ((token: string) => void)> {
  const {
    device,
    session,
    publicKey,
    deviceCode,
    signature,
    name = device,
    requester = "admin bearer",
    agent,
    harness,
    ttlMs,
  } = input;
  if (
    ![device, session, name, requester, agent ?? "", harness ?? ""].every(
      (v) => typeof v === "string" && /^[ -~]{0,100}$/.test(v),
    )
  )
    throw fail(
      "INPUT_INVALID",
      "Device labels must be printable ASCII up to 100 characters",
    );
  if (
    typeof publicKey !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(publicKey) ||
    Buffer.from(publicKey, "base64url").toString("base64url") !== publicKey
  )
    return badKey;
  let key;
  try {
    key = createPublicKey({
      format: "jwk",
      key: { kty: "OKP", crv: "Ed25519", x: publicKey },
    });
  } catch {
    return badKey;
  }
  const label = JSON.stringify([
    device,
    name,
    requester,
    project,
    agent,
    harness,
    ttlMs,
  ]);
  const deviceKeyId = digest(Buffer.from(publicKey, "base64url"));
  if (deviceCode !== undefined) {
    if (
      typeof deviceCode !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(deviceCode) ||
      typeof signature !== "string" ||
      !/^[A-Za-z0-9_-]{86}$/.test(signature)
    )
      return badCode;
    if (
      !verify(
        null,
        Buffer.from("forge/serve/device/v1:" + deviceCode),
        key,
        Buffer.from(signature, "base64url"),
      )
    )
      return badCode;
    return (token: string) =>
      update(db, seal, (state) => {
        const row: ChallengeRecord | undefined = state.challenges.find((r) =>
          same(r.deviceHash, digest(deviceCode)),
        );
        if (
          !row ||
          row.deviceInfo.label !== label ||
          row.deviceInfo.deviceKeyId !== deviceKeyId ||
          row.deviceInfo.session !== session
        )
          throw new InvalidDeviceCode("Invalid or expired device code");
        if (!consumeDeviceApproval(row, now, kind))
          throw new InvalidDeviceCode("Invalid or expired device code");
        if (!authenticHistory(db, seal, row.id!))
          throw fail("UNAVAILABLE", "Invalid device approval history");
        linkApproval(db, seal, token, row.id!);
      });
  }
  const login = createDeviceLogin({
    project,
    now: () => now,
    maxLiveChallenges: 16,
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    store: {
      conditionalUpdate: (fn) =>
        update(db, seal, (state: ChallengeState & { starts?: number[] }) => {
          const starts = (state.starts ?? []).filter(
            (time) => time > now - 60000,
          );
          if (starts.length >= 16)
            throw new DeviceLoginFailure("capacity_exceeded");
          const result = fn(state);
          if (result === "capacity_exceeded")
            throw new DeviceLoginFailure("capacity_exceeded");
          if (result === true) state.starts = [...starts, now];
          return result;
        }),
    },
    userCodeKey: await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(mac(seal, "challenge")),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    ),
    issue: () =>
      Promise.reject(fail("AUTH_FORBIDDEN", "Hosted login unavailable")),
  });
  try {
    const challenge = await login.start({
      label,
      deviceKeyId,
      session: String(session),
    });
    return {
      status: 403,
      body: { ...refusal, deviceCode: challenge.device_code },
    };
  } catch (error) {
    if (
      error instanceof DeviceLoginFailure &&
      error.code === "capacity_exceeded"
    )
      return rejection(
        "DEVICE_QUEUE_FULL",
        "Device request queue or start limit reached. Retry later.",
        429,
      );
    throw error;
  }
}

export function linkApproval(
  db: SqlDatabase,
  seal: string,
  token: string,
  request: string,
) {
  db.run(
    "CREATE TABLE IF NOT EXISTS serve_token_approvals(token TEXT PRIMARY KEY,request TEXT UNIQUE NOT NULL,mac TEXT NOT NULL)",
  );
  db.run("INSERT INTO serve_token_approvals VALUES(?,?,?)", [
    token,
    request,
    mac(seal, JSON.stringify([token, request])),
  ]);
}
export function hasApproval(db: SqlDatabase, seal: string, token: string) {
  if (!db.get("SELECT 1 FROM sqlite_schema WHERE name='serve_token_approvals'"))
    return false;
  const row = db.get(
    "SELECT request,mac FROM serve_token_approvals JOIN serve_device_approvals ON request=request_id WHERE token=?",
    [token],
  );
  return (
    typeof row?.mac === "string" &&
    same(row.mac, mac(seal, JSON.stringify([token, row.request]))) &&
    typeof row.request === "string" &&
    authenticHistory(db, seal, row.request)
  );
}
