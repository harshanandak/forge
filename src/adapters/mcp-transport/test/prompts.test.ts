import { expect, test } from "bun:test";
import { createMcpTransport } from "../index.ts";
import { createMcpHandlers } from "../../../surface/mcp.ts";
import { fakeCatalog } from "../../../../test/surface/fixtures/catalog.ts";
import type { McpPromptProvider } from "../../../ports/mcp-transport.ts";

const PROMPT_NAMES = ["orient", "plan", "broken"];

const provider: McpPromptProvider = {
  list: () => [
    {
      name: "orient",
      description: "Orient on an item.",
      arguments: [{ name: "issue", description: "Item id.", required: true }],
    },
    { name: "plan", description: "Plan the work.", arguments: [] },
    { name: "broken", description: "Always fails.", arguments: [] },
  ],
  get: (name, args) => {
    if (name === "orient")
      return Promise.resolve([
        { role: "user", content: { type: "text", text: `pack ${args.issue}` } },
      ]);
    if (name === "plan")
      return Promise.resolve([
        { role: "user", content: { type: "text", text: "plan text" } },
      ]);
    return Promise.reject(new Error("provider failure"));
  },
};

async function connect(prompts?: McpPromptProvider) {
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const writer = input.writable.getWriter();
  const reader = output.readable.getReader();
  const opened = await createMcpTransport().open({
    handlers: createMcpHandlers(fakeCatalog()),
    serverName: "fixture",
    serverVersion: "1.0.0",
    input: input.readable,
    output: output.writable,
    ...(prompts === undefined ? {} : { prompts }),
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const decoder = new TextDecoder();
  let buffer = "";
  let id = 0;
  const rpc = async (
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> => {
    const requestId = ++id;
    await writer.write(
      new TextEncoder().encode(
        `${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`,
      ),
    );
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const message = JSON.parse(buffer.slice(0, newline)) as Record<
          string,
          unknown
        >;
        buffer = buffer.slice(newline + 1);
        if (message.id === requestId) return message;
      } else {
        const next = await reader.read();
        if (next.done) throw new Error("Unexpected EOF");
        buffer += decoder.decode(next.value, { stream: true });
      }
    }
  };
  const initialized = await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "fixture", version: "1.0.0" },
  });
  await writer.write(
    new TextEncoder().encode(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    ),
  );
  const close = async () => {
    await reader.cancel();
    await opened.handle.close();
    writer.releaseLock();
    reader.releaseLock();
  };
  return { rpc, close, initialized };
}

test("prompts capability is advertised only when a provider is served", async () => {
  const served = await connect(provider);
  try {
    expect(served.initialized).toMatchObject({
      result: { capabilities: { prompts: {}, tools: {} } },
    });
  } finally {
    await served.close();
  }
  const unserved = await connect();
  try {
    expect(unserved.initialized).toMatchObject({
      result: { capabilities: {} },
    });
    expect(
      (unserved.initialized.result as { capabilities: object }).capabilities,
    ).not.toHaveProperty("prompts");
  } finally {
    await unserved.close();
  }
}, 10_000);

test("prompts/list is identical on every call and rejects a cursor", async () => {
  const session = await connect(provider);
  try {
    const first = await session.rpc("prompts/list");
    const second = await session.rpc("prompts/list");
    const names = (first.result as { prompts: { name: string }[] }).prompts.map(
      (prompt) => prompt.name,
    );
    expect(names).toEqual(PROMPT_NAMES);
    expect(second.result).toEqual(first.result);
    expect(await session.rpc("prompts/list", { cursor: "next" })).toMatchObject(
      { error: { code: -32602 } },
    );
  } finally {
    await session.close();
  }
}, 10_000);

test("prompts/get returns the provider messages and refuses unknown or incomplete requests", async () => {
  const session = await connect(provider);
  try {
    expect(
      await session.rpc("prompts/get", {
        name: "orient",
        arguments: { issue: "forge-2980" },
      }),
    ).toMatchObject({
      result: {
        description: "Orient on an item.",
        messages: [
          { role: "user", content: { type: "text", text: "pack forge-2980" } },
        ],
      },
    });
    expect(await session.rpc("prompts/get", { name: "plan" })).toMatchObject({
      result: {
        messages: [
          { role: "user", content: { type: "text", text: "plan text" } },
        ],
      },
    });
    expect(
      await session.rpc("prompts/get", { name: "missing", arguments: {} }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(await session.rpc("prompts/get", { name: "orient" })).toMatchObject({
      error: { code: -32602 },
    });
    expect(
      await session.rpc("prompts/get", {
        name: "orient",
        arguments: { issue: "" },
      }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(await session.rpc("prompts/get", { name: "broken" })).toMatchObject({
      error: { code: -32603 },
    });
  } finally {
    await session.close();
  }
}, 10_000);
