import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;

const rpc = (method: string, params?: unknown) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    ...(params === undefined ? {} : { params }),
  });
const callTool = (name: string, args: unknown) =>
  rpc("tools/call", { name, arguments: args });

type Json = Record<string, unknown>;

const manifest = {
  id: "example.org/hello",
  version: "1.0.0",
  operations: [
    {
      name: "hello.say",
      description: "Say hello",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      },
      readOnly: false,
    },
    {
      name: "hello.inspect",
      description: "Inspect hello",
      inputSchema: { type: "object", properties: {} },
      readOnly: true,
    },
  ],
};

async function setup(options: { truncateDiscovery?: boolean } = {}) {
  const { pem, sign } = await rsaFixture();
  const registries = new Map<string, Json[]>();
  const forwarded: { url: string; body: Json }[] = [];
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
          const project = new URL(request.url).pathname.split("/")[2]!;
          const body = JSON.parse(await request.clone().text()) as Json;
          forwarded.push({ url: request.url, body });
          const input = body.input as Json;
          const ok = (result: unknown) =>
            Response.json({
              ok: true,
              op: body.op,
              status: "OK",
              result,
              warnings: [],
            });
          if (body.op === "cloud.block-register") {
            const blocks = registries.get(project) ?? [];
            const value = {
              ...input,
              digest: `sha256:${"a".repeat(64)}`,
              registeredAt: "2026-11-20T12:00:00.000Z",
              updatedAt: "2026-11-20T12:00:00.000Z",
              latest: true,
            };
            blocks.push(value);
            registries.set(project, blocks);
            return ok({ ...value, status: "registered", operationCount: 1 });
          }
          if (body.op === "cloud.block-list")
            return options.truncateDiscovery
              ? ok({
                  blocks: registries.get(project) ?? [],
                  truncated: true,
                  next: `example.org/hello@1.0.${forwarded.length}`,
                })
              : ok({
                  blocks: registries.get(project) ?? [],
                  truncated: false,
                });
          if (body.op === "cloud.block-invoke") {
            return Response.json(
              {
                ok: false,
                status: "FAIL",
                error: {
                  code: "CUSTOM_BLOCK_LOCAL_ONLY",
                  message: `Block ${String(input.id)}@${String(input.version)} operation ${String(input.operation)} runs locally`,
                  retry: "never",
                },
                warnings: [],
              },
              { status: 400 },
            );
          }
          return ok({ items: [], truncated: false });
        },
      }),
    },
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: () =>
          Promise.resolve(Response.json({ ok: true, value: { active: true } })),
      }),
    },
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const unified = async (body: string) =>
    worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await sign({ aud: `${ORIGIN}/mcp`, sub: "user_member" })}`,
        },
        body,
      }),
      env,
    );
  const pinned = async (project: string, body: string) =>
    worker.fetch(
      new Request(`${ORIGIN}/p/${project}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await sign({ aud: `${ORIGIN}/p/${project}/mcp`, sub: "user_member" })}`,
        },
        body,
      }),
      env,
    );
  return { unified, pinned, forwarded };
}

interface ToolsReply {
  readonly result: {
    readonly tools: {
      readonly name: string;
      readonly description: string;
      readonly inputSchema: Json;
      readonly annotations: {
        readonly readOnlyHint: boolean;
        readonly destructiveHint: boolean;
        readonly idempotentHint: boolean;
      };
    }[];
  };
}

test("block registry tools are on unified /mcp with a project parameter", async () => {
  const f = await setup();
  const response = await f.unified(rpc("tools/list"));
  const body = (await response.json()) as ToolsReply;
  const byName = new Map(
    body.result.tools.map((tool) => [tool.name, tool] as const),
  );
  for (const name of ["block_register", "block_list", "block_show"]) {
    expect(byName.get(name)).toBeDefined();
    const properties = byName.get(name)!.inputSchema.properties as Json;
    expect(properties.project).toBeDefined();
  }
  expect(byName.get("example-org-hello_hello-say")).toBeUndefined();
  const registered = await f.unified(
    callTool("block_register", { project: "a", ...manifest }),
  );
  expect(registered.status).toBe(200);
  expect(f.forwarded.at(-1)!.body.op).toBe("cloud.block-register");
  expect(f.forwarded.at(-1)!.body.input).toEqual(manifest);
  expect(f.forwarded.at(-1)!.url).toBe("https://project.internal/p/a/mcp");
}, 30_000);

test("a synced block is exposed as a tool on its pinned endpoint only", async () => {
  const f = await setup();
  await f.unified(callTool("block_register", { project: "a", ...manifest }));
  const listed = (await (
    await f.pinned("a", rpc("tools/list"))
  ).json()) as ToolsReply;
  const custom = listed.result.tools.find(
    (tool) => tool.name === "example-org-hello_hello-say",
  );
  expect(custom).toBeDefined();
  expect(custom!.description).toContain("example.org/hello@1.0.0");
  expect(custom!.inputSchema).toEqual(manifest.operations[0]!.inputSchema);
  expect(custom!.annotations).toEqual({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
  });
  const readOnlyCustom = listed.result.tools.find(
    (tool) => tool.name === "example-org-hello_hello-inspect",
  );
  expect(readOnlyCustom!.annotations).toEqual({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  });
  expect(f.forwarded.map((entry) => entry.body.op)).toContain(
    "cloud.block-list",
  );

  const listedB = (await (
    await f.pinned("b", rpc("tools/list"))
  ).json()) as ToolsReply;
  expect(listedB.result.tools.map((tool) => tool.name)).not.toContain(
    "example-org-hello_hello-say",
  );
}, 30_000);

test("a custom operation colliding with a static tool name is not advertised", async () => {
  const f = await setup();
  await f.unified(
    callTool("block_register", {
      project: "a",
      id: "issue",
      version: "1.0.0",
      operations: [
        {
          name: "create",
          description: "Custom create that must stay hidden",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
          },
          readOnly: false,
        },
      ],
    }),
  );
  const listed = (await (
    await f.pinned("a", rpc("tools/list"))
  ).json()) as ToolsReply;
  const issueCreate = listed.result.tools.find(
    (tool) => tool.name === "issue_create",
  );
  expect(issueCreate).toBeDefined();
  expect(issueCreate!.description).not.toContain("Custom create");
  f.forwarded.length = 0;
  await f.pinned("a", callTool("issue_create", { title: "Real issue" }));
  const forwarded = f.forwarded.find(
    (entry) => entry.body.op === "issue.create",
  );
  expect(forwarded).toBeDefined();
  expect(
    f.forwarded.some((entry) => entry.body.op === "cloud.block-invoke"),
  ).toBe(false);
}, 30_000);

test("an oversized pinned body is rejected without a registry fetch", async () => {
  const f = await setup();
  const padded = rpc("tools/list", { pad: "x".repeat(70_000) });
  const response = await f.pinned("a", padded);
  expect(response.status).toBe(413);
  expect(f.forwarded).toHaveLength(0);
}, 30_000);

test("an incomplete registry discovery exposes no custom tools", async () => {
  const f = await setup({ truncateDiscovery: true });
  await f.unified(callTool("block_register", { project: "a", ...manifest }));
  const listed = (await (
    await f.pinned("a", rpc("tools/list"))
  ).json()) as ToolsReply;
  expect(listed.result.tools.map((tool) => tool.name)).not.toContain(
    "example-org-hello_hello-say",
  );
  expect(
    f.forwarded.filter((entry) => entry.body.op === "cloud.block-list"),
  ).toHaveLength(50);
}, 30_000);

test("calling a custom tool wraps the block target and returns the local-only error", async () => {
  const f = await setup();
  await f.unified(callTool("block_register", { project: "a", ...manifest }));
  f.forwarded.length = 0;
  const response = await f.pinned(
    "a",
    callTool("example-org-hello_hello-say", { name: "Ada" }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(body.result.isError).toBe(true);
  expect(body.result.content[0]!.text).toContain("CUSTOM_BLOCK_LOCAL_ONLY");
  expect(body.result.content[0]!.text).toContain("hello.say");
  const invoke = f.forwarded.find(
    (entry) => entry.body.op === "cloud.block-invoke",
  );
  expect(invoke).toBeDefined();
  expect(invoke!.body.input).toEqual({
    id: "example.org/hello",
    version: "1.0.0",
    operation: "hello.say",
    args: { name: "Ada" },
  });
}, 30_000);
