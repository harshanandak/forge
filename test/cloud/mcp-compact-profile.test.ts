import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import { createClerkMcpPort } from "../../cloud/src/adapters/clerk-mcp/index.ts";
import {
  MEMBER_ROLES,
  type MemberRole,
} from "../../cloud/src/auth/directory.ts";
import { AGENT_MCP_TOOLS, hostedMcpTools } from "../../cloud/src/clerk-mcp.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { rsaFixture } from "./clerk-mcp.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const ORIGIN = "https://w.example";
const FRONTEND = "https://clerk.example.com";
const publishableKey = `pk_test_${btoa("clerk.example.com$").replaceAll("=", "")}`;
const COMPACT_BUDGET_BYTES = 12 * 1024;
const bytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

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

interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Json;
}

interface ToolsReply {
  readonly result: { readonly tools: readonly ListedTool[] };
}

interface CallReply {
  readonly result: {
    readonly isError: boolean;
    readonly structuredContent?: unknown;
    readonly content: readonly { readonly text: string }[];
  };
  readonly error?: { readonly code: number; readonly message: string };
}

const makeBlock = (index: number) => ({
  id: `example.org/block-${index}`,
  version: "1.0.0",
  operations: [
    {
      name: `op.write-${index}`,
      description: `Write operation ${index}`,
      inputSchema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
      readOnly: false,
    },
    {
      name: `op.read-${index}`,
      description: `Read operation ${index}`,
      inputSchema: { type: "object", properties: {} },
      readOnly: true,
    },
  ],
});

async function setup(
  options: {
    role?: MemberRole;
    blocksByProject?: Readonly<Record<string, readonly Json[]>>;
  } = {},
) {
  const { pem, sign } = await rsaFixture();
  const registries = new Map<string, Json[]>();
  for (const [project, blocks] of Object.entries(
    options.blocksByProject ?? {},
  )) {
    registries.set(
      project,
      blocks.map((block) => ({
        ...block,
        digest: `sha256:${"a".repeat(64)}`,
        registeredAt: "2026-11-20T12:00:00.000Z",
        updatedAt: "2026-11-20T12:00:00.000Z",
        latest: true,
      })),
    );
  }
  const forwarded: { project: string; body: Json }[] = [];
  const role = options.role ?? "member";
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
          forwarded.push({ project, body });
          const input = body.input as Json;
          const ok = (result: unknown) =>
            Response.json({
              ok: true,
              op: body.op,
              status: "OK",
              result,
              warnings: [],
            });
          if (body.op === "cloud.block-list")
            return ok({
              blocks: registries.get(project) ?? [],
              truncated: false,
            });
          if (body.op === "cloud.block-invoke")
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
          if (body.op === "issue.show")
            return ok({
              id: input.id,
              title: `Issue in ${project}`,
              status: "open",
            });
          if (body.op === "issue.list")
            return ok({
              issues: [{ id: "forge-1", project }],
              truncated: false,
            });
          return ok({ echoed: body.op, input });
        },
      }),
    },
    DIRECTORY: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          const url = new URL(request.url);
          if (url.pathname === "/member-roles")
            return Promise.resolve(
              Response.json({
                ok: true,
                value: { roles: { a: role, b: role } },
              }),
            );
          return Promise.resolve(
            Response.json({ ok: true, value: { active: true, role } }),
          );
        },
      }),
    },
  };
  const port = createClerkMcpPort(publishableKey, "sk_test_x", { jwtKey: pem });
  const worker = createWorker(undefined, undefined, false, () => port);
  const send = async (
    path: string,
    body: string,
    claims: Record<string, unknown> = {},
  ) => {
    const resource = `${ORIGIN}${path.split("?")[0]!}`;
    const sub = role === "owner" ? "user_owner" : "user_member";
    return worker.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await sign({ aud: resource, sub, ...claims })}`,
        },
        body,
      }),
      env,
    );
  };
  return { send, forwarded };
}

test("default tool lists stay byte-identical and unknown profile is refused", async () => {
  const f = await setup();
  const unifiedDefault = (await (
    await f.send("/mcp", rpc("tools/list"))
  ).json()) as ToolsReply;
  const pinnedDefault = (await (
    await f.send("/p/a/mcp", rpc("tools/list"))
  ).json()) as ToolsReply;
  for (const [reply, surface] of [
    [unifiedDefault, "unified"],
    [pinnedDefault, "pinned"],
  ] as const)
    expect(JSON.stringify(reply.result.tools)).toBe(
      JSON.stringify(
        hostedMcpTools(surface).map(
          ({ name, description, inputSchema, annotations }) => ({
            name,
            description,
            inputSchema,
            annotations,
          }),
        ),
      ),
    );
  expect(unifiedDefault.result.tools.map((t) => t.name)).not.toContain(
    "catalog_search",
  );
  expect(pinnedDefault.result.tools.map((t) => t.name)).not.toContain(
    "catalog_search",
  );
  const bad = await f.send("/p/a/mcp?profile=unknown", rpc("tools/list"));
  expect(bad.status).toBe(400);
  const empty = await f.send("/mcp?profile=", rpc("tools/list"));
  expect(empty.status).toBe(400);
});

test("compact tool list is identical with 0, 1 and 100 blocks and under 12 KiB", async () => {
  const sizes: number[] = [];
  const toolLists: string[] = [];
  for (const count of [0, 1, 100]) {
    const blocks = Array.from({ length: count }, (_, i) => makeBlock(i));
    const f = await setup({ blocksByProject: { a: blocks } });
    const reply = (await (
      await f.send("/p/a/mcp?profile=compact", rpc("tools/list"))
    ).json()) as ToolsReply;
    const serialized = JSON.stringify(reply.result.tools);
    sizes.push(bytes(reply.result.tools));
    toolLists.push(serialized);
    expect(f.forwarded).toHaveLength(0);
    expect(reply.result.tools.map((t) => t.name)).toEqual([
      "issue_orient",
      "issue_comment",
      "issue_claim",
      "issue_release",
      "issue_close",
      "memory_add",
      "project_preflight",
      "catalog_search",
      "catalog_describe",
      "catalog_call",
    ]);
  }
  expect(sizes[0]).toBeLessThan(COMPACT_BUDGET_BYTES);
  expect(sizes[1]).toBe(sizes[0]);
  expect(sizes[2]).toBe(sizes[0]);
  expect(toolLists[1]).toBe(toolLists[0]);
  expect(toolLists[2]).toBe(toolLists[0]);

  const unified = await setup();
  const unifiedReply = (await (
    await unified.send("/mcp?profile=compact", rpc("tools/list"))
  ).json()) as ToolsReply;
  expect(bytes(unifiedReply.result.tools)).toBeLessThan(COMPACT_BUDGET_BYTES);
  expect(unifiedReply.result.tools.map((t) => t.name)).toContain(
    "list_projects",
  );
});

test("every role and agent sessions expose only what that caller can use", async () => {
  for (const role of MEMBER_ROLES) {
    const f = await setup({ role });
    const listed = (await (
      await f.send("/p/a/mcp?profile=compact", rpc("tools/list"))
    ).json()) as ToolsReply;
    const search = (await (
      await f.send(
        "/p/a/mcp?profile=compact",
        callTool("catalog_search", { query: "issue", limit: 20 }),
      )
    ).json()) as CallReply;
    expect(search.result.isError).toBe(false);
    const items = (
      search.result.structuredContent as {
        items: { name: string; mode: string }[];
      }
    ).items;
    if (role === "viewer") {
      expect(listed.result.tools.map((t) => t.name)).not.toContain(
        "issue_comment",
      );
      expect(items.every((item) => item.mode === "read")).toBe(true);
      const descWrite = (await (
        await f.send(
          "/p/a/mcp?profile=compact",
          callTool("catalog_describe", { op: "issue_create" }),
        )
      ).json()) as CallReply;
      expect(descWrite.result.isError).toBe(true);
      expect(descWrite.result.content[0]!.text).toContain("NOT_FOUND");
      const callWrite = (await (
        await f.send(
          "/p/a/mcp?profile=compact",
          callTool("catalog_call", {
            op: "issue_create",
            input: { title: "Nope" },
          }),
        )
      ).json()) as CallReply;
      expect(callWrite.result.isError).toBe(true);
      expect(callWrite.result.content[0]!.text).toContain("NOT_FOUND");
      expect(
        f.forwarded.filter((e) => e.body.op === "issue.create"),
      ).toHaveLength(0);
    } else {
      expect(listed.result.tools.map((t) => t.name)).toContain("issue_comment");
      expect(items.some((item) => item.mode === "write")).toBe(true);
    }
  }
  const agentFixture = await setup({ role: "member" });
  const agentClaims = { agt: { id: "agt_1", tsk: "tsk_1" } };
  const agentDesc = (await (
    await agentFixture.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_describe", { op: "issue_renew" }),
      agentClaims,
    )
  ).json()) as CallReply;
  expect(agentDesc.result.isError).toBe(true);
  expect(agentDesc.result.content[0]!.text).toContain("NOT_FOUND");
  const agentSearch = (await (
    await agentFixture.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_search", { query: "issue", limit: 20 }),
      agentClaims,
    )
  ).json()) as CallReply;
  const agentItems = (
    agentSearch.result.structuredContent as { items: { name: string }[] }
  ).items;
  expect(agentItems.every((item) => AGENT_MCP_TOOLS.has(item.name))).toBe(true);
});

test("catalog_describe finds exactly the tools each caller sees in the default list", async () => {
  const callers = [
    ...MEMBER_ROLES.map((role) => ({ role, claims: {} })),
    { role: "member", claims: { agt: { id: "agt_1", tsk: "tsk_1" } } },
    { role: "viewer", claims: { agt: { id: "agt_1", tsk: "tsk_1" } } },
  ] as const;
  for (const { role, claims } of callers) {
    const f = await setup({ role });
    const listed = (await (
      await f.send("/p/a/mcp", rpc("tools/list"), claims)
    ).json()) as ToolsReply;
    const found: string[] = [];
    for (const { name } of hostedMcpTools("pinned")) {
      const described = (await (
        await f.send(
          "/p/a/mcp?profile=compact",
          callTool("catalog_describe", { op: name }),
          claims,
        )
      ).json()) as CallReply;
      if (!described.result.isError) found.push(name);
    }
    expect(found).toEqual(listed.result.tools.map((tool) => tool.name));
  }
});

test("built-in reads skip the block registry and misplaced arguments are refused", async () => {
  const f = await setup({ blocksByProject: { a: [makeBlock(0)] } });
  await f.send(
    "/p/a/mcp?profile=compact",
    callTool("catalog_call", { op: "issue.show", input: { id: "forge-1" } }),
  );
  expect(f.forwarded.map((entry) => entry.body.op)).toEqual(["issue.show"]);
  for (const args of [
    { op: "issue_show", project: "b", input: { id: "forge-1" } },
    { op: "issue_show", id: "forge-1" },
    { op: "issue_show", input: "forge-1" },
  ]) {
    const refused = (await (
      await f.send("/mcp?profile=compact", callTool("catalog_call", args))
    ).json()) as CallReply;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0]!.text).toContain("INPUT_INVALID");
  }
  expect(f.forwarded).toHaveLength(1);
});

test("catalog_call refuses writes and self-calls without side effects", async () => {
  const f = await setup({ role: "member" });
  const compactWrite = (await (
    await f.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_call", {
        op: "issue_comment",
        input: { id: "forge-1", body: "hi" },
      }),
    )
  ).json()) as CallReply;
  expect(compactWrite.result.isError).toBe(true);
  expect(compactWrite.result.content[0]!.text).toContain("issue_comment");
  const nonCompactWrite = (await (
    await f.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_call", {
        op: "issue_create",
        input: { title: "Blocked" },
      }),
    )
  ).json()) as CallReply;
  expect(nonCompactWrite.result.isError).toBe(true);
  expect(nonCompactWrite.result.content[0]!.text).toContain("issue_create");
  expect(nonCompactWrite.result.content[0]!.text).toContain(
    "without ?profile=compact",
  );
  for (const selfOp of [
    "catalog_call",
    "catalog.call",
    "catalog_search",
    "catalog_describe",
  ]) {
    const selfCall = (await (
      await f.send(
        "/p/a/mcp?profile=compact",
        callTool("catalog_call", { op: selfOp }),
      )
    ).json()) as CallReply;
    expect(selfCall.result.isError).toBe(true);
    expect(selfCall.result.content[0]!.text).toContain("INPUT_INVALID");
  }
  expect(
    f.forwarded.filter((e) => e.body.op !== "cloud.block-list"),
  ).toHaveLength(0);
});

test("a read through catalog_call returns the same result as the direct tool", async () => {
  const f = await setup({ role: "member" });
  const direct = (await (
    await f.send("/p/a/mcp", callTool("issue_show", { id: "forge-1" }))
  ).json()) as CallReply;
  const viaCatalog = (await (
    await f.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_call", { op: "issue_show", input: { id: "forge-1" } }),
    )
  ).json()) as CallReply;
  expect(viaCatalog.result.isError).toBe(false);
  expect(viaCatalog.result.structuredContent).toEqual(
    direct.result.structuredContent,
  );

  const unifiedDirect = (await (
    await f.send(
      "/mcp",
      callTool("issue_show", { project: "a", id: "forge-1" }),
    )
  ).json()) as CallReply;
  const unifiedCatalog = (await (
    await f.send(
      "/mcp?profile=compact",
      callTool("catalog_call", {
        op: "issue.show",
        input: { project: "a", id: "forge-1" },
      }),
    )
  ).json()) as CallReply;
  expect(unifiedCatalog.result.structuredContent).toEqual(
    unifiedDirect.result.structuredContent,
  );
});

test("another project's blocks are never found or described", async () => {
  const f = await setup({ blocksByProject: { a: [makeBlock(0)] } });
  const searchB = (await (
    await f.send(
      "/p/b/mcp?profile=compact",
      callTool("catalog_search", { query: "block-0" }),
    )
  ).json()) as CallReply;
  expect(searchB.result.isError).toBe(false);
  const foundInB = (
    searchB.result.structuredContent as {
      items: { name: string; availability: string }[];
    }
  ).items;
  expect(foundInB.map((item) => item.name)).toContain("block_list");
  expect(foundInB.filter((item) => item.availability !== "hosted")).toEqual([]);
  expect(JSON.stringify(searchB)).not.toContain("example-org");
  const describeB = (await (
    await f.send(
      "/p/b/mcp?profile=compact",
      callTool("catalog_describe", { op: "example-org-block-0_op-read-0" }),
    )
  ).json()) as CallReply;
  expect(describeB.result.isError).toBe(true);
  expect(describeB.result.content[0]!.text).toContain("NOT_FOUND");
});

test("custom block operations show as local only and are never executed", async () => {
  const f = await setup({ blocksByProject: { a: [makeBlock(0)] } });
  const search = (await (
    await f.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_search", { query: "op-read-0" }),
    )
  ).json()) as CallReply;
  const items = (
    search.result.structuredContent as {
      items: {
        name: string;
        op: string;
        operation?: string;
        availability: string;
        untrusted?: boolean;
        inputSchema?: unknown;
        description: string;
      }[];
    }
  ).items;
  expect(
    items
      .filter((item) => item.availability === "local_only")
      .map((item) => item.name),
  ).toEqual([
    "example-org-block-0_op-read-0",
    "example-org-block-0_op-write-0",
  ]);
  expect(items[0]!.name).toBe("example-org-block-0_op-read-0");
  expect(items[0]!.availability).toBe("local_only");
  expect(items[0]!.untrusted).toBe(true);
  expect(items[0]!.operation).toBe("op.read-0");
  expect(items[0]!.description).toContain("untrusted");
  expect(items[0]!.inputSchema).toBeUndefined();

  const described = (await (
    await f.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_describe", { op: items[0]!.op }),
    )
  ).json()) as CallReply;
  expect(described.result.isError).toBe(false);
  expect(described.result.structuredContent).toMatchObject({
    name: "example-org-block-0_op-read-0",
    availability: "local_only",
    untrusted: true,
    inputSchema: { type: "object", properties: {} },
  });

  const called = (await (
    await f.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_call", {
        op: items[0]!.op,
        input: {},
      }),
    )
  ).json()) as CallReply;
  expect(called.result.isError).toBe(true);
  expect(called.result.content[0]!.text).toContain("CUSTOM_BLOCK_LOCAL_ONLY");
});

test("a custom block named like a catalog tool is called as a local-only block, not a self-call", async () => {
  const f = await setup({
    blocksByProject: {
      a: [
        {
          id: "catalog",
          version: "1.0.0",
          operations: ["search", "describe", "call"].map((name) => ({
            name,
            description: "Colliding operation",
            inputSchema: { type: "object", properties: {} },
            readOnly: true,
          })),
        },
      ],
    },
  });
  const search = (await (
    await f.send(
      "/p/a/mcp?profile=compact",
      callTool("catalog_search", { query: "colliding" }),
    )
  ).json()) as CallReply;
  const found = (search.result.structuredContent as { items: { op: string }[] })
    .items;
  expect(found.map((item) => item.op)).toEqual([
    "catalog_call",
    "catalog_describe",
    "catalog_search",
  ]);
  for (const { op } of found) {
    const called = (await (
      await f.send("/p/a/mcp?profile=compact", callTool("catalog_call", { op }))
    ).json()) as CallReply;
    expect(called.result.isError).toBe(true);
    expect(called.result.content[0]!.text).toContain("CUSTOM_BLOCK_LOCAL_ONLY");
  }
});

test("hosted MCP cannot list, describe or call local device operations", async () => {
  const f = await setup();
  const url = "/p/a/mcp?profile=compact";
  const list = (await (
    await f.send(url, rpc("tools/list"))
  ).json()) as ToolsReply;
  for (const name of [
    "device_choose",
    "device_list",
    "device_read",
    "device_forget",
  ]) {
    expect(list.result.tools.map((tool) => tool.name)).not.toContain(name);
    for (const method of ["catalog_describe", "catalog_call", name]) {
      const response = (await (
        await f.send(url, callTool(method, method === name ? {} : { op: name }))
      ).json()) as CallReply;
      expect(response.error !== undefined || response.result.isError).toBe(
        true,
      );
    }
  }
  expect(
    f.forwarded.filter((entry) => String(entry.body.op).startsWith("device.")),
  ).toHaveLength(0);
});
