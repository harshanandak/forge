import { expect, setDefaultTimeout, test } from "bun:test";
import {
  createV3Host,
  type V3HostOptions,
} from "../../cloud/src/serve-bridge.ts";
import { ProjectStore } from "../../src/serve/project-store.ts";
import { Registry } from "../../src/serve/registry.ts";
import { createServeServer } from "../../src/serve/server.ts";
import { makeDatabase, makeOpener, type TestDatabase } from "./support.ts";

setDefaultTimeout(30_000);

type Json = Record<string, unknown>;

interface ListedTool {
  readonly name: string;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

interface RpcReply {
  readonly result?: {
    readonly protocolVersion?: unknown;
    readonly serverInfo?: { readonly name?: unknown };
    readonly tools?: readonly ListedTool[];
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
    readonly content?: readonly { readonly text?: unknown }[];
  };
  readonly error?: { readonly code?: unknown; readonly message?: unknown };
}

interface Harness {
  readonly url: string;
  readonly adminToken: string;
  handlerCalls(): number;
  close(): Promise<void>;
}

async function harness(options?: V3HostOptions): Promise<Harness> {
  const registryDb = makeDatabase();
  const registry = new Registry(registryDb);
  const adminToken = registry.init();
  registry.register("proj", "/data/proj.sqlite", 1);
  registry.register("other", "/data/other.sqlite", 1);
  const opener = makeOpener();
  const projects = new ProjectStore(registry, "/data", opener.open, (db) =>
    (db as TestDatabase).close(),
  );
  const host = createV3Host(options ?? {});
  let calls = 0;
  const server = createServeServer({
    registry,
    projects,
    handler: async (call) => {
      calls += 1;
      return host.handler(call);
    },
    tokens: host.tokens,
    closeRegistry: () => registryDb.close(),
  });
  const { port } = await server.listen(0);
  return {
    url: `http://127.0.0.1:${port}`,
    adminToken,
    handlerCalls: () => calls,
    close: async () => {
      await server.close();
      await host.close();
    },
  };
}

async function useHarness(
  options: V3HostOptions | undefined,
  run: (h: Harness) => Promise<void>,
): Promise<void> {
  const h = await harness(options);
  try {
    await run(h);
  } finally {
    await h.close();
  }
}

const post = (
  h: Harness,
  path: string,
  token: string | undefined,
  body: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> =>
  fetch(`${h.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body,
  });

const postJson = (
  h: Harness,
  path: string,
  token: string | undefined,
  body: unknown,
): Promise<Response> => post(h, path, token, JSON.stringify(body));

const rpc = (method: string, params?: unknown, id: string | number = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });

const callTool = (name: string, args: unknown, id: string | number = 1) =>
  rpc("tools/call", { name, arguments: args }, id);

const mcp = (
  h: Harness,
  token: string | undefined,
  body: string,
  project = "proj",
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> => post(h, `/p/${project}/mcp`, token, body, headers);

const replyOf = async (response: Response): Promise<RpcReply> =>
  (await response.json()) as RpcReply;

const toolText = (reply: RpcReply): string => {
  const text = reply.result?.content?.[0]?.text;
  return typeof text === "string" ? text : "";
};

const structured = (reply: RpcReply): Json => {
  expect(reply.result?.isError).toBe(false);
  return reply.result?.structuredContent as Json;
};

const catalog = (
  h: Harness,
  token: string,
  op: string,
  input: unknown,
  id: string | number = 1,
): Promise<Response> =>
  mcp(h, token, callTool("catalog_call", { op, input }, id));

const mint = async (
  h: Harness,
  project = "proj",
): Promise<{ readonly id: string; readonly token: string }> => {
  const response = await postJson(h, `/p/${project}/devices`, h.adminToken, {
    device: `${project}-laptop`,
    session: "s1",
    agent: "agent-1",
    harness: "test",
    ttlMs: 3_600_000,
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { value: { id: string; token: string } })
    .value;
};

const command = (
  h: Harness,
  token: string,
  requestId: string,
  op: string,
  input: unknown,
): Promise<Response> =>
  postJson(h, "/p/proj/command", token, {
    requestId,
    op,
    input,
    context: { actor: { kind: "agent", id: "agent-1" } },
  });

const createIssue = async (h: Harness, token: string): Promise<string> => {
  const response = await command(h, token, "create-issue", "issue.create", {
    title: "MCP read seed",
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { id?: unknown } };
  expect(typeof body.result?.id).toBe("string");
  return String(body.result?.id);
};

const toolList = async (
  h: Harness,
  token: string,
): Promise<readonly ListedTool[]> => {
  const listed = await replyOf(await mcp(h, token, rpc("tools/list", {})));
  return listed.result?.tools ?? [];
};

test("a valid device token initializes, lists read tools and calls reads", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const issueId = await createIssue(h, device.token);
    const initialized = await replyOf(
      await mcp(
        h,
        device.token,
        rpc("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fixture", version: "1" },
        }),
      ),
    );
    expect(initialized.result?.protocolVersion).toBe("2025-06-18");
    expect(initialized.result?.serverInfo?.name).toBe("forge");
    const tools = await toolList(h, device.token);
    expect(tools.map((tool) => tool.name)).toEqual([
      "issue_orient",
      "project_preflight",
      "catalog_search",
      "catalog_describe",
      "catalog_call",
    ]);
    expect(
      tools.every((tool) => tool.annotations?.readOnlyHint === true),
    ).toBeTrue();
    const oriented = await replyOf(
      await mcp(h, device.token, callTool("issue_orient", { id: issueId })),
    );
    expect(oriented.result?.isError).toBe(false);
    const shown = await replyOf(
      await catalog(h, device.token, "issue_show", { id: issueId }),
    );
    expect(structured(shown).title).toBe("MCP read seed");
  });
});

test("refused bearer cases match on present and missing projects before the handler", async () => {
  await useHarness(undefined, async (h) => {
    const revoked = await mint(h);
    const other = await mint(h, "other");
    const wrong = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
    const revoke = await postJson(h, "/p/proj/revoke", h.adminToken, {
      id: revoked.id,
    });
    expect(revoke.status).toBe(200);
    const calls = h.handlerCalls();
    const cases: readonly (readonly [string | undefined, number])[] = [
      [undefined, 401],
      ["not-a-device-token", 403],
      [wrong, 401],
      [revoked.token, 401],
      [other.token, 401],
    ];
    for (const [token, status] of cases) {
      const present = await mcp(h, token, rpc("initialize"));
      const missing = await mcp(h, token, rpc("initialize"), "ghost");
      expect(present.status).toBe(status);
      expect(missing.status).toBe(status);
      const presentText = await present.text();
      expect(presentText).toBe(await missing.text());
      if (token !== undefined) expect(presentText).not.toContain(token);
    }
    expect(h.handlerCalls()).toBe(calls);
  });
});

test("write tools are unlisted and direct or catalog writes have no effect", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const issueId = await createIssue(h, device.token);
    const names = (await toolList(h, device.token)).map((tool) => tool.name);
    for (const write of [
      "issue_create",
      "issue_comment",
      "issue_claim",
      "issue_release",
      "issue_close",
      "issue_update",
      "memory_add",
      "block_register",
      "head_write",
      "orient_and_claim",
    ])
      expect(names).not.toContain(write);
    const direct = await replyOf(
      await mcp(
        h,
        device.token,
        callTool("issue_close", { id: issueId, withoutReceipt: "no" }),
      ),
    );
    expect(direct.result?.isError).toBe(true);
    expect(toolText(direct)).toContain("MCP serves read-only tools");
    const catalogWrite = await replyOf(
      await catalog(h, device.token, "issue.create", {
        title: "Forbidden write",
      }),
    );
    expect(catalogWrite.result?.isError).toBe(true);
    expect(toolText(catalogWrite)).toContain("NOT_FOUND");
    const after = await replyOf(
      await catalog(h, device.token, "issue.list", {}),
    );
    const items = structured(after).items as Json[];
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe("MCP read seed");
    expect(items[0]?.status).toBe("open");
  });
});

test("the compact read list is unchanged with zero, one and one hundred blocks", async () => {
  await useHarness(undefined, async (h) => {
    const device = await mint(h);
    const measure = async () => JSON.stringify(await toolList(h, device.token));
    const registerBlock = async (index: number) => {
      const response = await command(
        h,
        device.token,
        `register-block-${index}`,
        "cloud.block-register",
        {
          id: `example.org/block-${index}`,
          version: "1.0.0",
          operations: [
            {
              name: `op.read-${index}`,
              description: `Read operation ${index}`,
              inputSchema: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
              readOnly: true,
            },
          ],
        },
      );
      expect(response.status).toBe(200);
    };
    const zero = await measure();
    await registerBlock(0);
    const one = await measure();
    for (let index = 1; index < 100; index += 1) await registerBlock(index);
    const hundred = await measure();
    expect(one).toBe(zero);
    expect(hundred).toBe(zero);
    expect((JSON.parse(zero) as readonly unknown[]).length).toBe(5);
  });
});

test("body bounds, rate limits, browser headers and existing serve routes hold", async () => {
  await useHarness(
    { commandRateLimit: { tokenLimit: 2, projectLimit: 20, windowMs: 60_000 } },
    async (h) => {
      const device = await mint(h);
      const issueId = await createIssue(h, device.token);
      for (const headers of [
        { origin: "https://browser.example" },
        { "x-forge-owner": "owner" },
        { "x-forge-owner-expires": String(Date.now() + 60_000) },
      ]) {
        const refused = await mcp(
          h,
          device.token,
          rpc("initialize"),
          "proj",
          headers,
        );
        expect(refused.status).toBe(403);
        expect(
          ((await refused.json()) as { error: { code: string } }).error.code,
        ).toBe("AUTH_FORBIDDEN");
      }
      const tooLarge = await mcp(
        h,
        device.token,
        rpc("initialize", undefined, "x".repeat(70_000)),
      );
      expect(tooLarge.status).toBe(413);
      expect((await replyOf(tooLarge)).error?.code).toBe(-32600);
      for (const id of [1, 2]) {
        const read = await replyOf(
          await catalog(h, device.token, "issue_show", { id: issueId }, id),
        );
        expect(read.result?.isError).toBe(false);
      }
      const limited = await replyOf(
        await catalog(h, device.token, "issue_show", { id: issueId }, 3),
      );
      expect(limited.result?.isError).toBe(true);
      expect(toolText(limited)).toContain("RATE_LIMITED");
      const holder = await fetch(`${h.url}/p/proj/holder?subject=none`, {
        headers: { authorization: `Bearer ${device.token}` },
      });
      expect(holder.status).toBe(200);
      expect(((await holder.json()) as { value: unknown }).value).toBeNull();
    },
  );
});
