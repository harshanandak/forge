import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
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

test("real stdio forge --mcp honours profile compact and blocks bypasses", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-mcp-compact-"));
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    [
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
    ].join("\n"),
  );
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
  } finally {
    lines.close();
    child.stdin.end();
    await new Promise<void>((done) => child.once("close", () => done()));
    rmSync(root, { recursive: true, force: true });
  }
});
