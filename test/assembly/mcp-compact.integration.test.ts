import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { COMPACT_MCP_OPERATIONS } from "../../src/assembly/mcp.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";

setDefaultTimeout(30_000);

const COMPACT_STDIO_BUDGET_BYTES = 37_000;
const bin = resolve("dist/bin/forge.js");
const node = Bun.which("node") ?? process.execPath;

const expectedNames = [
  ...discoveryOperations
    .filter(
      ({ op, declaration }) =>
        op !== "catalog.batch" && declaration.callers.includes("agent"),
    )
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
  client?: {
    cwd: string;
    roots?: string[] | "silent" | "disconnect" | "error";
    modern?: boolean;
    change?: boolean;
    earlyList?: boolean;
  },
): Promise<string> {
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(join(root, ".forge", "config.yaml"), config);
  const child = spawn(node, [bin, "--mcp"], {
    cwd: client?.cwd ?? root,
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
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const closed = new Promise<number | null>((done) =>
    child.once("close", done),
  );
  const clientInfo = { name: "compact-stdio", version: "1.0.0" };
  const capabilities = client?.roots ? { roots: { listChanged: true } } : {};
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": clientInfo,
    "io.modelcontextprotocol/clientCapabilities": capabilities,
  };
  let requests = 0;
  let nextId = 0;
  const rpc = async (method: string, params: object = {}) => {
    if (client?.modern) params = { ...params, _meta: meta };
    const id = ++nextId;
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
    let reply = await replies.next();
    if (!reply.done) {
      const frame = JSON.parse(reply.value) as { method?: string; id: number };
      if (frame.method === "roots/list") {
        expect(++requests).toBe(1);
        const roots = client?.roots;
        if (Array.isArray(roots) || roots === "error") {
          const response =
            roots === "error"
              ? { error: { code: -32603, message: "private" } }
              : { result: { roots: roots.map((uri) => ({ uri })) } };
          child.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...response }) +
              "\n",
          );
        }
        do {
          reply = await replies.next();
        } while (
          !reply.done &&
          (JSON.parse(reply.value) as { method?: string }).method ===
            "notifications/cancelled"
        );
      }
    }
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
    if (client?.modern) await rpc("server/discover");
    else {
      await rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities,
        clientInfo,
      });
      if (client?.earlyList) await run(rpc);
      child.stdin.write(
        '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
      );
    }
    if (client?.roots === "disconnect") {
      const frame = await replies.next();
      expect(JSON.parse(String(frame.value))).toMatchObject({
        method: "roots/list",
      });
      requests++;
    } else {
      await run(rpc);
      if (client?.change) {
        child.stdin.write(
          '{"jsonrpc":"2.0","method":"notifications/roots/list_changed"}\n',
        );
        await run(rpc);
      }
    }
  } finally {
    lines.close();
    child.stdin.end();
    expect(await closed).toBe(0);
  }
  expect(requests).toBe(
    client?.roots && !client.modern && !client.earlyList && client.cwd !== root
      ? 1
      : 0,
  );
  return stderr;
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

    const empty = join(root, "empty");
    mkdirSync(empty);
    await withMcpServer(
      root,
      baseConfig(["  profile: compact"]),
      async (rpc) => {
        const reply = await rpc("tools/call", {
          name: "memory_add",
          arguments: { text: "note" },
        });
        expect(reply.result?.structuredContent).toEqual(legacyRefusal);
      },
      { cwd: empty, roots: [pathToFileURL(root).href] },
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

const projectConfig =
  "schemaVersion: forge.config/1\nblocks:\n  work:\n    source:\n      builtin: forge/work\nmcp:\n  expose: [issue]\n";
test("legacy roots bind once, preserve the start project and close on disconnect", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-roots-"));
  try {
    const cwd = join(root, "empty");
    mkdirSync(cwd);
    const roots = [pathToFileURL(root).href];
    const read: Parameters<typeof withMcpServer>[2] = async (rpc) => {
      expect(
        (await rpc("tools/list")).result?.tools?.map((t) => t.name),
      ).toContain("issue_list");
      expect(
        (await rpc("tools/call", { name: "issue_list", arguments: {} })).result
          ?.structuredContent,
      ).toMatchObject({ ok: true });
    };
    expect(
      await withMcpServer(root, projectConfig, read, {
        cwd,
        roots,
        change: true,
      }),
    ).toMatch(/restart/i);
    mkdirSync(join(cwd, ".forge"));
    writeFileSync(
      join(cwd, ".forge", "config.yaml"),
      "schemaVersion: forge.config/1\nblocks: {}\n",
    );
    expect(
      await withMcpServer(root, projectConfig, read, {
        cwd: root,
        roots: [pathToFileURL(cwd).href],
      }),
    ).toBe("");
    rmSync(join(cwd, ".forge"), { recursive: true });
    await withMcpServer(root, projectConfig, async () => {}, {
      cwd,
      roots: "disconnect",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("unsupported, invalid and unanswered roots keep start tools with one safe diagnostic", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-roots-"));
  try {
    const cwd = join(root, "empty");
    mkdirSync(cwd);
    const uri = pathToFileURL(root).href;
    for (const [roots, reason, modern = false] of [
      [undefined, /capability/i],
      [[], /no roots/i],
      [[uri, uri], /multiple/i],
      [["https://private.invalid"], /file|failed/i],
      [[uri + "/private"], /directory/i],
      ["silent", /timed out|failed/i],
      ["error", /failed/i],
      [[uri], /start Forge from the project folder/i, true],
    ] as const) {
      const stderr = await withMcpServer(
        root,
        projectConfig,
        async (rpc) => {
          const names = (await rpc("tools/list")).result?.tools?.map(
            (t) => t.name,
          );
          expect(names).toContain("catalog_list");
          expect(names).not.toContain("issue_list");
        },
        {
          cwd,
          ...(roots === undefined
            ? {}
            : { roots: typeof roots === "string" ? roots : [...roots] }),
          modern,
        },
      );
      expect(stderr.trim().split("\n")).toHaveLength(1);
      expect(stderr).toMatch(reason);
      expect(stderr).not.toContain("private");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("listing tools before initialized keeps the start folder after initialization", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-early-list-"));
  try {
    const cwd = join(root, "empty");
    mkdirSync(cwd);
    const stderr = await withMcpServer(
      root,
      projectConfig,
      async (rpc) => {
        const names = (await rpc("tools/list")).result?.tools?.map(
          (t) => t.name,
        );
        expect(names).toContain("catalog_list");
        expect(names).not.toContain("issue_list");
      },
      { cwd, roots: [pathToFileURL(root).href], earlyList: true },
    );
    expect(stderr).toMatch(/before initialization/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
