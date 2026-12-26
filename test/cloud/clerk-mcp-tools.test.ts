import { expect, test } from "bun:test";
import manifestSchema from "../../src/blocks/work/schemas/ListItemsInput.json" with { type: "json" };
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import type { MemberRole } from "../../cloud/src/auth/directory.ts";
import { MCP_TOOLS, PROJECT_PREFLIGHT_TOOL } from "../../cloud/src/mcp-read.ts";
import { BLOCK_TOOLS } from "../../cloud/src/mcp-blocks.ts";
import { FEEDBACK_TOOL } from "../../cloud/src/mcp-feedback.ts";
import { MEMORY_TOOLS } from "../../cloud/src/mcp-memory.ts";
import { mcpRpc } from "../../cloud/src/mcp-rpc.ts";
import { mcpToolName } from "../../src/contract/naming.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { approverOf } from "../../cloud/src/tokens.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;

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

const ok = (result: unknown): Response =>
  Response.json({ ok: true, op: "x", status: "OK", result, warnings: [] });

async function setup(
  options: {
    members?: string[];
    roles?: Readonly<Record<string, MemberRole>>;
    object?: (request: Request) => Response;
    directoryDown?: boolean;
    env?: Record<string, unknown>;
  } = {},
) {
  const { pem, sign } = await rsaFixture();
  const objectCalls: { url: string; headers: Headers }[] = [];
  const objectBodies: string[] = [];
  const directoryCalls: string[] = [];
  const members = new Set(options.members ?? ["user_member"]);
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
          return (
            options.object ?? (() => ok({ items: [], truncated: false }))
          )(request);
        },
      }),
    },
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          const url = new URL(request.url);
          directoryCalls.push(`${url.pathname}${url.search}`);
          if (options.directoryDown) return Promise.reject(new Error("down"));
          const subject = url.searchParams.get("subject") ?? "";
          const active = members.has(subject);
          const role = options.roles?.[subject];
          return Promise.resolve(
            Response.json({
              ok: true,
              value: {
                active,
                ...(active && role !== undefined ? { role } : {}),
              },
            }),
          );
        },
      }),
    },
    ...options.env,
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const call = (request: Request) => worker.fetch(request, env);
  const token = (project: string, sub = "user_member") =>
    sign({ aud: `${ORIGIN}/p/${project}/mcp`, sub });
  return {
    call,
    token,
    sign,
    members,
    objectCalls,
    objectBodies,
    directoryCalls,
  };
}

const LIST = rpc("tools/call", { name: "issue_list", arguments: {} });

test("an audience minted for one project is refused on another with no object call", async () => {
  const f = await setup();
  const response = await f.call(post("b", await f.token("a"), LIST));
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/p/b/mcp", error="invalid_token"`,
  );
  expect(f.objectCalls).toHaveLength(0);
  expect(f.directoryCalls).toHaveLength(0);
}, 30_000);

test("a session token is refused with no object call", async () => {
  const f = await setup();
  const session = await f.sign({ aud: `${ORIGIN}/p/a/mcp` }, "JWT");
  const response = await f.call(post("a", session, LIST));
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate")).toContain(
    'error="invalid_token"',
  );
  expect(f.objectCalls).toHaveLength(0);
  expect(f.directoryCalls).toHaveLength(0);
}, 30_000);

test("a token without an audience is refused with no object call", async () => {
  const f = await setup();
  const response = await f.call(
    post("a", await f.sign({ sub: "user_member" }), LIST),
  );
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate")).toContain(
    'error="invalid_token"',
  );
  expect(f.objectCalls).toHaveLength(0);
  expect(f.directoryCalls).toHaveLength(0);
}, 30_000);

test("a member removed between two calls is refused with a 403 on the next", async () => {
  const f = await setup();
  const token = await f.token("a");
  const first = await f.call(post("a", token, LIST));
  expect(first.status).toBe(200);
  expect(f.objectCalls).toHaveLength(1);
  f.members.delete("user_member");
  const second = await f.call(post("a", token, LIST));
  expect(second.status).toBe(403);
  expect(second.headers.get("WWW-Authenticate")).toBeNull();
  expect(await second.json()).toEqual({ error: "forbidden" });
  expect(f.objectCalls).toHaveLength(1);
  expect(f.directoryCalls).toHaveLength(2);
}, 30_000);

test("a non-member never reaches an object and the owner needs no directory row", async () => {
  const f = await setup({ members: [] });
  const stranger = await f.call(post("a", await f.token("a"), LIST));
  expect(stranger.status).toBe(403);
  expect(f.objectCalls).toHaveLength(0);
  const owner = await f.call(post("a", await f.token("a", "user_owner"), LIST));
  expect(owner.status).toBe(200);
  expect(f.objectCalls).toHaveLength(1);
  expect(f.directoryCalls).toHaveLength(1);
}, 30_000);

test("the object sees no client credentials and a server-built owner identity", async () => {
  const f = await setup();
  const token = await f.token("a");
  const response = await f.call(
    post(
      "a",
      token,
      rpc("tools/call", {
        name: "issue_show",
        arguments: { id: "forge-1" },
      }),
      {
        "X-Forge-Owner": "oauth-owner:attacker",
        "X-Forge-Owner-Expires": "99999999999999",
        "X-Forge-Owner-Extra": "x",
        Cookie: "session=1",
      },
    ),
  );
  expect(response.status).toBe(200);
  expect(f.objectCalls).toHaveLength(1);
  const forwarded = f.objectCalls[0]!;
  const names = [...forwarded.headers.keys()].sort();
  expect(names).toEqual([
    "content-type",
    "x-forge-owner",
    "x-forge-owner-expires",
  ]);
  const owner = `oauth-owner:${await approverOf({ issuer: FRONTEND, subject: "user_member" })}`;
  expect(forwarded.headers.get("x-forge-owner")).toBe(owner);
  expect(Number(forwarded.headers.get("x-forge-owner-expires"))).toBeLessThan(
    Date.now() + 120_000,
  );
  expect(new URL(forwarded.url).pathname).toBe("/p/a/mcp");
  expect(f.objectBodies[0]).not.toContain(token);
  expect(JSON.parse(f.objectBodies[0]!)).toMatchObject({
    op: "issue.show",
    input: { id: "forge-1" },
    context: { actor: { kind: "agent", id: owner } },
  });
}, 30_000);

test("the tool list is the nine MCP issue tools, the memory and block tools plus submit_feedback", async () => {
  const f = await setup();
  const response = await f.call(
    post("a", await f.token("a"), rpc("tools/list")),
  );
  const body = (await response.json()) as {
    result: {
      tools: {
        name: string;
        inputSchema: { properties: Record<string, unknown> };
        annotations: {
          readOnlyHint: boolean;
          destructiveHint: boolean;
          idempotentHint: boolean;
        };
      }[];
    };
  };
  expect(body.result.tools.map((tool) => tool.name)).toEqual([
    mcpToolName("issue.list")!,
    mcpToolName("issue.show")!,
    mcpToolName("issue.orient")!,
    mcpToolName("issue.create")!,
    mcpToolName("issue.comment")!,
    mcpToolName("issue.claim")!,
    mcpToolName("issue.release")!,
    mcpToolName("issue.close")!,
    mcpToolName("issue.update")!,
    "memory_add",
    "memory_search",
    "memory_show",
    "memory_propose-forget",
    "decision_propose",
    "decision_list",
    "block_register",
    "block_list",
    "block_show",
    "memory_list",
    "decision_show",
    "head_write",
    "orient_and_claim",
    "project_preflight",
    "submit_feedback",
  ]);
  expect(body.result.tools.map((tool) => tool.name)).toEqual([
    "issue_list",
    "issue_show",
    "issue_orient",
    "issue_create",
    "issue_comment",
    "issue_claim",
    "issue_release",
    "issue_close",
    "issue_update",
    "memory_add",
    "memory_search",
    "memory_show",
    "memory_propose-forget",
    "decision_propose",
    "decision_list",
    "block_register",
    "block_list",
    "block_show",
    "memory_list",
    "decision_show",
    "head_write",
    "orient_and_claim",
    "project_preflight",
    "submit_feedback",
  ]);
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  };
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  };
  const idempotentWrite = { ...write, idempotentHint: true };
  expect(body.result.tools.map((tool) => tool.annotations)).toEqual([
    read,
    read,
    read,
    write,
    write,
    write,
    idempotentWrite,
    write,
    idempotentWrite,
    write,
    read,
    read,
    idempotentWrite,
    write,
    read,
    idempotentWrite,
    read,
    read,
    read,
    read,
    write,
    write,
    read,
    write,
  ]);
  expect(Object.keys(body.result.tools[0]!.inputSchema.properties)).toEqual([
    ...Object.keys(manifestSchema.properties).filter(
      (name) => name !== "label",
    ),
    "order",
    "after",
  ]);
  expect(
    body.result.tools.every(
      (tool) =>
        typeof tool.inputSchema === "object" &&
        tool.inputSchema !== null &&
        typeof tool.inputSchema.properties === "object",
    ),
  ).toBe(true);
  expect(MCP_TOOLS.map((tool) => tool.op)).toEqual([
    "issue.list",
    "issue.show",
    "issue.orient",
    "issue.create",
    "issue.comment",
    "issue.claim",
    "issue.release",
    "issue.close",
    "issue.update",
  ]);
  expect(f.objectCalls).toHaveLength(1);
  expect(JSON.parse(f.objectBodies[0]!)).toMatchObject({
    op: "cloud.block-list",
  });
}, 30_000);

test("a viewer sees exactly the metadata-marked read-only tools", async () => {
  const f = await setup({
    members: ["user_viewer"],
    roles: { user_viewer: "viewer" },
  });
  const response = await f.call(
    post("a", await f.token("a", "user_viewer"), rpc("tools/list")),
  );
  const body = (await response.json()) as {
    result: { tools: { name: string }[] };
  };
  const catalog = [
    ...MCP_TOOLS,
    ...MEMORY_TOOLS,
    ...BLOCK_TOOLS,
    PROJECT_PREFLIGHT_TOOL,
    FEEDBACK_TOOL,
  ];
  const readOnly = catalog
    .filter((tool) => tool.annotations.readOnlyHint)
    .map((tool) => tool.name)
    .sort();
  const writes = catalog
    .filter((tool) => !tool.annotations.readOnlyHint)
    .map((tool) => tool.name);
  expect(writes.length).toBeGreaterThan(0);
  expect(body.result.tools.map((tool) => tool.name).sort()).toEqual(readOnly);
  for (const name of writes)
    expect(body.result.tools.map((tool) => tool.name)).not.toContain(name);
}, 30_000);

test("a viewer write call is AUTH_FORBIDDEN before any object write", async () => {
  const f = await setup({
    members: ["user_viewer"],
    roles: { user_viewer: "viewer" },
  });
  const token = await f.token("a", "user_viewer");
  const denied = await f.call(
    post(
      "a",
      token,
      rpc("tools/call", {
        name: "issue_create",
        arguments: { title: "viewer write" },
      }),
    ),
  );
  const body = (await denied.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(denied.status).toBe(200);
  expect(body.result.isError).toBe(true);
  expect(body.result.content[0]?.text).toBe(
    "AUTH_FORBIDDEN: Viewer role is read-only",
  );
  expect(f.objectCalls).toHaveLength(0);
  const allowed = await f.call(post("a", token, LIST));
  expect(allowed.status).toBe(200);
  expect(f.objectCalls).toHaveLength(1);
  expect(JSON.parse(f.objectBodies[0]!)).toMatchObject({ op: "issue.list" });
}, 30_000);

test("a tool outside the MCP tools is unknown and only the registry lookup is called", async () => {
  const f = await setup();
  for (const name of ["issue_renew", "issue_link"]) {
    const response = await f.call(
      post(
        "a",
        await f.token("a"),
        rpc("tools/call", { name, arguments: { title: "x" } }),
      ),
    );
    const body = (await response.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32602);
  }
  expect(f.objectCalls).toHaveLength(2);
  for (const body of f.objectBodies)
    expect(JSON.parse(body)).toMatchObject({ op: "cloud.block-list" });
}, 30_000);

test("a tool result carries the command result, and a refusal is a tool error", async () => {
  const good = await setup({
    object: () => ok({ items: [{ id: "forge-1" }], truncated: false }),
  });
  const reply = (await (
    await good.call(post("a", await good.token("a"), LIST))
  ).json()) as { result: { isError: boolean; structuredContent: unknown } };
  expect(reply.result.isError).toBe(false);
  expect(reply.result.structuredContent).toEqual({
    items: [{ id: "forge-1" }],
    truncated: false,
  });
  const refused = await setup({
    object: () =>
      Response.json(
        {
          ok: false,
          status: "FAIL",
          error: { code: "INPUT_INVALID", message: "bad", retry: "never" },
          warnings: [],
        },
        { status: 400 },
      ),
  });
  const failed = (await (
    await refused.call(post("a", await refused.token("a"), LIST))
  ).json()) as { result: { isError: boolean; content: { text: string }[] } };
  expect(failed.result.isError).toBe(true);
  expect(failed.result.content[0]!.text).toBe("INPUT_INVALID: bad");
}, 30_000);

test("an unadmitted project is refused before any object or directory call", async () => {
  const f = await setup({ env: { FORGE_V3_PROJECTS: "a" } });
  const response = await f.call(post("b", await f.token("b"), LIST));
  expect(response.status).toBe(404);
  expect(f.objectCalls).toHaveLength(0);
  expect(f.directoryCalls).toHaveLength(0);
}, 30_000);

test("a directory outage is a 500 server_error without a challenge and no object call", async () => {
  const f = await setup({ directoryDown: true });
  const response = await f.call(post("a", await f.token("a"), LIST));
  expect(response.status).toBe(500);
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expect(await response.json()).toEqual({ error: "server_error" });
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("GET and DELETE are 405 and a notification is accepted without an object call", async () => {
  const f = await setup();
  for (const method of ["GET", "DELETE"])
    expect(
      (await f.call(new Request(`${ORIGIN}/p/a/mcp`, { method }))).status,
    ).toBe(405);
  const notified = await f.call(
    post(
      "a",
      await f.token("a"),
      rpc("notifications/initialized", undefined, null),
    ),
  );
  expect(notified.status).toBe(202);
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("hosted initialize returns instructions matched to pinned, viewer and unified surfaces", async () => {
  const f = await setup({
    members: ["user_member", "user_viewer"],
    roles: { user_member: "member", user_viewer: "viewer" },
  });
  const initBody = rpc("initialize", { protocolVersion: "2025-11-25" });

  const pinned = (await (
    await f.call(post("a", await f.token("a", "user_member"), initBody))
  ).json()) as { result: { instructions?: string } };
  expect(pinned.result.instructions).toContain("issue_orient {id}");
  expect(pinned.result.instructions).toContain("prompts/get orient {issue}");
  expect(pinned.result.instructions).not.toContain("prompts/get forge");
  expect(pinned.result.instructions).toContain("orient_and_claim");
  expect(pinned.result.instructions).toContain("intent_id");
  expect(pinned.result.instructions).not.toContain("list_projects");
  expect(pinned.result.instructions).not.toContain("setup.route");

  const viewer = (await (
    await f.call(post("a", await f.token("a", "user_viewer"), initBody))
  ).json()) as { result: { instructions?: string } };
  expect(viewer.result.instructions).toContain("issue_orient {id}");
  expect(viewer.result.instructions).not.toContain("intent_id");
  expect(viewer.result.instructions).not.toContain("orient_and_claim");

  const unifiedToken = await f.sign({
    aud: `${ORIGIN}/mcp`,
    sub: "user_owner",
  });
  const unified = (await (
    await f.call(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${unifiedToken}` },
        body: initBody,
      }),
    )
  ).json()) as { result: { instructions?: string } };
  expect(unified.result.instructions).toContain("list_projects");
  expect(unified.result.instructions).toContain("pass project on every call");
  expect(unified.result.instructions).toContain(
    "prompts/get orient {project, issue}",
  );
  expect(unified.result.instructions).not.toContain(
    "prompts/get orient {issue}",
  );
  expect(unified.result.instructions).toContain("orient_and_claim");
  expect(unified.result.instructions).toContain("intent_id");

  const hidden = (await (
    await mcpRpc(
      new Request(`${ORIGIN}/p/a/mcp`, { method: "POST", body: initBody }),
      () => Promise.resolve(ok({})),
      {
        allows: (name) => name !== "issue_orient",
        called: () => undefined,
      },
      { tools: MCP_TOOLS },
    )
  ).json()) as { result: { instructions?: string } };
  expect(hidden.result.instructions).toContain("prompts/get forge");
  expect(hidden.result.instructions).not.toContain("prompts/get orient");
}, 30_000);

test("viewer refusal covers every hosted write tool and defaults unknown names to write", async () => {
  const { hostedMcpTools, writeTool } =
    await import("../../cloud/src/clerk-mcp.ts");
  const writes = [
    "issue_create",
    "issue_comment",
    "issue_claim",
    "issue_release",
    "issue_close",
    "issue_update",
    "memory_add",
    "memory_propose-forget",
    "decision_propose",
    "block_register",
    "head_write",
    "orient_and_claim",
    "submit_feedback",
  ];
  const f = await setup({
    members: ["user_viewer"],
    roles: { user_viewer: "viewer" },
  });
  const token = await f.token("a", "user_viewer");
  for (const surface of ["pinned", "unified"] as const) {
    const tools = hostedMcpTools(surface);
    expect(
      tools
        .filter((tool) => !tool.annotations.readOnlyHint)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([...writes].sort());
  }
  for (const name of writes) {
    const reply = await f.call(
      post("a", token, rpc("tools/call", { name, arguments: {} })),
    );
    const body = (await reply.json()) as {
      result: { content: { text: string }[] };
    };
    expect([name, body.result.content[0]?.text]).toEqual([
      name,
      "AUTH_FORBIDDEN: Viewer role is read-only",
    ]);
  }
  expect(f.objectCalls).toHaveLength(0);
  for (const surface of ["pinned", "unified"] as const) {
    const tools = hostedMcpTools(surface);
    expect(writeTool(tools, "unknown")).toBe(true);
    expect(writeTool([...tools], "unknown")).toBe(true);
  }
}, 30_000);
