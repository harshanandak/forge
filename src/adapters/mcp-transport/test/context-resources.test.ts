import { expect, test } from "bun:test";
import { createMcpTransport } from "../index.ts";
import { createMcpHandlers } from "../../../surface/mcp.ts";
import { fakeCatalog } from "../../../../test/surface/fixtures/catalog.ts";
import type { ContextResourceProvider } from "../../../ports/context-resources.ts";
import type { SkillResourceProvider } from "../../../ports/skill-resources.ts";

const docText = "# Guide A\n\nGuide body.\n";
const orientText = "# Orient packet for forge-1\n";

const rejectingContextProvider: ContextResourceProvider = {
  list: () => Promise.reject(new Error("context catalog failed")),
  read: () => Promise.reject(new Error("context catalog failed")),
};

const skillProvider: SkillResourceProvider = {
  catalog: () =>
    Promise.resolve(
      new Map([
        [
          "skill://review/SKILL.md",
          {
            noun: "review",
            path: "review/SKILL.md",
            bytes: new TextEncoder().encode("# Review\n"),
          },
        ],
      ]),
    ),
  manifests: () => Promise.resolve(new Map()),
};

const contextProvider: ContextResourceProvider = {
  list: () =>
    Promise.resolve([
      {
        uri: "forge-context://doc/guide-a",
        name: "guide-a title",
        mimeType: "text/markdown",
      },
    ]),
  read: (uri) =>
    Promise.resolve(
      uri === "forge-context://doc/guide-a"
        ? docText
        : uri.startsWith("forge-context://orient/")
          ? orientText
          : undefined,
    ),
};

interface Reply {
  id: number;
  result?: {
    protocolVersion?: string;
    capabilities?: Record<string, unknown>;
    resources?: { uri: string; name: string; mimeType: string }[];
    resourceTemplates?: {
      uriTemplate: string;
      name: string;
      mimeType: string;
    }[];
    contents?: { uri: string; mimeType: string; text?: string }[];
    tools?: { name: string }[];
  };
  error?: { code: number; data?: unknown; message: string };
}

async function rpcCalls(
  run: (
    rpc: (method: string, params?: Record<string, unknown>) => Promise<Reply>,
    discovery: Reply,
  ) => Promise<void>,
  era: string,
  extra: {
    readonly skills?: SkillResourceProvider;
    readonly contextDocs?: ContextResourceProvider | null;
  } = {},
): Promise<void> {
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const writer = input.writable.getWriter();
  const reader = output.readable.getReader();
  const opened = await createMcpTransport().open({
    handlers: createMcpHandlers(fakeCatalog()),
    ...(extra.skills === undefined ? {} : { skills: extra.skills }),
    ...(extra.contextDocs === null
      ? {}
      : { contextDocs: extra.contextDocs ?? contextProvider }),
    serverName: "fixture",
    serverVersion: "1.0.0",
    input: input.readable,
    output: output.writable,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const decoder = new TextDecoder();
  let buffer = "";
  let id = 0;
  const rpc = async (
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Reply> => {
    const requestId = ++id;
    const meta =
      era === "2026-07-28"
        ? {
            "io.modelcontextprotocol/protocolVersion": era,
            "io.modelcontextprotocol/clientInfo": {
              name: "fixture",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          }
        : {};
    await writer.write(
      new TextEncoder().encode(
        `${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params: { ...params, ...(era === "2026-07-28" ? { _meta: meta } : {}) } })}\n`,
      ),
    );
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const message = JSON.parse(buffer.slice(0, newline)) as Reply;
        buffer = buffer.slice(newline + 1);
        if (message.id === requestId) return message;
      } else {
        const next = await reader.read();
        if (next.done) throw new Error("Unexpected EOF");
        buffer += decoder.decode(next.value, { stream: true });
      }
    }
  };
  try {
    const resourcesAdvertised =
      extra.skills !== undefined || extra.contextDocs !== null;
    let discovery: Reply;
    if (era === "2025-11-25") {
      discovery = await rpc("initialize", {
        protocolVersion: era,
        capabilities: {},
        clientInfo: { name: "fixture", version: "1.0.0" },
      });
      if (resourcesAdvertised) {
        expect(discovery).toMatchObject({
          result: { protocolVersion: era, capabilities: { resources: {} } },
        });
      }
      await writer.write(
        new TextEncoder().encode(
          '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
        ),
      );
    } else {
      discovery = await rpc("server/discover");
      if (resourcesAdvertised) {
        expect(discovery).toMatchObject({
          result: { capabilities: { resources: {} } },
        });
      }
    }
    await run(rpc, discovery);
  } finally {
    await reader.cancel();
    await opened.handle.close();
    writer.releaseLock();
    reader.releaseLock();
  }
}

for (const era of ["2025-11-25", "2026-07-28"]) {
  test(`MCP serves Context Docs resources, the orient template and doc reads: ${era}`, async () => {
    await rpcCalls(async (rpc) => {
      const listing = await rpc("resources/list");
      expect(listing.result?.resources).toHaveLength(1);
      expect(listing.result?.resources?.[0]).toMatchObject({
        uri: "forge-context://doc/guide-a",
        name: "guide-a title",
        mimeType: "text/markdown",
      });
      const templates = await rpc("resources/templates/list");
      expect(templates.result?.resourceTemplates).toHaveLength(1);
      expect(templates.result?.resourceTemplates?.[0]).toMatchObject({
        uriTemplate: "forge-context://orient/{issue}",
        name: "orient",
        mimeType: "text/markdown",
      });
      expect(
        await rpc("resources/templates/list", { cursor: "bad" }),
      ).toMatchObject({ error: { code: -32602 } });
      expect(await rpc("resources/list", { cursor: "bad" })).toMatchObject({
        error: { code: -32602 },
      });
      expect(
        await rpc("resources/read", { uri: "forge-context://doc/guide-a" }),
      ).toMatchObject({
        result: {
          contents: [
            {
              uri: "forge-context://doc/guide-a",
              mimeType: "text/markdown",
              text: docText,
            },
          ],
        },
      });
      expect(
        await rpc("resources/read", { uri: "forge-context://orient/forge-1" }),
      ).toMatchObject({
        result: {
          contents: [
            {
              uri: "forge-context://orient/forge-1",
              mimeType: "text/markdown",
              text: orientText,
            },
          ],
        },
      });
      expect(
        await rpc("resources/read", { uri: "forge-context://doc/missing-a" }),
      ).toMatchObject({
        error: {
          code: -32602,
          data: { uri: "forge-context://doc/missing-a" },
        },
      });
      const tools = await rpc("tools/list");
      expect(tools.error).toBeUndefined();
      expect(JSON.stringify(tools.result)).toContain('"name":"sample_echo"');
    }, era);
  }, 10_000);
}

test("MCP lists skill and Context Docs resources together", async () => {
  await rpcCalls(
    async (rpc, discovery) => {
      expect(discovery.result?.capabilities).toMatchObject({
        resources: {},
        extensions: { "io.modelcontextprotocol/skills": {} },
      });
      const listing = await rpc("resources/list");
      expect(listing.result?.resources?.map((entry) => entry.uri)).toEqual([
        "skill://review/SKILL.md",
        "forge-context://doc/guide-a",
      ]);
      expect(
        await rpc("resources/read", { uri: "skill://review/SKILL.md" }),
      ).toMatchObject({
        result: {
          contents: [{ uri: "skill://review/SKILL.md", text: "# Review\n" }],
        },
      });
    },
    "2026-07-28",
    { skills: skillProvider },
  );
}, 10_000);

for (const era of ["2025-11-25", "2026-07-28"]) {
  test(`MCP rejecting Context Docs provider returns internal error -32603: ${era}`, async () => {
    await rpcCalls(
      async (rpc) => {
        expect(await rpc("resources/list")).toMatchObject({
          error: { code: -32603 },
        });
        expect(
          await rpc("resources/read", { uri: "forge-context://doc/guide-a" }),
        ).toMatchObject({ error: { code: -32603 } });
        expect(
          await rpc("resources/read", {
            uri: "forge-context://orient/forge-1",
          }),
        ).toMatchObject({ error: { code: -32603 } });
        const tools = await rpc("tools/list");
        expect(tools.error).toBeUndefined();
      },
      era,
      { contextDocs: rejectingContextProvider },
    );
  }, 10_000);
}

test("MCP without skills or Context Docs providers advertises no resources capability", async () => {
  await rpcCalls(
    async (rpc, discovery) => {
      expect(discovery.result?.capabilities).not.toHaveProperty("resources");
      expect(discovery.result?.capabilities).not.toHaveProperty("extensions");
      expect(await rpc("resources/list")).toMatchObject({
        error: { code: -32601 },
      });
      expect(await rpc("resources/templates/list")).toMatchObject({
        error: { code: -32601 },
      });
      expect(
        await rpc("resources/read", { uri: "forge-context://doc/guide-a" }),
      ).toMatchObject({ error: { code: -32601 } });
      const tools = await rpc("tools/list");
      expect(tools.error).toBeUndefined();
      expect(JSON.stringify(tools.result)).toContain('"name":"sample_echo"');
    },
    "2025-11-25",
    { contextDocs: null },
  );
}, 10_000);

test("MCP with only a skills provider advertises resources and the skills extension without the Context Docs template", async () => {
  await rpcCalls(
    async (rpc, discovery) => {
      expect(discovery.result?.capabilities).toMatchObject({
        resources: {},
        extensions: { "io.modelcontextprotocol/skills": {} },
      });
      const listing = await rpc("resources/list");
      expect(listing.result?.resources?.map((entry) => entry.uri)).toEqual([
        "skill://review/SKILL.md",
      ]);
      expect(await rpc("resources/templates/list")).toMatchObject({
        result: { resourceTemplates: [] },
      });
      expect(
        await rpc("resources/read", { uri: "forge-context://doc/guide-a" }),
      ).toMatchObject({
        error: {
          code: -32602,
          data: { uri: "forge-context://doc/guide-a" },
        },
      });
      expect(
        await rpc("resources/read", { uri: "skill://review/SKILL.md" }),
      ).toMatchObject({
        result: {
          contents: [{ uri: "skill://review/SKILL.md", text: "# Review\n" }],
        },
      });
    },
    "2026-07-28",
    { skills: skillProvider, contextDocs: null },
  );
}, 10_000);
