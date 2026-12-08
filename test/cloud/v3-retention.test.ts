import { randomBytes } from "node:crypto";
import {
  beforeEach,
  afterEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import { digestValue } from "../../src/core/config/pointer.ts";
import {
  approvalLifetime,
  type ApprovalFields,
  type BrowserFields,
  signApproval,
  signBrowserRow,
} from "../../cloud/src/v3-seal.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import {
  BACKOFF_BASE_MS,
  MAINTENANCE_KEY,
} from "../../cloud/src/v3-maintenance.ts";
import { guardFixture, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: crypto.timingSafeEqual.bind(crypto.subtle),
  });

setDefaultTimeout(60_000);

const T0 = Date.parse("2026-11-20T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;
const RETENTION = 7 * DAY;
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const TOKENS = "cloud_v3_tokens";
const APPROVALS = "cloud_v3_approvals";
const BROWSER = "cloud_v3_approval_browser";

type Fixture = ReturnType<typeof guardFixture>;

interface Purged {
  tokens: number;
  approvals: number;
  browser: number;
}
interface RetentionEntry {
  ran: boolean;
  more?: boolean;
  code?: string;
  attempts?: number;
  purged?: Purged;
}
interface Logged {
  duties: Record<string, RetentionEntry>;
  nextIn: string;
}
type MaintenanceState = Record<
  string,
  { attempts: number; until: number } | undefined
>;

let logLines: string[] = [];
let logSpy: { mockRestore(): void };

beforeEach(() => {
  logLines = [];
  logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string") logLines.push(args[0]);
  });
});

afterEach(() => {
  logSpy.mockRestore();
  setSystemTime();
});

const telemetry = (line: string) => JSON.parse(line) as Logged;
const retentionOf = (): RetentionEntry =>
  telemetry(logLines.at(-1)!).duties.retention as RetentionEntry;
const stateOf = (f: Fixture) =>
  (f.values.get(MAINTENANCE_KEY) as MaintenanceState | undefined) ?? {};

const controlAlarm = (f: Fixture) => {
  let at: number | null = null;
  f.storage.getAlarm = () => Promise.resolve(at);
  f.storage.setAlarm = (time) => {
    at = time;
    f.alarms.push(time);
    return Promise.resolve();
  };
  return {
    fire: () => {
      at = null;
    },
    get: () => at,
  };
};

const provision = async (f: Fixture) => {
  const reply = await f.send(probe, {});
  expect(reply.status).toBe(200);
};

const issue = async (f: Fixture, device: string, ttlMs: number) => {
  const reply = await f.send("devices", { device, session: "s", ttlMs });
  expect(reply.status).toBe(200);
  return reply.body as { value: { id: string; expiresAt: string } };
};

const tokenRows = (f: Fixture) =>
  f.db
    .query<
      {
        id: string;
        device: string;
        expires_at: number;
        revoked_at: number | null;
      },
      []
    >(
      "SELECT id, device, expires_at, revoked_at FROM cloud_v3_tokens ORDER BY device",
    )
    .all();

const approvalRows = (f: Fixture) =>
  f.db
    .query<{ id: string }, []>("SELECT id FROM cloud_v3_approvals ORDER BY id")
    .all();

const browserRows = (f: Fixture) =>
  f.db
    .query<{ state_hash: string }, []>(
      "SELECT state_hash FROM cloud_v3_approval_browser ORDER BY state_hash",
    )
    .all();

const tableNames = (f: Fixture) =>
  f.db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);

const rootOf = (f: Fixture) =>
  JSON.parse(
    f.db.query<{ body: string }, []>("SELECT body FROM cloud_v3_root").get()!
      .body,
  ) as { incarnation: string; restoreEpoch: string };

const hex = (repeat: number, text: string) => text.repeat(repeat);

const APPROVAL_TABLE = `CREATE TABLE IF NOT EXISTS ${APPROVALS} (id TEXT PRIMARY KEY, project TEXT NOT NULL, incarnation TEXT NOT NULL, restore_epoch TEXT NOT NULL, activation_digest TEXT NOT NULL, operation TEXT NOT NULL, operation_digest TEXT NOT NULL, token_id TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL, control_epoch INTEGER NOT NULL, policy_identity TEXT NOT NULL, status TEXT NOT NULL, requested_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decider_issuer TEXT, decider_subject TEXT, spent_at INTEGER, mac TEXT NOT NULL) WITHOUT ROWID`;
const BROWSER_TABLE = `CREATE TABLE IF NOT EXISTS ${BROWSER} (state_hash TEXT PRIMARY KEY, bind_hash TEXT NOT NULL, project TEXT NOT NULL, approval_id TEXT NOT NULL, payload_digest TEXT NOT NULL, action TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE, verifier TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, mac TEXT NOT NULL) WITHOUT ROWID`;

const plantApproval = (f: Fixture, expiresAt: number) => {
  const { incarnation, restoreEpoch } = rootOf(f);
  const activationDigest = `sha256:${hex(32, "ab")}`;
  const fields: ApprovalFields = {
    id: crypto.randomUUID(),
    project: "a",
    incarnation,
    restoreEpoch,
    activationDigest,
    operation: "restore.promote",
    operationDigest: digestValue(["restore.promote", activationDigest]),
    tokenId: "0123456789abcdef",
    device: "laptop",
    session: "s",
    controlEpoch: 1,
    policyIdentity: `sha256:${hex(32, "cd")}`,
    status: "pending",
    requestedAt: expiresAt - approvalLifetime,
    expiresAt,
    decidedAt: null,
    deciderIssuer: null,
    deciderSubject: null,
    spentAt: null,
  };
  f.db.run(APPROVAL_TABLE);
  const values = [
    fields.id,
    fields.project,
    fields.incarnation,
    fields.restoreEpoch,
    fields.activationDigest,
    fields.operation,
    fields.operationDigest,
    fields.tokenId,
    fields.device,
    fields.session,
    fields.controlEpoch,
    fields.policyIdentity,
    fields.status,
    fields.requestedAt,
    fields.expiresAt,
    fields.decidedAt,
    fields.deciderIssuer,
    fields.deciderSubject,
    fields.spentAt,
    signApproval(f.seal(), fields),
  ];
  f.db.run(
    `INSERT INTO ${APPROVALS} (id, project, incarnation, restore_epoch, activation_digest, operation, operation_digest, token_id, device, session, control_epoch, policy_identity, status, requested_at, expires_at, decided_at, decider_issuer, decider_subject, spent_at, mac) VALUES (${values.map(() => "?").join(", ")})`,
    values,
  );
};

const plantBrowser = (f: Fixture, expiresAt: number) => {
  const row: BrowserFields = {
    stateHash: hex(64, "1"),
    bindHash: hex(64, "2"),
    project: "a",
    approvalId: crypto.randomUUID(),
    payloadDigest: `sha256:${hex(32, "ef")}`,
    action: "approve",
    nonce: randomBytes(32).toString("base64url"),
    verifier: randomBytes(32).toString("base64url"),
    createdAt: expiresAt - approvalLifetime,
    expiresAt,
    usedAt: null,
  };
  f.db.run(BROWSER_TABLE);
  const values = [
    row.stateHash,
    row.bindHash,
    row.project,
    row.approvalId,
    row.payloadDigest,
    row.action,
    row.nonce,
    row.verifier,
    row.createdAt,
    row.expiresAt,
    row.usedAt,
    signBrowserRow(f.seal(), row),
  ];
  f.db.run(
    `INSERT INTO ${BROWSER} (state_hash, bind_hash, project, approval_id, payload_digest, action, nonce, verifier, created_at, expires_at, used_at, mac) VALUES (${values.map(() => "?").join(", ")})`,
    values,
  );
};

test("an issued token on a quiet selected v3 project is purged by the alarm armed at its purge time", async () => {
  const f = guardFixture(env);
  try {
    setSystemTime(T0);
    await provision(f);
    const alarm = controlAlarm(f);
    expect(f.alarms).toEqual([]);
    await issue(f, "laptop", HOUR);
    const purgeAt = T0 + HOUR + RETENTION;
    expect(f.alarms).toEqual([purgeAt]);
    expect(tokenRows(f)).toHaveLength(1);
    setSystemTime(purgeAt + 1_000);
    alarm.fire();
    await f.alarm();
    expect(tokenRows(f)).toEqual([]);
    expect(alarm.get()).toBeNull();
    expect(retentionOf()).toEqual({
      ran: true,
      more: false,
      purged: { tokens: 1, approvals: 0, browser: 0 },
    });
  } finally {
    f.db.close();
  }
});

test("an expired approval and an expired browser row are purged by the alarm without a new approval request", async () => {
  const f = guardFixture(env);
  try {
    setSystemTime(T0);
    await provision(f);
    plantApproval(f, T0);
    plantBrowser(f, T0);
    expect(approvalRows(f)).toHaveLength(1);
    expect(browserRows(f)).toHaveLength(1);
    controlAlarm(f).fire();
    await f.alarm();
    expect(approvalRows(f)).toEqual([]);
    expect(browserRows(f)).toEqual([]);
    expect(retentionOf()).toEqual({
      ran: true,
      more: false,
      purged: { tokens: 0, approvals: 1, browser: 1 },
    });
  } finally {
    f.db.close();
  }
});

test("the duty skips a v3 root with no token, approval or browser table and creates none", async () => {
  const f = guardFixture(env);
  try {
    setSystemTime(T0);
    await provision(f);
    const before = tableNames(f);
    expect(before).not.toContain(TOKENS);
    expect(before).not.toContain(APPROVALS);
    expect(before).not.toContain(BROWSER);
    controlAlarm(f).fire();
    await expect(f.alarm()).resolves.toBeUndefined();
    expect(tableNames(f)).toEqual(before);
    expect(stateOf(f).retention).toBeUndefined();
    expect(retentionOf()).toEqual({
      ran: false,
      purged: { tokens: 0, approvals: 0, browser: 0 },
    });
  } finally {
    f.db.close();
  }
});

test("a tampered token row fails the duty, records backoff and deletes nothing", async () => {
  const f = guardFixture(env);
  try {
    setSystemTime(T0);
    await provision(f);
    await issue(f, "laptop", HOUR);
    const purgeAt = T0 + HOUR + RETENTION;
    const alarm = controlAlarm(f);
    setSystemTime(purgeAt + 1_000);
    f.db.run("UPDATE cloud_v3_tokens SET mac = replace(mac, '.', '-')");
    alarm.fire();
    await f.alarm();
    expect(tokenRows(f)).toHaveLength(1);
    const until = purgeAt + 1_000 + BACKOFF_BASE_MS;
    expect(stateOf(f).retention).toEqual({ attempts: 1, until });
    expect(alarm.get()).toBe(until);
    expect(retentionOf()).toEqual({
      ran: true,
      code: "UNAVAILABLE",
      attempts: 1,
    });
  } finally {
    f.db.close();
  }
});

test("a tampered approval row rolls back the token purge, records backoff and deletes nothing", async () => {
  const f = guardFixture(env);
  try {
    setSystemTime(T0);
    await provision(f);
    await issue(f, "laptop", HOUR);
    plantApproval(f, T0);
    const purgeAt = T0 + HOUR + RETENTION;
    const alarm = controlAlarm(f);
    setSystemTime(purgeAt + 1_000);
    const tokensBefore = tokenRows(f);
    const approvalsBefore = approvalRows(f);
    expect(tokensBefore).toHaveLength(1);
    expect(approvalsBefore).toHaveLength(1);
    f.db.run("UPDATE cloud_v3_approvals SET mac = replace(mac, '.', '-')");
    alarm.fire();
    await f.alarm();
    expect(tokenRows(f)).toEqual(tokensBefore);
    expect(approvalRows(f)).toEqual(approvalsBefore);
    const until = purgeAt + 1_000 + BACKOFF_BASE_MS;
    expect(stateOf(f).retention).toEqual({ attempts: 1, until });
    expect(alarm.get()).toBe(until);
    expect(retentionOf()).toEqual({
      ran: true,
      code: "UNAVAILABLE",
      attempts: 1,
    });
  } finally {
    f.db.close();
  }
});

test("the issue path and the duty purge the same expired rows and keep the same survivors", async () => {
  const dutyPath = guardFixture(env);
  const issuePath = guardFixture(env);
  try {
    setSystemTime(T0);
    await provision(dutyPath);
    await provision(issuePath);
    for (const f of [dutyPath, issuePath]) {
      await issue(f, "alpha", HOUR);
      await issue(f, "beta", 7 * DAY);
    }
    const later = T0 + HOUR + RETENTION + 1_000;
    setSystemTime(later);
    controlAlarm(dutyPath).fire();
    await dutyPath.alarm();
    await issueV3Token(
      writableStore(issuePath.storage),
      issuePath.seal(),
      {
        device: "gamma",
        session: "s",
        agent: null,
        harness: null,
        ttlMs: 7 * DAY,
      },
      later,
    );
    expect(tokenRows(dutyPath).map(({ device }) => device)).toEqual(["beta"]);
    const survivors = tokenRows(issuePath);
    expect(survivors.map(({ device }) => device)).toEqual(["beta", "gamma"]);
    const shape = (rows: ReturnType<typeof tokenRows>) =>
      rows
        .filter(({ device }) => device !== "gamma")
        .map(({ device, expires_at, revoked_at }) => ({
          device,
          expires_at,
          revoked_at,
        }));
    expect(shape(survivors)).toEqual(shape(tokenRows(dutyPath)));
  } finally {
    dutyPath.db.close();
    issuePath.db.close();
  }
});

test("the retention telemetry line carries integer counts and no identifiers", async () => {
  const f = guardFixture(env);
  try {
    setSystemTime(T0);
    await provision(f);
    await issue(f, "laptop", HOUR);
    plantApproval(f, T0);
    plantBrowser(f, T0);
    const [row] = tokenRows(f);
    setSystemTime(T0 + HOUR + RETENTION + 1_000);
    controlAlarm(f).fire();
    await f.alarm();
    const line = logLines.at(-1)!;
    const entry = retentionOf();
    expect(Object.keys(entry).sort()).toEqual(["more", "purged", "ran"]);
    expect(entry.purged).toEqual({
      tokens: 1,
      approvals: 1,
      browser: 1,
    });
    for (const count of Object.values(entry.purged!))
      expect(Number.isSafeInteger(count) && count >= 0).toBe(true);
    expect(line).not.toContain(row!.id);
    expect(line).not.toContain("laptop");
  } finally {
    f.db.close();
  }
});

test("a revoke retried after the seven day purge answers INPUT_INVALID", async () => {
  const f = guardFixture(env);
  try {
    setSystemTime(T0);
    await provision(f);
    const issued = await issue(f, "laptop", HOUR);
    const id = issued.value.id;
    const revoked = await f.send("revoke", { id });
    expect(revoked.status).toBe(200);
    setSystemTime(T0 + HOUR + RETENTION + 1_000);
    controlAlarm(f).fire();
    await f.alarm();
    expect(tokenRows(f)).toEqual([]);
    const retried = await f.send("revoke", { id });
    expect(retried.status).toBe(400);
    expect((retried.body as { error?: { code?: string } }).error?.code).toBe(
      "INPUT_INVALID",
    );
  } finally {
    f.db.close();
  }
});
