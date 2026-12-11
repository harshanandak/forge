import { expect, test } from "bun:test";
import { createMcpTransport } from "../index.ts";
import { createMcpHandlers } from "../../../surface/mcp.ts";
import { fakeCatalog } from "../../../../test/surface/fixtures/catalog.ts";
import type { ContextResourceProvider } from "../../../ports/context-resources.ts";
import type { SkillResourceProvider } from "../../../ports/skill-resources.ts";

const docText = "# Guide A\n\nGuide body.\n";
const orientText = "# Orient packet for forge-1\n";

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
  ) => Promise<void>,
  era: string,
  extra: {
    readonly skills?: SkillResourceProvider;
  } = {},
): Promise<void> {
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const writer = input.writable.getWriter();
  const reader = output.readable.getReader();
  const opened = await createMcpTransport().open({
    handlers: createMcpHandlers(fakeCatalog()),
    ...(extra.skills === undefined ? {} : { skills: extra.skills }),
    contextDocs: contextProvider,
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
    if (era === "2025-11-25") {
      const discovery = await rpc("initialize", {
        protocolVersion: era,
        capabilities: {},
        clientInfo: { name: "fixture", version: "1.0.0" },
      });
      expect(discovery).toMatchObject({
        result: { protocolVersion: era, capabilities: { resources: {} } },
      });
      await writer.write(
        new TextEncoder().encode(
          '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
        ),
      );
    } else {
      expect(await rpc("server/discover")).toMatchObject({
        result: { capabilities: { resources: {} } },
      });
    }
    await run(rpc);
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
  const skills: SkillResourceProvider = {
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
  await rpcCalls(
    async (rpc) => {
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
    "2025-11-25",
    { skills },
  );
}, 10_000);
