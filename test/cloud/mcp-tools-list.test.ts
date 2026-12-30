import { expect, test } from "bun:test";
import { clerkMcpRoute, type ClerkMcpPort } from "../../cloud/src/clerk-mcp.ts";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../src/contract/mcp-annotations.ts";
import type { McpTool } from "../../cloud/src/mcp-project.ts";
import {
  mcpRpc,
  type McpRun,
  type McpToolPolicy,
} from "../../cloud/src/mcp-rpc.ts";

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";

const run: McpRun = () => Promise.resolve(new Response("{}"));

interface ListedTool {
  readonly name: string;
  readonly description?: string;
  readonly inputKeys?: readonly string[];
  readonly inputSchema?: unknown;
}

interface ListReply {
  readonly result?: {
    readonly tools: readonly ListedTool[];
    readonly nextCursor?: string;
  };
  readonly error?: { readonly code: number; readonly message: string };
}

const listRequest = (
  params?: unknown,
  headers: Readonly<Record<string, string>> = {},
): Request =>
  new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/list",
      ...(params === undefined ? {} : { params }),
    }),
  });

const list = async (
  params?: unknown,
  headers: Readonly<Record<string, string>> = {},
  tools?: readonly McpTool[],
  policy?: McpToolPolicy,
): Promise<Response> =>
  mcpRpc(
    listRequest(params, headers),
    run,
    policy,
    tools === undefined ? undefined : { tools },
  );

const fakeTool = (name: string): McpTool => ({
  op: `test.${name}`,
  name,
  description: `Tool ${name}.`,
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" } },
    additionalProperties: false,
  },
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
});

const cursorFor = (offset: number): string =>
  btoa(`v1:${offset}`)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;

const cloudEnv = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_V3_PROJECTS: "a,b",
  CLERK_PUBLISHABLE_KEY: publishableKey,
  CLERK_SECRET_KEY: "fixture-secret",
  CLERK_ISSUER: FRONTEND,
  CLERK_REDIRECT_URI: `${ORIGIN}/callback`,
  FORGE_OWNER_SUBJECT: "user_test",
};

test("tools/list carries a weak ETag and an unchanged repeat is a bodyless 304", async () => {
  const first = await list({});
  expect(first.status).toBe(200);
  expect(first.headers.get("Cache-Control")).toBe("no-store");
  const etag = first.headers.get("ETag");
  expect(etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
  const body = (await first.json()) as ListReply;
  expect(body.result?.tools.length).toBeGreaterThan(0);

  const repeat = await list({}, { "if-none-match": etag! });
  expect(repeat.status).toBe(304);
  expect(repeat.headers.get("ETag")).toBe(etag);
  expect(await repeat.text()).toBe("");
}, 5_000);

test("If-None-Match uses weak comparison across strong, star and list forms", async () => {
  const first = await list({});
  const etag = first.headers.get("ETag")!;
  const expectedCount = ((await first.json()) as ListReply).result?.tools
    .length;
  const opaque = etag.replace(/^W\//, "");
  for (const header of [opaque, "*", `"stale", ${etag}, junk`]) {
    const repeat = await list({}, { "if-none-match": header });
    expect(repeat.status).toBe(304);
  }
  for (const header of [
    `W/"${"0".repeat(64)}"`,
    "not-an-etag",
    "W/",
    `"x,*,y"`,
    `"a,${opaque.slice(1)}`,
  ]) {
    const repeat = await list({}, { "if-none-match": header });
    expect(repeat.status).toBe(200);
    expect(((await repeat.json()) as ListReply).result?.tools.length).toBe(
      expectedCount,
    );
  }
}, 5_000);

test("compact mode drops schemas for inputKeys and stays under 12 KB", async () => {
  const fullResponse = await list({});
  const fullText = await fullResponse.text();
  const compactResponse = await list({ mode: "compact" });
  const compactText = await compactResponse.text();
  expect(compactText.length).toBeLessThan(12_000);
  expect(compactText.length * 2).toBeLessThan(fullText.length);
  expect(compactResponse.headers.get("ETag")).not.toBe(
    fullResponse.headers.get("ETag"),
  );
  const compact = JSON.parse(compactText) as ListReply;
  const shown = compact.result?.tools.find(
    (tool) => tool.name === "issue_show",
  );
  expect(shown).toEqual({
    name: "issue_show",
    description: "Show one issue by id.",
    inputKeys: ["id"],
  });
  expect(
    compact.result?.tools.every((tool) => tool.inputSchema === undefined),
  ).toBe(true);
  const stale = await list(
    {},
    { "if-none-match": compactResponse.headers.get("ETag")! },
  );
  expect(stale.status).toBe(200);
}, 5_000);

test("a policy-filtered list never validates against the wider list ETag", async () => {
  const tools = [fakeTool("alpha"), fakeTool("beta")];
  const narrow: McpToolPolicy = {
    allows: (name) => name === "alpha",
    called: () => undefined,
  };
  const scoped = await list({}, {}, tools, narrow);
  const scopedEtag = scoped.headers.get("ETag");
  expect(
    ((await scoped.json()) as ListReply).result?.tools.map((tool) => tool.name),
  ).toEqual(["alpha"]);
  const wide = await list({}, { "if-none-match": scopedEtag! }, tools);
  expect(wide.status).toBe(200);
  expect(wide.headers.get("ETag")).not.toBe(scopedEtag);
  const scopedRepeat = await list(
    {},
    { "if-none-match": scopedEtag! },
    tools,
    narrow,
  );
  expect(scopedRepeat.status).toBe(304);
}, 5_000);

test("cursor pagination walks every tool once and ends without a cursor", async () => {
  const tools = ["a1", "a2", "a3", "a4", "a5"].map(fakeTool);
  const seen: string[] = [];
  let etag: string | null = null;
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const response = await list(
      {
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      },
      {},
      tools,
    );
    expect(response.status).toBe(200);
    etag = response.headers.get("ETag");
    const body = (await response.json()) as ListReply;
    seen.push(...(body.result?.tools.map((tool) => tool.name) ?? []));
    cursor = body.result?.nextCursor;
    if (page < 2) expect(cursor).toBeDefined();
  }
  expect(seen).toEqual(["a1", "a2", "a3", "a4", "a5"]);
  expect(cursor).toBeUndefined();
  const repeat = await list(
    { limit: 2, cursor: cursorFor(4) },
    { "if-none-match": etag! },
    tools,
  );
  expect(repeat.status).toBe(304);
  const rest = (await (
    await list({ cursor: cursorFor(3) }, {}, tools)
  ).json()) as ListReply;
  expect(rest.result?.tools.map((tool) => tool.name)).toEqual(["a4", "a5"]);
  expect(rest.result?.nextCursor).toBeUndefined();
}, 5_000);

test("invalid cursor, limit, mode and params are -32602", async () => {
  const tools = [fakeTool("alpha")];
  const badParams: unknown[] = [
    { cursor: "garbage!!" },
    { cursor: cursorFor(99) },
    { cursor: 3 },
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { limit: "2" },
    { mode: "tiny" },
    { mode: 1 },
    [],
    "tools",
  ];
  for (const params of badParams) {
    const response = await list(params, {}, tools);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ListReply;
    expect(body.error?.code).toBe(-32602);
    expect(body.result).toBeUndefined();
  }
  const noParams = await list(undefined, {}, tools);
  expect(((await noParams.json()) as ListReply).result?.tools).toHaveLength(1);
}, 5_000);

test("protected-resource metadata carries an ETag and answers GET conditional with 304", async () => {
  const url = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;
  const first = await clerkMcpRoute(new Request(url), cloudEnv);
  expect(first?.status).toBe(200);
  const etag = first!.headers.get("ETag");
  expect(etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
  expect(await first!.json()).toEqual({
    resource: `${ORIGIN}/mcp`,
    authorization_servers: [FRONTEND],
    bearer_methods_supported: ["header"],
  });

  const repeat = await clerkMcpRoute(
    new Request(url, { headers: { "if-none-match": etag! } }),
    cloudEnv,
  );
  expect(repeat?.status).toBe(304);
  expect(repeat!.headers.get("ETag")).toBe(etag);
  expect(repeat!.headers.get("Cache-Control")).toBe("max-age=3600");
  expect(await repeat!.text()).toBe("");

  const pinned = await clerkMcpRoute(
    new Request(`${ORIGIN}/.well-known/oauth-protected-resource/p/a/mcp`, {
      headers: { "if-none-match": etag! },
    }),
    cloudEnv,
  );
  expect(pinned?.status).toBe(200);
  expect(pinned!.headers.get("ETag")).not.toBe(etag);

  const options = await clerkMcpRoute(
    new Request(url, {
      method: "OPTIONS",
      headers: { "if-none-match": etag! },
    }),
    cloudEnv,
  );
  expect(options?.status).toBe(200);
}, 5_000);

test("unified tools/list answers conditional only after verification, with no project object", async () => {
  let verifications = 0;
  const port: ClerkMcpPort = {
    verify: () => {
      verifications++;
      return Promise.resolve({ kind: "verified", subject: "user_test" });
    },
  };
  const post = (
    params: unknown,
    headers: Readonly<Record<string, string>> = {},
  ): Request =>
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer fixture-token", ...headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params,
      }),
    });
  const first = await clerkMcpRoute(post({}), cloudEnv, port);
  expect(first?.status).toBe(200);
  const etag = first!.headers.get("ETag")!;
  expect(etag).toMatch(/^W\//);
  const firstBody = (await first!.json()) as ListReply;
  expect(firstBody.result?.tools.map((tool) => tool.name)).toContain(
    "list_projects",
  );

  const repeat = await clerkMcpRoute(
    post({}, { "if-none-match": etag }),
    cloudEnv,
    port,
  );
  expect(repeat?.status).toBe(304);
  expect(await repeat!.text()).toBe("");
  expect(verifications).toBe(2);

  const unauthenticated = await clerkMcpRoute(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "if-none-match": etag },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: {},
      }),
    }),
    cloudEnv,
    port,
  );
  expect(unauthenticated?.status).toBe(401);
  expect(verifications).toBe(2);

  const compact = await clerkMcpRoute(
    post({ mode: "compact" }),
    cloudEnv,
    port,
  );
  expect(compact?.status).toBe(200);
  const compactBody = (await compact!.json()) as ListReply;
  const projects = compactBody.result?.tools.find(
    (tool) => tool.name === "list_projects",
  );
  expect(projects?.inputKeys).toEqual([]);
  const scoped = compactBody.result?.tools.find(
    (tool) => tool.name === "issue_list",
  );
  expect(scoped?.inputKeys).toContain("project");
}, 5_000);
