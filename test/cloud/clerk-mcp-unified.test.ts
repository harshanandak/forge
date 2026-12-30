import { hosted } from "../../cloud/src/hosted-registration.ts";
import { timingSafeEqual } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import type { MemberRole } from "../../cloud/src/auth/directory.ts";
import { isClerkMcpRoute } from "../../cloud/src/clerk-mcp.ts";
import { BLOCK_TOOLS } from "../../cloud/src/hosted-registration.ts";
import { FEEDBACK_TOOL } from "../../cloud/src/hosted-registration.ts";
import { MEMORY_TOOLS } from "../../cloud/src/hosted-registration.ts";
import { LIST_PROJECTS_TOOL, MCP_TOOLS } from "../../cloud/src/mcp-project.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";
import { guardFixture, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;
const AGENT = "agt_test_agent";
const TASK = "task_test_agent";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const rpc = (method: string, params?: unknown, id: number | null = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  });

const post = (token: string | undefined, body: string): Request =>
  new Request(RESOURCE, {
    method: "POST",
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
    body,
  });

const callTool = (name: string, args: unknown) =>
  rpc("tools/call", { name, arguments: args });

interface Reply {
  readonly result: {
    readonly isError: boolean;
    readonly structuredContent?: unknown;
    readonly content: readonly { readonly text: string }[];
  };
  readonly error?: { readonly code: number; readonly message: string };
}

const replyText = (reply: Reply): string => reply.result.content[0]?.text ?? "";

async function setup(
  options: {
    membership?: Readonly<Record<string, readonly string[]>>;
    roles?: Readonly<Record<string, Readonly<Record<string, MemberRole>>>>;
    directoryDown?: boolean;
    realProject?: boolean;
    env?: Record<string, unknown>;
  } = {},
) {
  const { pem, sign } = await rsaFixture();
  const objectCalls: string[] = [];
  const objectBodies: string[] = [];
  const bucketCalls: string[] = [];
  const directoryCalls: string[] = [];
  const membership = new Map(
    Object.entries(
      options.membership ?? { a: ["user_member"], b: ["user_member"] },
    ).map(([project, subjects]) => [project, new Set(subjects)] as const),
  );
  const backend =
    options.realProject === true
      ? guardFixture({
          FORGE_CLOUD_PROJECT: "a",
          FORGE_V3_PROJECTS: "a,b",
          FORGE_CLOUD_ID_PREFIX: "forge",
        })
      : undefined;
  if (backend !== undefined)
    expect((await backend.send(probe, {})).status).toBe(200);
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
          const url = new URL(request.url);
          if (url.pathname.endsWith("/feedback-bucket")) {
            bucketCalls.push(url.pathname.split("/")[2]!);
            return Response.json({ ok: true, value: { allowed: true } });
          }
          objectCalls.push(url.pathname);
          objectBodies.push(await request.clone().text());
          if (backend !== undefined) return backend.fetch(request);
          return Response.json({
            ok: true,
            op: "x",
            status: "OK",
            result: { items: [], truncated: false },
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
          directoryCalls.push(
            `${url.searchParams.get("project")}:${url.searchParams.get("subject")}`,
          );
          if (options.directoryDown) return Promise.reject(new Error("down"));
          const project = url.searchParams.get("project") ?? "";
          const subject = url.searchParams.get("subject") ?? "";
          const active = membership.get(project)?.has(subject) ?? false;
          const role = options.roles?.[project]?.[subject];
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
  const token = (sub = "user_member", claims: Record<string, unknown> = {}) =>
    sign({ aud: RESOURCE, sub, ...claims });
  const pinnedToken = (project: string, sub = "user_member") =>
    sign({ aud: `${ORIGIN}/p/${project}/mcp`, sub });
  return {
    call,
    token,
    pinnedToken,
    objectCalls,
    objectBodies,
    bucketCalls,
    directoryCalls,
    env,
  };
}

test("unified metadata is exact and challenges point at it", async () => {
  const f = await setup();
  for (const method of ["GET", "OPTIONS"]) {
    const response = await f.call(new Request(METADATA, { method }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [FRONTEND],
      bearer_methods_supported: ["header"],
    });
  }
  expect(isClerkMcpRoute(new Request(RESOURCE))).toBe(true);
  expect(isClerkMcpRoute(new Request(METADATA))).toBe(true);
  expect(
    isClerkMcpRoute(
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource`),
    ),
  ).toBe(false);
  const missing = await f.call(post(undefined, rpc("tools/list")));
  expect(missing.status).toBe(401);
  expect(missing.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${METADATA}"`,
  );
  const invalid = await f.call(post("not-a-token", rpc("tools/list")));
  expect(invalid.status).toBe(401);
  expect(invalid.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${METADATA}", error="invalid_token"`,
  );
  for (const method of ["GET", "DELETE"])
    expect((await f.call(new Request(RESOURCE, { method }))).status).toBe(405);
}, 30_000);

test("unified metadata is 404 without Clerk keys or admitted projects", async () => {
  const noKeys = await setup({
    env: { CLERK_PUBLISHABLE_KEY: undefined, CLERK_SECRET_KEY: undefined },
  });
  expect((await noKeys.call(new Request(METADATA))).status).toBe(404);
  const noProjects = await setup({
    env: { FORGE_V3_PROJECTS: "", FORGE_CLOUD_PROJECT: "bad!" },
  });
  expect((await noProjects.call(new Request(METADATA))).status).toBe(404);
}, 30_000);

test("unified tools/list adds list_projects and a project parameter to scoped tools", async () => {
  const f = await setup();
  const response = await f.call(post(await f.token(), rpc("tools/list")));
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: {
      tools: {
        name: string;
        inputSchema: {
          properties: Record<string, unknown>;
          required?: readonly string[];
        };
        annotations: {
          readOnlyHint: boolean;
          destructiveHint: boolean;
          idempotentHint: boolean;
        };
      }[];
    };
  };
  expect(body.result.tools.map((tool) => tool.name)).toEqual([
    "list_projects",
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
  expect(body.result.tools[0]!.inputSchema.properties).toEqual({});
  for (const tool of body.result.tools.slice(1)) {
    expect(tool.inputSchema.properties.project).toBeDefined();
    expect(tool.inputSchema.required ?? []).not.toContain("project");
  }
  const issueList = body.result.tools[1]!;
  expect(Object.keys(issueList.inputSchema.properties)).toContain("parent");
  expect(Object.keys(issueList.inputSchema.properties)).toContain("order");
  expect(Object.keys(issueList.inputSchema.properties)).toContain("after");
  expect(Object.keys(issueList.inputSchema.properties)).not.toContain("label");
  const byName = new Map(
    body.result.tools.map((tool) => [tool.name, tool] as const),
  );
  const typed = (name: string, field: string) =>
    byName.get(name)!.inputSchema.properties[field] as
      | { type?: string; enum?: readonly string[]; description?: string }
      | undefined;
  expect(typed("issue_show", "id")?.type).toBe("string");
  expect(typed("issue_show", "id")?.description).toBeDefined();
  expect(typed("issue_list", "status")?.enum).toEqual(["open", "closed"]);
  expect(typed("issue_list", "kind")?.type).toBe("string");
  expect(
    (
      byName.get("issue_create")!.inputSchema.properties.dependsOn as {
        items?: { type?: string };
      }
    ).items?.type,
  ).toBe("string");
  expect(typed("issue_claim", "ttlSeconds")?.type).toBe("integer");
  expect(
    Object.keys(byName.get("issue_close")!.inputSchema.properties),
  ).toEqual([
    "id",
    "reason",
    "withoutReceipt",
    "leaseGeneration",
    "intent_id",
    "snapshot_rev",
    "project",
  ]);
  expect(byName.get("issue_close")!.inputSchema.required).toEqual([
    "id",
    "withoutReceipt",
    "leaseGeneration",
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
    "project",
  ]);
  expect(JSON.stringify(body.result.tools)).not.toContain("$ref");
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("a unified viewer sees only metadata-marked read-only tools and cannot write", async () => {
  const f = await setup({
    membership: { a: ["user_viewer"], b: ["user_viewer"] },
    roles: {
      a: { user_viewer: "viewer" },
      b: { user_viewer: "viewer" },
    },
  });
  const token = await f.token("user_viewer");
  const listed = await f.call(post(token, rpc("tools/list")));
  const body = (await listed.json()) as {
    result: { tools: { name: string }[] };
  };
  const catalog = [
    LIST_PROJECTS_TOOL,
    ...MCP_TOOLS,
    ...MEMORY_TOOLS,
    ...BLOCK_TOOLS,
    ...hosted.preflightTools,
    FEEDBACK_TOOL,
  ];
  const readOnly = catalog
    .filter((tool) => tool.annotations.readOnlyHint)
    .map((tool) => tool.name)
    .sort();
  expect(catalog.some((tool) => !tool.annotations.readOnlyHint)).toBe(true);
  expect(body.result.tools.map((tool) => tool.name).sort()).toEqual(readOnly);
  const denied = (await (
    await f.call(
      post(
        token,
        callTool("issue_create", {
          project: "a",
          title: "viewer write",
        }),
      ),
    )
  ).json()) as Reply;
  expect(denied.result.isError).toBe(true);
  expect(replyText(denied)).toBe("AUTH_FORBIDDEN: Viewer role is read-only");
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("unified write authority is resolved per project for mixed-role members", async () => {
  const f = await setup({
    membership: { a: ["user_cross"], b: ["user_cross"] },
    roles: {
      a: { user_cross: "viewer" },
      b: { user_cross: "member" },
    },
  });
  const token = await f.token("user_cross");
  const listed = await f.call(post(token, rpc("tools/list")));
  const tools = (
    (await listed.json()) as {
      result: { tools: { name: string }[] };
    }
  ).result.tools.map((tool) => tool.name);
  expect(tools).toContain("issue_create");
  const viewerSide = (await (
    await f.call(
      post(
        token,
        callTool("issue_create", {
          project: "a",
          title: "viewer side",
        }),
      ),
    )
  ).json()) as Reply;
  expect(replyText(viewerSide)).toBe(
    "AUTH_FORBIDDEN: Viewer role is read-only",
  );
  expect(f.objectCalls).toHaveLength(0);
  const memberSide = await f.call(
    post(
      token,
      callTool("issue_create", {
        project: "b",
        title: "member side",
      }),
    ),
  );
  expect(memberSide.status).toBe(200);
  expect(f.objectCalls).toEqual(["/p/b/mcp"]);
  expect(JSON.parse(f.objectBodies[0]!)).toMatchObject({
    op: "issue.create",
    input: { title: "member side" },
  });
}, 30_000);

test("list_projects returns only admitted projects the caller belongs to", async () => {
  const onlyA = await setup({ membership: { a: ["user_member"] } });
  const replyA = (await (
    await onlyA.call(post(await onlyA.token(), callTool("list_projects", {})))
  ).json()) as Reply;
  expect(replyA.result.isError).toBe(false);
  expect(replyA.result.structuredContent).toEqual({ projects: ["a"] });
  expect(onlyA.objectCalls).toHaveLength(0);

  const owner = await setup({ membership: {} });
  const replyOwner = (await (
    await owner.call(
      post(await owner.token("user_owner"), callTool("list_projects", {})),
    )
  ).json()) as Reply;
  expect(replyOwner.result.structuredContent).toEqual({
    projects: ["a", "b"],
  });
  expect(owner.directoryCalls).toHaveLength(0);

  const stranger = await setup({ membership: {} });
  const denied = await stranger.call(
    post(await stranger.token(), callTool("list_projects", {})),
  );
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ error: "forbidden" });
  expect(stranger.objectCalls).toHaveLength(0);
}, 30_000);

test("an explicit project routes to that project object without the project key", async () => {
  const f = await setup();
  const listed = await f.call(
    post(await f.token(), callTool("issue_list", { project: "b", limit: 5 })),
  );
  expect(listed.status).toBe(200);
  expect(f.objectCalls).toEqual(["/p/b/mcp"]);
  const forwarded = JSON.parse(f.objectBodies[0]!) as {
    op: string;
    input: Record<string, unknown>;
  };
  expect(forwarded.op).toBe("issue.list");
  expect(forwarded.input).toEqual({ limit: 5 });

  const shown = await f.call(
    post(
      await f.token(),
      callTool("issue_show", { project: "a", id: "forge-1" }),
    ),
  );
  expect(shown.status).toBe(200);
  expect(f.objectCalls).toEqual(["/p/b/mcp", "/p/a/mcp"]);
  expect((JSON.parse(f.objectBodies[1]!) as { input: unknown }).input).toEqual({
    id: "forge-1",
  });
}, 30_000);

test("omitting project defaults only when exactly one project is authorized", async () => {
  const both = await setup();
  const ambiguous = await both.call(
    post(await both.token(), callTool("issue_list", {})),
  );
  expect(ambiguous.status).toBe(200);
  const ambiguousBody = (await ambiguous.json()) as Reply;
  expect(ambiguousBody.result.isError).toBe(true);
  expect(ambiguousBody.result.content[0]!.text).toContain("PROJECT_REQUIRED");
  expect(ambiguousBody.result.content[0]!.text).toContain("a, b");
  expect(both.objectCalls).toHaveLength(0);

  const onlyA = await setup({ membership: { a: ["user_member"] } });
  const defaulted = await onlyA.call(
    post(await onlyA.token(), callTool("issue_list", {})),
  );
  expect(defaulted.status).toBe(200);
  expect(onlyA.objectCalls).toEqual(["/p/a/mcp"]);
}, 30_000);

test("an agent updates and closes a held issue through unified /mcp", async () => {
  const f = await setup({ realProject: true });
  const token = await f.token("user_member", {
    agt: { id: AGENT, tsk: TASK },
  });
  const value = async <T>(
    name: string,
    input: Record<string, unknown>,
  ): Promise<T> => {
    const response = await f.call(post(token, callTool(name, input)));
    expect(response.status).toBe(200);
    const reply = (await response.json()) as Reply;
    expect(reply.result.isError).toBe(false);
    return reply.result.structuredContent as T;
  };
  const created = await value<{ id: string; revision: number }>(
    "issue_create",
    { project: "a", title: "Before", body: "Original" },
  );
  expect(created).toMatchObject({ id: "forge-1", revision: 1 });
  const claimed = await value<{ generation: number }>("issue_claim", {
    project: "a",
    id: created.id,
    ttlSeconds: 60,
  });
  expect(claimed.generation).toBe(1);
  const updated = await value<{ title: string; revision: number }>(
    "issue_update",
    {
      project: "a",
      id: created.id,
      expectRevision: created.revision,
      title: "After",
    },
  );
  expect(updated).toMatchObject({ title: "After", revision: 2 });
  expect(
    await value<{ title: string; status: string }>("issue_show", {
      project: "a",
      id: created.id,
    }),
  ).toMatchObject({ title: "After", status: "open" });
  const missingResponse = await f.call(
    post(
      token,
      callTool("issue_close", {
        project: "a",
        id: created.id,
        leaseGeneration: claimed.generation,
      }),
    ),
  );
  expect(missingResponse.status).toBe(200);
  const missing = (await missingResponse.json()) as Reply;
  expect(missing.result.isError).toBe(true);
  expect(replyText(missing)).toContain("RECEIPT_REQUIRED");
  expect(replyText(missing)).toContain(
    "Supply a PASS receipt or an explicit withoutReceipt reason",
  );
  const closed = await value<{ status: string; withoutReceipt: string }>(
    "issue_close",
    {
      project: "a",
      id: created.id,
      withoutReceipt: "manual close",
      leaseGeneration: claimed.generation,
    },
  );
  expect(closed).toMatchObject({
    status: "closed",
    withoutReceipt: "manual close",
  });
  expect(
    await value<{ status: string; withoutReceipt: string }>("issue_show", {
      project: "a",
      id: created.id,
    }),
  ).toMatchObject({ status: "closed", withoutReceipt: "manual close" });
}, 30_000);

test("a multi-project caller without project is refused before issue_close or issue_update reaches a project", async () => {
  const f = await setup();
  const token = await f.token();
  for (const [name, input] of [
    ["issue_close", { id: "forge-1", withoutReceipt: "manual close" }],
    ["issue_update", { id: "forge-1", expectRevision: 1, title: "After" }],
  ] as const) {
    const response = await f.call(post(token, callTool(name, input)));
    expect(response.status).toBe(200);
    const reply = (await response.json()) as Reply;
    expect(reply.result.isError).toBe(true);
    expect(replyText(reply)).toContain("PROJECT_REQUIRED");
    expect(replyText(reply)).toContain("a, b");
  }
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("unadmitted, unauthorized and malformed projects are refused with no object call", async () => {
  const f = await setup({ membership: { a: ["user_member"] } });
  const token = await f.token();
  const unadmitted = await f.call(
    post(token, callTool("issue_list", { project: "c" })),
  );
  expect(unadmitted.status).toBe(200);
  expect(
    ((await unadmitted.json()) as Reply).result.content[0]!.text,
  ).toContain("PROJECT_NOT_FOUND");

  const unauthorized = await f.call(
    post(token, callTool("issue_list", { project: "b" })),
  );
  expect(unauthorized.status).toBe(200);
  expect(
    ((await unauthorized.json()) as Reply).result.content[0]!.text,
  ).toContain("PROJECT_FORBIDDEN");

  const malformed = await f.call(
    post(token, callTool("issue_list", { project: 123 })),
  );
  expect(malformed.status).toBe(200);
  expect(((await malformed.json()) as Reply).result.content[0]!.text).toContain(
    "INPUT_INVALID",
  );
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("a pinned-project audience is refused on /mcp and the reverse", async () => {
  const f = await setup();
  const onUnified = await f.call(
    post(await f.pinnedToken("a"), callTool("issue_list", { project: "a" })),
  );
  expect(onUnified.status).toBe(401);
  expect(onUnified.headers.get("WWW-Authenticate")).toBe(
    `Bearer resource_metadata="${METADATA}", error="invalid_token"`,
  );
  const onPinned = await f.call(
    new Request(`${ORIGIN}/p/a/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await f.token()}` },
      body: callTool("issue_list", {}),
    }),
  );
  expect(onPinned.status).toBe(401);
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("a directory outage on /mcp is a 500 with no object call", async () => {
  const f = await setup({ directoryDown: true });
  const response = await f.call(
    post(await f.token(), callTool("issue_list", { project: "a" })),
  );
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "server_error" });
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("agent sessions on /mcp keep the tool allowlist and may discover projects", async () => {
  const f = await setup();
  const agent = {
    agt: { id: AGENT, tsk: TASK },
  };
  const discovered = await f.call(
    post(await f.token("user_member", agent), callTool("list_projects", {})),
  );
  expect(discovered.status).toBe(200);
  expect(((await discovered.json()) as Reply).result.structuredContent).toEqual(
    { projects: ["a", "b"] },
  );
  const listed = await f.call(
    post(await f.token("user_member", agent), rpc("tools/list")),
  );
  const tools = (
    (await listed.json()) as {
      result: { tools: { name: string }[] };
    }
  ).result.tools;
  expect(tools.map((tool) => tool.name)).toContain("list_projects");
  expect(tools.map((tool) => tool.name)).toContain("issue_close");
  expect(tools.map((tool) => tool.name)).toContain("issue_update");
  expect(tools.map((tool) => tool.name)).toContain("memory_propose-forget");
  expect(tools.map((tool) => tool.name)).toContain("memory_list");
  expect(tools.map((tool) => tool.name)).toContain("decision_show");
  const refused = await f.call(
    post(
      await f.token("user_member", agent),
      callTool("issue_renew", { project: "a" }),
    ),
  );
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({
    error: { code: -32000 },
  });
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("submit_feedback on /mcp buckets against the explicit project only", async () => {
  let clerkCalls = 0;
  globalThis.fetch = ((..._args: Parameters<typeof fetch>) => {
    clerkCalls += 1;
    return Promise.resolve(
      Response.json({ id: "fbk_unified" }, { status: 200 }),
    );
  }) as typeof fetch;
  const f = await setup({ membership: { a: ["user_member"] } });
  const feedback = {
    kind: "idea",
    task: "anything",
    description: "A small suggestion",
  };
  const refused = await f.call(
    post(
      await f.token(),
      callTool("submit_feedback", { ...feedback, project: "b" }),
    ),
  );
  expect(refused.status).toBe(200);
  const refusedBody = (await refused.clone().json()) as Reply;
  expect(refusedBody.result.isError).toBe(true);
  expect(refusedBody.result.content[0]!.text).toContain("PROJECT_FORBIDDEN");
  expect(clerkCalls).toBe(0);
  expect(f.bucketCalls).toHaveLength(0);

  const accepted = await f.call(
    post(
      await f.token(),
      callTool("submit_feedback", { ...feedback, project: "a" }),
    ),
  );
  expect(accepted.status).toBe(200);
  expect(((await accepted.json()) as Reply).result.structuredContent).toEqual({
    feedback_id: "fbk_unified",
  });
  expect(clerkCalls).toBe(1);
  expect(f.bucketCalls).toEqual(["a"]);
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);
test("submit_feedback without a project chooses the first writable authorized project", async () => {
  globalThis.fetch = ((..._args: Parameters<typeof fetch>) =>
    Promise.resolve(
      Response.json({ id: "fbk_writable" }, { status: 200 }),
    )) as typeof fetch;
  const f = await setup({
    membership: { a: ["user_cross"], b: ["user_cross"] },
    roles: {
      a: { user_cross: "viewer" },
      b: { user_cross: "member" },
    },
  });
  const response = await f.call(
    post(
      await f.token("user_cross"),
      callTool("submit_feedback", {
        kind: "idea",
        task: "anything",
        description: "A small suggestion",
      }),
    ),
  );
  expect(response.status).toBe(200);
  expect(((await response.json()) as Reply).result.structuredContent).toEqual({
    feedback_id: "fbk_writable",
  });
  expect(f.bucketCalls).toEqual(["b"]);
  expect(f.objectCalls).toHaveLength(0);
}, 30_000);

test("the orient prompt reaches the real orient input validation through unified /mcp", async () => {
  const f = await setup({ realProject: true });
  const token = await f.token();
  const send = async (request: string) =>
    (await (await f.call(post(token, request))).json()) as {
      result: {
        structuredContent?: { id: string };
        messages?: {
          content: { text?: string; resource?: { text: string } };
        }[];
      };
      error?: { message: string };
    };
  const created = await send(
    callTool("issue_create", { project: "a", title: "Orient", body: "Body" }),
  );
  const { id } = created.result.structuredContent!;
  const prompt = await send(
    rpc("prompts/get", {
      name: "orient",
      arguments: { issue: id, project: "a" },
    }),
  );
  expect(prompt.error).toBeUndefined();
  expect(prompt.result.messages![0]!.content.text).not.toContain(id);
  expect(prompt.result.messages![1]!.content.resource!.text).toContain(id);
}, 30_000);
