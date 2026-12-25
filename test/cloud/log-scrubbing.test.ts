import { createHmac, timingSafeEqual } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { writeAgentAudit } from "../../cloud/src/agent-audit.ts";
import { Project } from "../../cloud/src/project.ts";
import {
  pseudonymizeTokenAudit,
  safeErrorLog,
  safeErrorName,
  safeErrorPayload,
  sha256Hex,
} from "../../cloud/src/safe-log.ts";
import {
  authorizeToken,
  issueToken,
  revokeToken,
  TOKEN_APPROVER_MIGRATION,
  TOKEN_MIGRATION,
  tokenParts,
} from "../../cloud/src/tokens.ts";
import { archivedCheck } from "../../cloud/src/v3-checkpoint.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { provisionV3, unavailable } from "../../cloud/src/v3-store.ts";
import {
  authorizeV3Token,
  issueV3Token,
  revokeV3Token,
} from "../../cloud/src/v3-tokens.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase, SqlRow } from "../../src/ports/store.ts";
import { scrubServeSweepError } from "../../src/serve/server.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const CANARY_SECRET = "CANARY_SECRET_PROSE_99182";
const CANARY_DEVICE = "CANARY_LAPTOP_HOST_7721";
const CANARY_SESSION = "CANARY_SESSION_NAME_3319";
const CANARY_AGENT = "CANARY_AGENT_LABEL_4420";
const CANARY_HARNESS = "CANARY_HARNESS_LABEL_5531";
const CANARY_PROJECT = "canary-private-project-881";
const CANARY_CUSTOM_TOOL = "canary_internal_deploy_prod_6642";
const TEST_AUDIT_KEY = Buffer.alloc(32, 7);
const OTHER_AUDIT_KEY = Buffer.alloc(32, 9);
const AUDIT_KEY_PURPOSE = "forge/cloud/auth-log-pseudonym/1";

function expectedProjectHash(project: string, key: Uint8Array): string {
  const derived = createHmac("sha256", key)
    .update(AUDIT_KEY_PURPOSE, "utf8")
    .digest();
  return createHmac("sha256", derived)
    .update(JSON.stringify(["project", project]), "utf8")
    .digest("hex");
}

function memoryDb(): { readonly db: SqlDatabase; readonly close: () => void } {
  const raw = new Database(":memory:");
  const db: SqlDatabase = {
    exec: (sql: string) => {
      raw.exec(sql);
    },
    get(sql: string, params: readonly unknown[] = []) {
      const row = raw
        .query(sql)
        .get(...(params as Parameters<ReturnType<typeof raw.query>["get"]>));
      return row === null ? undefined : (row as SqlRow);
    },
    all(sql: string, params: readonly unknown[] = []) {
      return raw
        .query(sql)
        .all(
          ...(params as Parameters<ReturnType<typeof raw.query>["all"]>),
        ) as SqlRow[];
    },
    run(sql: string, params: readonly unknown[] = []) {
      const result = raw
        .query(sql)
        .run(...(params as Parameters<ReturnType<typeof raw.query>["run"]>));
      return {
        changes: result.changes,
        lastInsertRowid: result.lastInsertRowid,
      };
    },
    transaction<T>(fn: () => T): T {
      return raw.transaction(fn)();
    },
  };
  return { db, close: () => raw.close() };
}

test("safeErrorPayload and safeErrorLog strip messages, stacks, unsafe names, unsafe codes and raw projects", () => {
  const error = new TypeError(`Failed parsing ${CANARY_SECRET}`);
  error.stack = `TypeError: ${CANARY_SECRET}\n    at secret.ts:1:1`;
  const noisy = Object.assign(new Error(CANARY_SECRET), {
    name: `Bad Name ${CANARY_SECRET}`,
    code: `bad_code_${CANARY_SECRET}`,
  });
  const failure = new ForgeFailure({
    code: "STORAGE_FAULT",
    message: `Internal failure with ${CANARY_SECRET}`,
    retry: "safe",
  });
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    safeErrorLog(
      "project.internal_error",
      error,
      {
        route: "command",
        project: CANARY_PROJECT,
      },
      TEST_AUDIT_KEY,
    );
    safeErrorLog("project.internal_error", noisy);
    safeErrorLog("project.internal_error", failure);
  } finally {
    spy.mockRestore();
  }
  const combined = lines.join("\n");
  expect(combined).not.toContain(CANARY_SECRET);
  expect(combined).not.toContain(CANARY_PROJECT);
  expect(combined).not.toContain(sha256Hex(CANARY_PROJECT));
  expect(combined).not.toContain("secret.ts");
  expect(JSON.parse(lines[0]!)).toEqual({
    event: "project.internal_error",
    errorName: "TypeError",
    route: "command",
    projectHash: expectedProjectHash(CANARY_PROJECT, TEST_AUDIT_KEY),
  });
  expect(JSON.parse(lines[1]!)).toEqual({
    event: "project.internal_error",
    errorName: "UnknownError",
  });
  expect(JSON.parse(lines[2]!)).toEqual({
    event: "project.internal_error",
    errorName: "ForgeFailure",
    code: "STORAGE_FAULT",
  });
  expect(safeErrorName("raw string secret")).toBe("UnknownError");
  expect(safeErrorPayload("probe", { code: "ECONNRESET" })).toEqual({
    event: "probe",
    errorName: "UnknownError",
    code: "ECONNRESET",
  });
}, 10_000);

test("safeErrorPayload keys projectHash with the audit key, separates it from token fields and omits it without a valid key", () => {
  const error = new TypeError(`Failed on ${CANARY_SECRET}`);
  const first = safeErrorPayload(
    "project.internal_error",
    error,
    { route: "command", project: CANARY_PROJECT },
    TEST_AUDIT_KEY,
  );
  const correlated = safeErrorPayload(
    "project.internal_error",
    error,
    { route: "command", project: CANARY_PROJECT },
    TEST_AUDIT_KEY,
  );
  const otherKey = safeErrorPayload(
    "project.internal_error",
    error,
    { route: "command", project: CANARY_PROJECT },
    OTHER_AUDIT_KEY,
  );
  const expected = expectedProjectHash(CANARY_PROJECT, TEST_AUDIT_KEY);
  expect(first).toEqual({
    event: "project.internal_error",
    errorName: "TypeError",
    route: "command",
    projectHash: expected,
  });
  expect(first).toEqual(correlated);
  expect(first.projectHash).toMatch(/^[0-9a-f]{64}$/);
  expect(first.projectHash).not.toBe(sha256Hex(CANARY_PROJECT));
  expect(first.projectHash).not.toBe(otherKey.projectHash);
  expect(first.projectHash).not.toBe(
    pseudonymizeTokenAudit({ device: CANARY_PROJECT }, TEST_AUDIT_KEY)
      .deviceHash,
  );
  const serialized = JSON.stringify(first);
  expect(serialized).not.toContain(CANARY_PROJECT);
  expect(serialized).not.toContain(sha256Hex(CANARY_PROJECT));
  expect(serialized).not.toContain(TEST_AUDIT_KEY.toString("base64url"));
  expect(serialized).not.toContain(TEST_AUDIT_KEY.toString("hex"));
  const withoutKey = safeErrorPayload("project.internal_error", error, {
    route: "command",
    project: CANARY_PROJECT,
  });
  expect(withoutKey).toEqual({
    event: "project.internal_error",
    errorName: "TypeError",
    route: "command",
  });
  expect(withoutKey).not.toHaveProperty("projectHash");
  const shortKey = safeErrorPayload(
    "project.internal_error",
    error,
    { route: "command", project: CANARY_PROJECT },
    Buffer.alloc(31, 1),
  );
  expect(shortKey).toEqual({
    event: "project.internal_error",
    errorName: "TypeError",
    route: "command",
  });
  expect(shortKey).not.toHaveProperty("projectHash");
}, 10_000);

test("pseudonymizeTokenAudit uses purpose-derived keyed HMAC, separates fields, correlates per key and omits hashes without a valid key", () => {
  const expiresAt = "2026-11-20T13:00:00.000Z";
  const sameText = "laptop";
  const first = pseudonymizeTokenAudit(
    {
      device: sameText,
      session: "fixture",
      agent: sameText,
      harness: "codex",
      expiresAt,
    },
    TEST_AUDIT_KEY,
  );
  const correlated = pseudonymizeTokenAudit(
    {
      device: sameText,
      session: "fixture",
      agent: sameText,
      harness: "codex",
      expiresAt,
    },
    TEST_AUDIT_KEY,
  );
  const otherKey = pseudonymizeTokenAudit(
    {
      device: sameText,
      session: "fixture",
      agent: sameText,
      harness: "codex",
      expiresAt,
    },
    OTHER_AUDIT_KEY,
  );
  expect(first).toEqual(correlated);
  expect(first.deviceHash).toMatch(/^[0-9a-f]{64}$/);
  expect(first.sessionHash).toMatch(/^[0-9a-f]{64}$/);
  expect(first.agentHash).toMatch(/^[0-9a-f]{64}$/);
  expect(first.harnessHash).toMatch(/^[0-9a-f]{64}$/);
  expect(first.expiresAt).toBe(expiresAt);
  expect(first.deviceHash).not.toBe(first.agentHash);
  expect(first.deviceHash).not.toBe(otherKey.deviceHash);
  expect(first.sessionHash).not.toBe(otherKey.sessionHash);
  expect(first.agentHash).not.toBe(otherKey.agentHash);
  expect(first.harnessHash).not.toBe(otherKey.harnessHash);
  const serialized = JSON.stringify(first);
  for (const label of ["laptop", "claude", "codex", "fixture"])
    expect(serialized).not.toContain(sha256Hex(label));
  expect(pseudonymizeTokenAudit({ device: sameText, expiresAt })).toEqual({
    expiresAt,
  });
  expect(
    pseudonymizeTokenAudit(
      {
        device: sameText,
        session: "fixture",
        agent: "claude",
        harness: "codex",
        expiresAt,
      },
      Buffer.alloc(16, 1),
    ),
  ).toEqual({ expiresAt });
}, 10_000);

test("v2 authorizeToken pseudonymizes device, session, agent and harness in granted and refused logs and omits hashes without a key", async () => {
  const { db, close } = memoryDb();
  try {
    for (const stmt of [
      ...TOKEN_MIGRATION.statements,
      ...TOKEN_APPROVER_MIGRATION.statements,
    ])
      db.exec(stmt);
    const now = 1_800_000_000_000;
    const issued = (await issueToken(
      db,
      {
        device: CANARY_DEVICE,
        session: CANARY_SESSION,
        agent: CANARY_AGENT,
        harness: CANARY_HARNESS,
        ttlMs: 60_000,
      },
      now,
    )) as { id: string; token: string };
    const parts = await tokenParts(issued.token);
    const lines: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      authorizeToken(db, parts, now + 1, TEST_AUDIT_KEY);
      authorizeToken(db, parts, now + 2);
      authorizeToken(db, parts, now + 3, Buffer.alloc(8, 1));
      revokeToken(db, issued.id, now + 4);
      expect(() =>
        authorizeToken(db, parts, now + 5, TEST_AUDIT_KEY),
      ).toThrow();
    } finally {
      spy.mockRestore();
    }
    const combined = lines.join("\n");
    for (const canary of [
      CANARY_DEVICE,
      CANARY_SESSION,
      CANARY_AGENT,
      CANARY_HARNESS,
      issued.token,
      sha256Hex(CANARY_DEVICE),
      sha256Hex(CANARY_SESSION),
      sha256Hex(CANARY_AGENT),
      sha256Hex(CANARY_HARNESS),
      sha256Hex("laptop"),
      sha256Hex("claude"),
      sha256Hex("codex"),
      sha256Hex("fixture"),
    ])
      expect(combined).not.toContain(canary);
    const expiresAt = new Date(now + 60_000).toISOString();
    const expectedHolder = pseudonymizeTokenAudit(
      {
        device: CANARY_DEVICE,
        session: CANARY_SESSION,
        agent: CANARY_AGENT,
        harness: CANARY_HARNESS,
        expiresAt,
      },
      TEST_AUDIT_KEY,
    );
    expect(
      lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    ).toEqual([
      { auth: "granted", ...expectedHolder },
      { auth: "granted", expiresAt },
      { auth: "granted", expiresAt },
      { auth: "refused", code: "AUTH_REVOKED", ...expectedHolder },
    ]);
  } finally {
    close();
  }
}, 10_000);

test("v3 authorizeV3Token pseudonymizes device, session, agent and harness in granted and refused logs", async () => {
  const { db, close } = memoryDb();
  try {
    const seal = sealOf(
      { V3_SEAL_KEY: TEST_AUDIT_KEY.toString("base64url") },
      "do-log-scrub-v3",
    );
    const image = provisionV3(
      db,
      seal,
      false,
      archivedCheck(db, {
        admit: () => {
          throw new Error("unused");
        },
        failure: unavailable,
      }),
    );
    const now = 1_800_000_000_000;
    const issued = (await issueV3Token(
      db,
      seal,
      {
        device: CANARY_DEVICE,
        session: CANARY_SESSION,
        agent: CANARY_AGENT,
        harness: CANARY_HARNESS,
        ttlMs: 60_000,
      },
      now,
    )) as { id: string; token: string };
    const parts = await tokenParts(issued.token);
    const lines: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      authorizeV3Token(db, seal, parts, now + 1);
      revokeV3Token(db, seal, issued.id, now + 2, () => image);
      expect(() => authorizeV3Token(db, seal, parts, now + 3)).toThrow();
    } finally {
      spy.mockRestore();
    }
    const combined = lines.join("\n");
    for (const canary of [
      CANARY_DEVICE,
      CANARY_SESSION,
      CANARY_AGENT,
      CANARY_HARNESS,
      issued.token,
      sha256Hex(CANARY_DEVICE),
      sha256Hex(CANARY_SESSION),
      sha256Hex(CANARY_AGENT),
      sha256Hex(CANARY_HARNESS),
      sha256Hex("laptop"),
      sha256Hex("claude"),
      sha256Hex("codex"),
      sha256Hex("fixture"),
    ])
      expect(combined).not.toContain(canary);
    const expectedHolder = pseudonymizeTokenAudit(
      {
        device: CANARY_DEVICE,
        session: CANARY_SESSION,
        agent: CANARY_AGENT,
        harness: CANARY_HARNESS,
        expiresAt: new Date(now + 60_000).toISOString(),
      },
      seal.keys[0].bytes,
    );
    expect(
      lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    ).toEqual([
      { auth: "granted", ...expectedHolder },
      { auth: "refused", code: "AUTH_REVOKED", ...expectedHolder },
    ]);
  } finally {
    close();
  }
}, 10_000);

test("writeAgentAudit hashes custom MCP tool names while preserving allowlisted actions and unknown", async () => {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    await writeAgentAudit("mcp", CANARY_CUSTOM_TOOL, "allowed", {
      id: CANARY_AGENT,
      taskId: CANARY_SESSION,
    });
    await writeAgentAudit("mcp", "issue_list", "allowed", {
      id: CANARY_AGENT,
    });
    await writeAgentAudit("mcp", "unknown", "denied", {
      id: CANARY_AGENT,
    });
    await writeAgentAudit("admin", `unexpected_${CANARY_SECRET}`, "denied", {
      id: CANARY_AGENT,
    });
  } finally {
    spy.mockRestore();
  }
  const combined = lines.join("\n");
  for (const canary of [
    CANARY_CUSTOM_TOOL,
    CANARY_AGENT,
    CANARY_SESSION,
    CANARY_SECRET,
  ])
    expect(combined).not.toContain(canary);
  const parsed = lines.map(
    (line) => JSON.parse(line) as Record<string, unknown>,
  );
  expect(parsed[0]).toMatchObject({
    audit: "agent-session",
    source: "mcp",
    action: "custom",
    actionHash: sha256Hex(CANARY_CUSTOM_TOOL),
    decision: "allowed",
    agentHash: sha256Hex(CANARY_AGENT),
    taskHash: sha256Hex(CANARY_SESSION),
  });
  expect(parsed[1]).toMatchObject({
    source: "mcp",
    action: "issue_list",
    decision: "allowed",
  });
  expect(parsed[1]).not.toHaveProperty("actionHash");
  expect(parsed[2]).toMatchObject({
    source: "mcp",
    action: "unknown",
    decision: "denied",
  });
  expect(parsed[3]).toMatchObject({
    source: "admin",
    action: "custom",
    actionHash: sha256Hex(`unexpected_${CANARY_SECRET}`),
    decision: "denied",
  });
}, 10_000);

test("Project DO catches unexpected errors and logs scrubbed JSON without canary prose", async () => {
  const boom = new Error(`Exploded on ${CANARY_SECRET}`);
  const project = new Project(
    {
      id: { toString: () => "do-scrub-err" },
      storage: {
        get: () => Promise.reject(boom),
        put: () => Promise.reject(boom),
        delete: () => Promise.reject(boom),
        getAlarm: () => Promise.resolve(null),
        setAlarm: () => Promise.resolve(),
        sql: {
          exec: () => {
            throw boom;
          },
        },
      },
    } as never,
    {},
  );
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    const response = await project.fetch(
      new Request("https://project.internal/p/a/status", { method: "GET" }),
    );
    expect(response.status).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain(CANARY_SECRET);
  expect(JSON.parse(lines[0]!)).toEqual({
    event: "project.internal_error",
    errorName: "Error",
  });
}, 10_000);

test("Project DO keys projectHash on unexpected errors with an audit key and omits it without changing the 500 when reading the key throws", async () => {
  const boom = new Error(`Exploded on ${CANARY_SECRET}`);
  const failingState = () =>
    ({
      id: { toString: () => "do-scrub-keyed-err" },
      storage: {
        get: () => Promise.reject(boom),
        put: () => Promise.reject(boom),
        delete: () => Promise.reject(boom),
        getAlarm: () => Promise.resolve(null),
        setAlarm: () => Promise.resolve(),
        sql: {
          exec: () => {
            throw boom;
          },
        },
      },
    }) as never;
  const encodedKey = TEST_AUDIT_KEY.toString("base64url");
  const keyedProject = new Project(failingState(), {
    V3_SEAL_KEY: encodedKey,
  });
  const throwingEnv: Record<string, unknown> = {};
  Object.defineProperty(throwingEnv, "V3_SEAL_KEY", {
    get() {
      throw new Error(`Key lookup failed ${CANARY_SECRET}`);
    },
  });
  const brokenKeyProject = new Project(failingState(), throwingEnv);
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    const keyedResponse = await keyedProject.fetch(
      new Request(`https://project.internal/p/${CANARY_PROJECT}/status`, {
        method: "GET",
      }),
    );
    expect(keyedResponse.status).toBe(500);
    const brokenKeyResponse = await brokenKeyProject.fetch(
      new Request(`https://project.internal/p/${CANARY_PROJECT}/status`, {
        method: "GET",
      }),
    );
    expect(brokenKeyResponse.status).toBe(500);
  } finally {
    spy.mockRestore();
  }
  expect(lines).toHaveLength(2);
  const combined = lines.join("\n");
  for (const canary of [
    CANARY_SECRET,
    CANARY_PROJECT,
    sha256Hex(CANARY_PROJECT),
    encodedKey,
    TEST_AUDIT_KEY.toString("hex"),
  ])
    expect(combined).not.toContain(canary);
  expect(JSON.parse(lines[0]!)).toEqual({
    event: "project.internal_error",
    errorName: "Error",
    projectHash: expectedProjectHash(CANARY_PROJECT, TEST_AUDIT_KEY),
  });
  expect(JSON.parse(lines[1]!)).toEqual({
    event: "project.internal_error",
    errorName: "Error",
  });
}, 10_000);

test("scrubServeSweepError hashes project id and omits error message text", () => {
  const payload = scrubServeSweepError(
    CANARY_PROJECT,
    new RangeError(`Sweep crashed on ${CANARY_SECRET}`),
  );
  const serialized = JSON.stringify(payload);
  expect(serialized).not.toContain(CANARY_PROJECT);
  expect(serialized).not.toContain(CANARY_SECRET);
  expect(payload).toEqual({
    event: "serve.sync_sweep_failed",
    projectHash: sha256Hex(CANARY_PROJECT),
    errorName: "RangeError",
  });
}, 10_000);
