import { timingSafeEqual } from "node:crypto";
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
    safeErrorLog("project.internal_error", error, {
      route: "command",
      project: CANARY_PROJECT,
    });
    safeErrorLog("project.internal_error", noisy);
    safeErrorLog("project.internal_error", failure);
  } finally {
    spy.mockRestore();
  }
  const combined = lines.join("\n");
  expect(combined).not.toContain(CANARY_SECRET);
  expect(combined).not.toContain(CANARY_PROJECT);
  expect(combined).not.toContain("secret.ts");
  expect(JSON.parse(lines[0]!)).toEqual({
    event: "project.internal_error",
    errorName: "TypeError",
    route: "command",
    projectHash: sha256Hex(CANARY_PROJECT),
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

test("v2 authorizeToken pseudonymizes device, session, agent and harness in granted and refused logs", async () => {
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
      authorizeToken(db, parts, now + 1);
      revokeToken(db, issued.id, now + 2);
      expect(() => authorizeToken(db, parts, now + 3)).toThrow();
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
    ])
      expect(combined).not.toContain(canary);
    const expectedHolder = pseudonymizeTokenAudit({
      device: CANARY_DEVICE,
      session: CANARY_SESSION,
      agent: CANARY_AGENT,
      harness: CANARY_HARNESS,
      expiresAt: new Date(now + 60_000).toISOString(),
    });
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

test("v3 authorizeV3Token pseudonymizes device, session, agent and harness in granted and refused logs", async () => {
  const { db, close } = memoryDb();
  try {
    const seal = sealOf(
      { V3_SEAL_KEY: Buffer.alloc(32, 7).toString("base64url") },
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
    ])
      expect(combined).not.toContain(canary);
    const expectedHolder = pseudonymizeTokenAudit({
      device: CANARY_DEVICE,
      session: CANARY_SESSION,
      agent: CANARY_AGENT,
      harness: CANARY_HARNESS,
      expiresAt: new Date(now + 60_000).toISOString(),
    });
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
