import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { COMPACT_MCP_OPERATIONS } from "../../src/assembly/mcp.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";

setDefaultTimeout(30_000);

const COMPACT_STDIO_BUDGET_BYTES = 37_000;
const bin = resolve("dist/bin/forge.js");
const node = Bun.which("node") ?? process.execPath;

const expectedNames = [
  ...discoveryOperations
    .filter(({ declaration }) => declaration.callers.includes("agent"))
    .map(({ op }) => op.replaceAll(".", "_")),
  ...COMPACT_MCP_OPERATIONS.map((op) => op.replaceAll(".", "_")),
].sort();

function writeCustomMemoryBlock(root: string): void {
  const dir = join(root, "blocks", "memory-custom");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "forge.block.json"),
    JSON.stringify({
      schemaVersion: "forge.block/1",
      id: "example.org/memory-custom",
      version: "1.0.0",
      authorAbi: "forge.author/v2",
      profile: "trusted-action/v2",
      entry: "index.cjs",
      docs: "docs.json",
      operations: Object.fromEntries(
        ["memory.add", "memory.new-write"].map((op) => [
          op,
          {
            input: "input.schema.json",
            output: "output.schema.json",
            context: "stateless",
            timeoutMs: 1000,
            effects: ["memory:write"],
            idempotent: true,
            callers: ["human", "agent"],
            stability: "stable",
          },
        ]),
      ),
    }),
  );
  writeFileSync(
    join(dir, "docs.json"),
    JSON.stringify({
      operations: Object.fromEntries(
        ["memory.add", "memory.new-write"].map((op) => [
          op,
          {
            title: "Add memory",
            summary: "Add a custom memory entry.",
            description: "Stores a custom memory entry.",
            examples: [{ input: { text: "note" }, output: { ok: true } }],
          },
        ]),
      ),
    }),
  );
  writeFileSync(
    join(dir, "input.schema.json"),
    JSON.stringify({
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    }),
  );
  writeFileSync(
    join(dir, "output.schema.json"),
    JSON.stringify({
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    }),
  );
  writeFileSync(
    join(dir, "index.cjs"),
    'module.exports = {\n  "memory.add": () => ({ ok: true }),\n  "memory.new-write": () => ({ ok: true }),\n};\n',
  );
}

async function withMcpServer(
  root: string,
  config: string,
  run: (
    rpc: (
      method: string,
      params?: object,
    ) => Promise<{
      id: number;
      result?: {
        tools?: { name: string }[];
        structuredContent?: unknown;
      };
      error?: { code: number; message: string };
    }>,
  ) => Promise<void>,
): Promise<void> {
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(join(root, ".forge", "config.yaml"), config);
  const child = spawn(node, [bin, "--mcp"], {
    cwd: root,
    env: {
      ...process.env,
      FORGE_DEVICE_ROOT: join(root, "device"),
      FORGE_SESSION: "compact-stdio",
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let nextId = 0;
  const rpc = async (method: string, params: object = {}) => {
    const id = ++nextId;
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
    const reply = await replies.next();
    if (reply.done) throw new Error(`MCP closed before answering ${method}`);
    return JSON.parse(reply.value) as {
      id: number;
      result?: {
        tools?: { name: string }[];
        structuredContent?: unknown;
      };
      error?: { code: number; message: string };
    };
  };
  try {
    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "compact-stdio", version: "1.0.0" },
    });
    child.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    await run(rpc);
  } finally {
    lines.close();
    child.stdin.end();
    await new Promise<void>((done) => child.once("close", () => done()));
  }
}

test("real stdio forge --mcp honours profile compact and blocks bypasses", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-mcp-compact-"));
  try {
    const config = [
      "schemaVersion: forge.config/1",
      "blocks:",
      "  work:",
      "    source:",
      "      builtin: forge/work",
      "  memory:",
      "    source:",
      "      builtin: forge/memory",
      "mcp:",
      "  profile: compact",
      "",
    ].join("\n");
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeFileSync(join(root, ".forge", "config.yaml"), config);
    const created = spawnSync(
      node,
      [bin, "issue", "create", "--title", "Compact renew test"],
      {
        cwd: root,
        env: {
          ...process.env,
          FORGE_DEVICE_ROOT: join(root, "device"),
          FORGE_SESSION: "compact-stdio",
        },
        windowsHide: true,
        encoding: "utf8",
      },
    );
    expect(created.status).toBe(0);
    const issueId = (JSON.parse(created.stdout) as { result?: { id?: string } })
      .result?.id;
    expect(typeof issueId).toBe("string");
    await withMcpServer(root, config, async (rpc) => {
      const list = await rpc("tools/list");
      expect(list.error).toBeUndefined();
      const tools = list.result?.tools ?? [];
      expect(tools.map((tool) => tool.name).sort()).toEqual(expectedNames);
      expect(
        new TextEncoder().encode(JSON.stringify(list.result)).length,
      ).toBeLessThanOrEqual(COMPACT_STDIO_BUDGET_BYTES);

      const read = await rpc("tools/call", {
        name: "catalog_call",
        arguments: { op: "memory.search", input: { query: "compact" } },
      });
      expect(tools.map(({ name }) => name)).not.toContain("memory_search");
      expect(read.result?.structuredContent).toMatchObject({
        ok: true,
        op: "memory.search",
      });

      const unexposed = await rpc("tools/call", {
        name: "catalog_call",
        arguments: { op: "config.show", input: {} },
      });
      expect(unexposed.result?.structuredContent).toMatchObject({
        ok: false,
        error: { code: "UNKNOWN_COMMAND" },
      });

      const refused = await rpc("tools/call", {
        name: "catalog_call",
        arguments: { op: "issue.comment", input: { id: "demo-1", body: "x" } },
      });
      const refusedContent = refused.result?.structuredContent as
        { ok: boolean; error?: { code: string; repair?: string } } | undefined;
      expect(refusedContent).toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE" },
      });
      expect(refusedContent?.error?.repair).toContain("issue_comment");

      const bypass = await rpc("tools/call", {
        name: "issue_create",
        arguments: { title: "should not bypass" },
      });
      expect(bypass.error).toBeDefined();

      const claimed = await rpc("tools/call", {
        name: "issue_claim",
        arguments: { id: issueId },
      });
      expect(claimed.result?.structuredContent).toMatchObject({
        ok: true,
        op: "issue.claim",
      });
      const renewed = await rpc("tools/call", {
        name: "issue_renew",
        arguments: { id: issueId },
      });
      expect(renewed.result?.structuredContent).toMatchObject({
        ok: true,
        op: "issue.renew",
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compact gives the same admission refusal as legacy for an unapproved compact op and keeps other names unknown", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-mcp-compact-admit-"));
  try {
    writeCustomMemoryBlock(root);
    const baseConfig = (mcpLines: readonly string[]) =>
      [
        "schemaVersion: forge.config/1",
        "blocks:",
        "  work:",
        "    source:",
        "      builtin: forge/work",
        "  memory-custom:",
        "    source:",
        "      path: ./blocks/memory-custom",
        "mcp:",
        ...mcpLines,
        "",
      ].join("\n");

    let legacyRefusal: unknown;
    await withMcpServer(
      root,
      baseConfig(["  profile: legacy"]),
      async (rpc) => {
        const reply = await rpc("tools/call", {
          name: "memory_add",
          arguments: { text: "note" },
        });
        legacyRefusal = reply.result?.structuredContent;
        expect(legacyRefusal, JSON.stringify(reply)).toMatchObject({
          ok: false,
          error: { code: "ADMISSION_REQUIRED" },
        });
      },
    );

    await withMcpServer(
      root,
      baseConfig(["  profile: compact"]),
      async (rpc) => {
        const reply = await rpc("tools/call", {
          name: "memory_add",
          arguments: { text: "note" },
        });
        expect(reply.result?.structuredContent).toEqual(legacyRefusal);

        const unknown = await rpc("tools/call", {
          name: "issue_create",
          arguments: { title: "nope" },
        });
        expect(unknown.error).toBeDefined();
      },
    );

    await withMcpServer(
      root,
      baseConfig([
        "  profile: compact",
        "  expose: [memory.add, memory.new-write]",
      ]),
      async (rpc) => {
        const inside = await rpc("tools/call", {
          name: "memory_add",
          arguments: { text: "note" },
        });
        expect(inside.result?.structuredContent).toEqual(legacyRefusal);
        const outside = await rpc("tools/call", {
          name: "memory_new-write",
          arguments: { text: "note" },
        });
        expect(outside.error, JSON.stringify(outside)).toBeDefined();
      },
    );

    await withMcpServer(
      root,
      baseConfig(["  profile: compact", "  readOnly: true"]),
      async (rpc) => {
        const reply = await rpc("tools/call", {
          name: "memory_add",
          arguments: { text: "note" },
        });
        expect(reply.error).toBeDefined();
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
