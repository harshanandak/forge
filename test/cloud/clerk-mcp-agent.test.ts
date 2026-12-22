import { timingSafeEqual } from "node:crypto";
import { expect, spyOn, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { composeAuth } from "../../cloud/src/auth/compose.ts";
import { sha256 } from "../../cloud/src/tokens.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { createOidcVerifier } from "../../src/adapters/oidc/index.ts";
import { jwtFixture } from "../adapters/clerk/jwt-fixture.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;
const AGENT = "agt_test_agent";
const TASK = "task_test_agent";

const rpc = (method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

const post = (
  project: string,
  token: string,
  body: string,
  headers: Record<string, string> = {},
): Request =>
  new Request(`${ORIGIN}/p/${project}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, ...headers },
    body,
  });

function watchAudit() {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((value: unknown) => {
    lines.push(String(value));
  });
  return {
    rows: () =>
      lines.flatMap((line) => {
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          return row.audit === "agent-session" ? [row] : [];
        } catch {
          return [];
        }
      }),
    restore: () => spy.mockRestore(),
  };
}

async function setupMcp() {
  const { pem, sign } = await rsaFixture();
  const objectCalls: { headers: Headers; body: string }[] = [];
  const seenAgentHeaders: {
    agt: string | null;
    agent: string | null;
    forgeAgt: string | null;
  }[] = [];
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    CLERK_PUBLISHABLE_KEY: publishableKey,
    CLERK_SECRET_KEY: "fixture-secret",
    CLERK_ISSUER: FRONTEND,
    CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
    FORGE_OWNER_SUBJECT: "user_owner",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (request: Request) => {
          objectCalls.push({
            headers: new Headers(request.headers),
            body: await request.text(),
          });
          return Response.json({
            ok: true,
            result: { issues: [] },
          });
        },
      }),
    },
  };
  const verified = createClerkMcpPort(publishableKey, "sk_test_x", {
    jwtKey: pem,
  });
  const port = {
    verify: (request: Request, resourceUrl: string) => {
      seenAgentHeaders.push({
        agt: request.headers.get("agt"),
        agent: request.headers.get("x-forge-agent"),
        forgeAgt: request.headers.get("x-forge-agt"),
      });
      return verified.verify(request, resourceUrl);
    },
  };
  const worker = createWorker(undefined, undefined, false, () => port);
  return {
    call: (request: Request) => worker.fetch(request, env),
    token: (claims: Record<string, unknown> = {}) =>
      sign({
        aud: `${ORIGIN}/p/a/mcp`,
        sub: "user_owner",
        ...claims,
      }),
    objectCalls,
    seenAgentHeaders,
  };
}

test("an agent session may call an allowlisted MCP tool with hash-only audit", async () => {
  const f = await setupMcp();
  const audit = watchAudit();
  try {
    const response = await f.call(
      post(
        "a",
        await f.token({ agt: { id: AGENT, tsk: TASK } }),
        rpc("tools/call", { name: "issue_list", arguments: {} }),
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result?: { isError?: boolean };
    };
    expect(body.result?.isError).toBe(false);
    expect(f.objectCalls).toHaveLength(1);
    const rows = audit.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "mcp",
      action: "issue_list",
      decision: "allowed",
      agentHash: await sha256(AGENT),
      taskHash: await sha256(TASK),
    });
    expect(JSON.stringify(rows[0])).not.toContain(AGENT);
    expect(JSON.stringify(rows[0])).not.toContain(TASK);
  } finally {
    audit.restore();
  }
}, 30_000);

test("an agent session is refused a non-allowlisted MCP tool with audit", async () => {
  const f = await setupMcp();
  const audit = watchAudit();
  try {
    const response = await f.call(
      post(
        "a",
        await f.token({ agt: { id: AGENT, tsk: TASK } }),
        rpc("tools/call", { name: "issue_renew", arguments: {} }),
      ),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: -32000 },
    });
    expect(f.objectCalls).toHaveLength(1);
    expect(JSON.parse(f.objectCalls[0]!.body)).toMatchObject({
      op: "cloud.block-list",
    });
    const rows = audit.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "mcp",
      action: "unknown",
      decision: "denied",
      agentHash: await sha256(AGENT),
      taskHash: await sha256(TASK),
    });
    expect(JSON.stringify(rows[0])).not.toContain("issue_renew");
    expect(JSON.stringify(rows[0])).not.toContain(AGENT);
    expect(JSON.stringify(rows[0])).not.toContain(TASK);
  } finally {
    audit.restore();
  }
}, 30_000);

test("an agent session audit hides unknown MCP tool names", async () => {
  const f = await setupMcp();
  const audit = watchAudit();
  try {
    const unknown = `not_a_tool_${AGENT}_${TASK}`;
    const response = await f.call(
      post(
        "a",
        await f.token({ agt: { id: AGENT, tsk: TASK } }),
        rpc("tools/call", { name: unknown, arguments: {} }),
      ),
    );
    expect(response.status).toBe(403);
    expect(f.objectCalls).toHaveLength(1);
    expect(JSON.parse(f.objectCalls[0]!.body)).toMatchObject({
      op: "cloud.block-list",
    });
    const rows = audit.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "mcp",
      action: "unknown",
      decision: "denied",
      agentHash: await sha256(AGENT),
      taskHash: await sha256(TASK),
    });
    expect(JSON.stringify(rows[0])).not.toContain(unknown);
    expect(JSON.stringify(rows[0])).not.toContain(AGENT);
    expect(JSON.stringify(rows[0])).not.toContain(TASK);
  } finally {
    audit.restore();
  }
}, 30_000);

test("forged agent headers are stripped and a normal user is unaffected", async () => {
  const f = await setupMcp();
  const audit = watchAudit();
  try {
    const forged = {
      agt: JSON.stringify({ id: AGENT, tsk: TASK }),
      "x-forge-agent": AGENT,
      "x-forge-agt": AGENT,
    };
    const response = await f.call(
      post(
        "a",
        await f.token(),
        rpc("tools/call", { name: "issue_list", arguments: {} }),
        forged,
      ),
    );
    expect(response.status).toBe(200);
    expect(f.objectCalls).toHaveLength(1);
    const unknown = await f.call(
      post(
        "a",
        await f.token(),
        rpc("tools/call", { name: "issue_renew", arguments: {} }),
        forged,
      ),
    );
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toMatchObject({
      error: { message: "Unknown tool or invalid arguments" },
    });
    expect(f.seenAgentHeaders).toEqual([
      { agt: null, agent: null, forgeAgt: null },
      { agt: null, agent: null, forgeAgt: null },
    ]);
    expect(audit.rows()).toHaveLength(0);
  } finally {
    audit.restore();
  }
}, 30_000);

async function setupAdmin() {
  const resource = "https://api.example/a";
  const now = 1_800_000_000_000;
  const seconds = Math.floor(now / 1000);
  const signer = (claims: Record<string, unknown>) =>
    jwtFixture(FRONTEND, resource, {
      claims: {
        sub: "user_owner",
        auth_time: seconds - 1,
        exp: seconds + 600,
        ...claims,
      },
    });
  const agent = await signer({ agt: { id: AGENT, tsk: TASK } });
  const normal = await signer({});
  const verifier = createOidcVerifier(
    {
      issuer: FRONTEND,
      audience: resource,
      algorithms: ["RS256"],
      jwksUrl: `${FRONTEND}/.well-known/jwks.json`,
      cacheTtlMs: 300_000,
      refreshIntervalMs: 1,
      fetchTimeoutMs: 1_000,
    },
    {
      get: () => Promise.resolve(JSON.stringify({ keys: [agent.jwk] })),
    },
    { now: () => now },
  );
  const auth = composeAuth(
    {
      verify: async (token, expected) => {
        const result = await verifier.verify(token, expected, now);
        return result.ok ? result.identity : null;
      },
    },
    resource,
  );
  const projectCalls: string[] = [];
  const env = {
    ADMIN_TOKEN: "fixture-admin",
    FORGE_CLOUD_PROJECT: "a",
    PROJECTS: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          projectCalls.push(request.url);
          return Promise.resolve(Response.json({ ok: true, value: {} }));
        },
      }),
    },
  };
  return {
    agent: agent.proof,
    normal: normal.proof,
    projectCalls,
    worker: createWorker(auth, () =>
      Promise.resolve(Response.json({ forwarded: true })),
    ),
    env,
  };
}

test("an agent OAuth identity is denied on an admin route with hash-only audit", async () => {
  const f = await setupAdmin();
  const audit = watchAudit();
  try {
    const response = await f.worker.fetch(
      new Request(`${ORIGIN}/p/a/status`, {
        headers: { Authorization: `Bearer ${f.agent}` },
      }),
      f.env,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "AUTH_FORBIDDEN" },
    });
    expect(f.projectCalls).toHaveLength(0);
    const rows = audit.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "admin",
      action: "status",
      decision: "denied",
      agentHash: await sha256(AGENT),
      taskHash: await sha256(TASK),
    });
    expect(JSON.stringify(rows[0])).not.toContain(AGENT);
    expect(JSON.stringify(rows[0])).not.toContain(TASK);
    const normal = await f.worker.fetch(
      new Request(`${ORIGIN}/p/a/status`, {
        headers: { Authorization: `Bearer ${f.normal}` },
      }),
      f.env,
    );
    expect(normal.status).toBe(401);
    expect(await normal.json()).toMatchObject({
      ok: false,
      error: { code: "AUTH_INVALID" },
    });
    expect(audit.rows()).toHaveLength(1);
  } finally {
    audit.restore();
  }
}, 30_000);
