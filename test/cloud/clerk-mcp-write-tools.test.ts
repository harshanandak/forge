import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { resolveIntent } from "../../cloud/src/mcp-idempotency.ts";
import { mcpCommandBody } from "../../cloud/src/mcp-project.ts";
import { approverOf } from "../../cloud/src/tokens.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;
const WRITE_TOOLS = [
  "issue_create",
  "issue_comment",
  "issue_claim",
  "issue_release",
  "issue_close",
  "issue_update",
] as const;

const rpc = (method: string, params?: unknown, id: number | null = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  });

const post = (
  project: string,
  token: string | undefined,
  body: string,
  headers: Record<string, string> = {},
): Request =>
  new Request(`${ORIGIN}/p/${project}/mcp`, {
    method: "POST",
    headers: {
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body,
  });

async function setupWorker() {
  const { pem, sign } = await rsaFixture();
  const objectCalls: { url: string; headers: Headers }[] = [];
  const objectBodies: string[] = [];
  const directoryCalls: string[] = [];
  const env = {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_V3_PROJECTS: "a,b",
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
            url: request.url,
            headers: new Headers(request.headers),
          });
          objectBodies.push(await request.clone().text());
          return Response.json({
            ok: true,
            op: "x",
            status: "OK",
            result: { id: "forge-1" },
            warnings: [],
          });
        },
      }),
    },
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          const url = new URL(request.url);
          directoryCalls.push(`${url.pathname}${url.search}`);
          return Promise.resolve(
            Response.json({ ok: true, value: { active: true } }),
          );
        },
      }),
    },
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const call = (request: Request) => worker.fetch(request, env);
  const token = (project: string, sub = "user_member") =>
    sign({ aud: `${ORIGIN}/p/${project}/mcp`, sub });
  return { call, token, objectCalls, objectBodies, directoryCalls };
}

test("tools/list shows the six write tools with input schemas", async () => {
  const f = await setupWorker();
  const response = await f.call(
    post("a", await f.token("a"), rpc("tools/list")),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: {
      tools: {
        name: string;
        inputSchema: { properties: Record<string, unknown> };
        annotations: { readOnlyHint: boolean };
      }[];
    };
  };
  const byName = new Map(
    body.result.tools.map((tool) => [tool.name, tool] as const),
  );
  for (const name of WRITE_TOOLS) {
    const tool = byName.get(name)!;
    expect(tool).toBeDefined();
    expect(tool.annotations.readOnlyHint).toBe(false);
    expect(Object.keys(tool.inputSchema.properties).length).toBeGreaterThan(0);
  }
  expect(
    Object.keys(byName.get("issue_create")!.inputSchema.properties),
  ).toContain("title");
  expect(
    Object.keys(byName.get("issue_comment")!.inputSchema.properties),
  ).toEqual(["id", "body", "intent_id", "snapshot_rev"]);
  expect(
    Object.keys(byName.get("issue_claim")!.inputSchema.properties),
  ).toEqual(["id", "ttlSeconds", "intent_id", "snapshot_rev"]);
  expect(
    Object.keys(byName.get("issue_release")!.inputSchema.properties),
  ).toEqual(["id", "leaseGeneration", "intent_id", "snapshot_rev"]);
  expect(
    Object.keys(byName.get("issue_close")!.inputSchema.properties),
  ).toEqual([
    "id",
    "reason",
    "withoutReceipt",
    "leaseGeneration",
    "intent_id",
    "snapshot_rev",
  ]);
  expect(
    Object.keys(byName.get("issue_update")!.inputSchema.properties),
  ).toEqual([
    "id",
    "expectRevision",
    "title",
    "body",
    "labels",
    "expectedFiles",
    "actualFiles",
    "filesAt",
    "intent_id",
    "snapshot_rev",
  ]);
  expect(byName.get("block_register")!.annotations.readOnlyHint).toBe(false);
  const blockRegisterProps = Object.keys(
    byName.get("block_register")!.inputSchema.properties,
  );
  for (const field of ["id", "version", "operations"])
    expect(blockRegisterProps).toContain(field);
  expect(
    body.result.tools
      .filter((tool) => tool.annotations.readOnlyHint)
      .map((tool) => tool.name),
  ).toEqual([
    "issue_list",
    "issue_show",
    "issue_orient",
    "memory_search",
    "memory_show",
    "decision_list",
    "block_list",
    "block_show",
    "memory_list",
    "decision_show",
    "project_preflight",
  ]);
  expect(f.objectCalls).toHaveLength(1);
  expect(JSON.parse(f.objectBodies[0]!)).toMatchObject({
    op: "cloud.block-list",
  });
}, 30_000);

test("a token minted for project A cannot call a write tool on project B", async () => {
  const f = await setupWorker();
  const tokenA = await f.token("a");
  for (const name of WRITE_TOOLS) {
    const response = await f.call(
      post(
        "b",
        tokenA,
        rpc("tools/call", { name, arguments: { id: "forge-1", title: "x" } }),
      ),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      'error="invalid_token"',
    );
  }
  expect(f.objectCalls).toHaveLength(0);
  expect(f.directoryCalls).toHaveLength(0);
}, 30_000);

test("a write call replaces a forged owner header with the server-built identity", async () => {
  const f = await setupWorker();
  const token = await f.token("a");
  const response = await f.call(
    post(
      "a",
      token,
      rpc("tools/call", {
        name: "issue_claim",
        arguments: { id: "forge-1" },
      }),
      {
        "X-Forge-Owner": "oauth-owner:attacker",
        "X-Forge-Owner-Expires": "99999999999999",
        Authorization: `Bearer ${token}`,
        Cookie: "session=1",
      },
    ),
  );
  expect(response.status).toBe(200);
  expect(f.objectCalls).toHaveLength(1);
  const forwarded = f.objectCalls[0]!;
  expect(new URL(forwarded.url).pathname).toBe("/p/a/mcp");
  expect([...forwarded.headers.keys()].sort()).toEqual([
    "content-type",
    "x-forge-owner",
    "x-forge-owner-expires",
  ]);
  const owner = `oauth-owner:${await approverOf({ issuer: FRONTEND, subject: "user_member" })}`;
  expect(forwarded.headers.get("x-forge-owner")).toBe(owner);
  expect(Number(forwarded.headers.get("x-forge-owner-expires"))).toBeLessThan(
    Date.now() + 120_000,
  );
  const body = JSON.parse(f.objectBodies[0]!) as {
    op: string;
    input: unknown;
    context: { actor: { id: string }; session: { id: string } };
  };
  expect(body).toMatchObject({
    op: "issue.claim",
    input: { id: "forge-1" },
    context: {
      actor: { kind: "agent", id: owner },
      session: { id: owner },
    },
  });
  expect(f.objectBodies[0]).not.toContain(token);
  expect(f.objectBodies[0]).not.toContain("attacker");
}, 30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const firstOwner = "oauth-owner:first";
const secondOwner = "oauth-owner:second";

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

async function openProject() {
  const f = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    ADMIN_TOKEN: newKey(),
  });
  expect((await f.send(probe, {})).status).toBe(200);
  const device = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  const token = (device.body as { value: { token: string } }).value.token;
  const created = await f.send(
    "command",
    {
      op: "issue.create",
      requestId: "create-1",
      input: { title: "Seeded" },
      context: { actor: { kind: "agent", id: "fixture" } },
    },
    { authorization: `Bearer ${token}` },
  );
  expect(created.status).toBe(200);
  let sequence = 0;
  const mcp = (
    owner: string,
    op: string,
    input: object,
    requestId?: string,
  ) => {
    sequence += 1;
    return f.send(
      "mcp",
      JSON.parse(
        mcpCommandBody(op, input, owner, requestId ?? `mcp-write-${sequence}`),
      ) as object,
      {
        "X-Forge-Owner": owner,
        "X-Forge-Owner-Expires": String(time + 60_000),
      },
    );
  };
  return { f, token, mcp };
}

test("MCP issue create and comment land in the project", async () => {
  const { f, token, mcp } = await openProject();
  const created = await mcp(firstOwner, "issue.create", {
    title: "Via MCP",
  });
  expect(created.status).toBe(200);
  expect((created.body as { result: { title: string } }).result.title).toBe(
    "Via MCP",
  );
  const listed = await mcp(firstOwner, "issue.list", {});
  expect(listed.status).toBe(200);
  const titles = (
    listed.body as { result: { items: { title: string }[] } }
  ).result.items.map((item) => item.title);
  expect([...titles].sort()).toEqual(["Seeded", "Via MCP"]);
  const commented = await mcp(firstOwner, "issue.comment", {
    id: "forge-1",
    body: "MCP note",
  });
  expect(commented.status).toBe(200);
  const comments = await f.send(
    "command",
    {
      op: "issue.comments",
      requestId: "comments-1",
      input: { id: "forge-1" },
      context: { actor: { kind: "agent", id: "fixture" } },
    },
    { authorization: `Bearer ${token}` },
  );
  expect(comments.status).toBe(200);
  const records = (
    comments.body as { result: { records: { value: { body: string } }[] } }
  ).result.records;
  expect(records.map((record) => record.value.body)).toEqual(["MCP note"]);
}, 30_000);

test("MCP claim refuses a second claimer and a non-holder release", async () => {
  const { mcp } = await openProject();
  const claimed = await mcp(firstOwner, "issue.claim", { id: "forge-1" });
  expect(claimed.status).toBe(200);
  expect((claimed.body as { result: unknown }).result).toEqual({
    id: "forge-1",
    generation: 1,
    expiresAt: new Date(time + 3_600_000).toISOString(),
  });
  const secondClaim = await mcp(secondOwner, "issue.claim", {
    id: "forge-1",
  });
  expect(secondClaim.status).toBeGreaterThanOrEqual(400);
  expect((secondClaim.body as { error: { code: string } }).error.code).toBe(
    "LEASE_HELD",
  );
  const foreignRelease = await mcp(secondOwner, "issue.release", {
    id: "forge-1",
    leaseGeneration: 1,
  });
  expect(foreignRelease.status).toBeGreaterThanOrEqual(400);
  expect((foreignRelease.body as { error: { code: string } }).error.code).toBe(
    "LEASE_NOT_HELD",
  );
  const released = await mcp(firstOwner, "issue.release", {
    id: "forge-1",
    leaseGeneration: 1,
  });
  expect(released.status).toBe(200);
  const reclaimed = await mcp(secondOwner, "issue.claim", {
    id: "forge-1",
  });
  expect(reclaimed.status).toBe(200);
  expect(
    (reclaimed.body as { result: { generation: number } }).result.generation,
  ).toBe(2);
}, 30_000);

async function callWrite(
  f: Awaited<ReturnType<typeof setupWorker>>,
  args: Record<string, unknown>,
) {
  const response = await f.call(
    post(
      "a",
      await f.token("a"),
      rpc("tools/call", { name: "issue_create", arguments: args }),
    ),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
}

test("a write with intent_id forwards a keyed request id and no intent_id field", async () => {
  const f = await setupWorker();
  await callWrite(f, { title: "T", intent_id: "retry-1" });
  await callWrite(f, { title: "T", intent_id: "retry-1" });
  const keyed = await resolveIntent("a", "issue.create", {
    title: "T",
    intent_id: "retry-1",
  });
  if (keyed.kind !== "keyed") throw new Error("expected a keyed intent");
  const bodies = f.objectBodies.map(
    (text) => JSON.parse(text) as { requestId: string; input: unknown },
  );
  expect(bodies.map((body) => body.requestId)).toEqual([
    keyed.requestId,
    keyed.requestId,
  ]);
  expect(bodies[0]!.input).toEqual({ title: "T" });
}, 30_000);

test("a write without intent_id keeps a fresh request id per call", async () => {
  const f = await setupWorker();
  await callWrite(f, { title: "T" });
  await callWrite(f, { title: "T" });
  const bodies = f.objectBodies.map(
    (text) => JSON.parse(text) as { requestId: string; input: unknown },
  );
  expect(bodies[0]!.requestId).toMatch(/^mcp-[0-9a-f-]{36}$/);
  expect(bodies[0]!.requestId).not.toBe(bodies[1]!.requestId);
  expect(bodies[0]!.input).toEqual({ title: "T" });
}, 30_000);

test("an invalid intent_id is refused before reaching the project", async () => {
  const f = await setupWorker();
  const answer = await callWrite(f, { title: "T", intent_id: "has space" });
  expect(answer.result.isError).toBe(true);
  expect(answer.result.content[0]!.text).toContain("INPUT_INVALID");
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("an identical retry replays the first write and a changed payload is refused", async () => {
  const { mcp } = await openProject();
  const intent = async (input: Record<string, unknown>) => {
    const keyed = await resolveIntent("a", "issue.create", {
      ...input,
      intent_id: "once",
    });
    if (keyed.kind !== "keyed") throw new Error("expected a keyed intent");
    return keyed;
  };
  const first = await intent({ title: "Once" });
  const created = await mcp(
    firstOwner,
    "issue.create",
    first.input,
    first.requestId,
  );
  expect(created.status).toBe(200);
  const retried = await mcp(
    firstOwner,
    "issue.create",
    first.input,
    first.requestId,
  );
  expect(retried.status).toBe(200);
  expect((retried.body as { result: unknown }).result).toEqual(
    (created.body as { result: unknown }).result,
  );
  const changed = await intent({ title: "Different" });
  const refused = await mcp(
    firstOwner,
    "issue.create",
    changed.input,
    changed.requestId,
  );
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect((refused.body as { error: { code: string } }).error.code).toBe(
    "INPUT_CONFLICT",
  );
  const listed = await mcp(firstOwner, "issue.list", {});
  const titles = (
    listed.body as { result: { items: { title: string }[] } }
  ).result.items.map((item) => item.title);
  expect([...titles].sort()).toEqual(["Once", "Seeded"]);
}, 30_000);
