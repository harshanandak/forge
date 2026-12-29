import { expect, setDefaultTimeout, test } from "bun:test";
import { COMPACT_MCP_OPERATIONS } from "../../src/assembly/mcp.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { McpExposure } from "../../src/generated/types.ts";
import type { SurfaceCatalog } from "../../src/surface/catalog.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";

setDefaultTimeout(30_000);

const COMPACT_TOOL_LIST_CEILING_BYTES = 37_000;

const agentDiscoveryTools = discoveryOperations
  .filter(
    ({ op, declaration }) =>
      op !== "catalog.batch" && declaration.callers.includes("agent"),
  )
  .map(({ op }) => op.replaceAll(".", "_"));

function trackedCatalog(
  entries: readonly McpCandidate[],
  options?: {
    admit?: (
      blockId: string,
      op: string,
      dryRun?: boolean,
      input?: unknown,
    ) => Promise<void>;
  },
) {
  const base = fakeCatalog(entries);
  const admits: { blockId: string; op: string; dryRun?: boolean }[] = [];
  const catalog: SurfaceCatalog & {
    readonly calls: typeof base.calls;
    readonly admits: typeof admits;
  } = {
    calls: base.calls,
    admits,
    list: (op) => base.list(op),
    invoke: (request, signal, opts) => base.invoke(request, signal, opts),
    admit: async (blockId, op, dryRun, input) => {
      admits.push({
        blockId,
        op,
        ...(dryRun === undefined ? {} : { dryRun }),
      });
      await options?.admit?.(blockId, op, dryRun, input);
    },
  };
  return catalog;
}

function sampleWorkEntries(): McpCandidate[] {
  return [
    candidate("issue.orient", { stability: "experimental", effects: [] }),
    candidate("issue.preflight", { stability: "experimental", effects: [] }),
    candidate("issue.comment", {
      stability: "experimental",
      effects: ["issue:write"],
      retryKey: true,
    }),
    candidate("issue.claim", {
      stability: "experimental",
      effects: ["issue:write"],
    }),
    candidate("issue.renew", {
      stability: "experimental",
      effects: ["issue:write"],
    }),
    candidate("issue.release", {
      stability: "experimental",
      effects: ["issue:write"],
    }),
    candidate("issue.close", {
      stability: "experimental",
      effects: ["issue:write"],
    }),
    candidate("issue.create", {
      stability: "experimental",
      effects: ["issue:write"],
    }),
    candidate("issue.show", { stability: "experimental", effects: [] }),
    candidate("memory.add", {
      stability: "stable",
      effects: ["memory:write"],
      retryKey: true,
    }),
    candidate("memory.search", { stability: "stable", effects: [] }),
    candidate("config.show", { stability: "stable", effects: [] }),
  ].map((entry) => ({
    ...entry,
    builtin: true,
    blockId: entry.op.startsWith("memory.")
      ? "forge/memory"
      : entry.op.startsWith("issue.")
        ? "forge/work"
        : "forge/core",
    declaredOp: entry.op,
  }));
}

test("default and explicit legacy tool lists serialize identically", () => {
  const catalog = fakeCatalog(sampleWorkEntries());
  const defaultTools = createMcpHandlers(catalog).listTools();
  const legacyTools = createMcpHandlers(catalog, {
    profile: "legacy",
  }).listTools();
  expect(JSON.stringify(legacyTools)).toBe(JSON.stringify(defaultTools));
  expect(
    legacyTools.find((tool) => tool.name === "catalog_describe")?.outputSchema,
  ).toBeDefined();
});

test("compact profile pins its names and stays under a byte ceiling", () => {
  const catalog = fakeCatalog(sampleWorkEntries());
  const tools = createMcpHandlers(
    catalog,
    { profile: "compact" },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  ).listTools();
  const expected = [
    ...agentDiscoveryTools,
    ...COMPACT_MCP_OPERATIONS.map((op) => op.replaceAll(".", "_")),
  ].sort();
  expect(tools.map((tool) => tool.name).sort()).toEqual(expected);
  expect(tools.filter((tool) => "outputSchema" in tool)).toEqual([]);
  const readOnly = (from: typeof tools, name: string) =>
    from.find((tool) => tool.name === name)?.annotations?.readOnlyHint;
  expect(readOnly(tools, "catalog_call")).toBe(true);
  for (const write of ["block_add", "skills_sync", "issue_comment"])
    expect(readOnly(tools, write)).toBe(false);
  expect(readOnly(createMcpHandlers(catalog).listTools(), "catalog_call")).toBe(
    false,
  );
  expect(
    new TextEncoder().encode(JSON.stringify({ tools })).length,
  ).toBeLessThanOrEqual(COMPACT_TOOL_LIST_CEILING_BYTES);
  const enabled = createMcpHandlers(
    catalog,
    { profile: "compact" },
    {
      compactOperations: COMPACT_MCP_OPERATIONS,
      batch: {
        pending: new WeakMap(),
        callTool: () => Promise.resolve(undefined),
      },
    },
  );
  expect(enabled.listTools().at(-1)?.name).toBe("catalog_batch");
  expect(
    Buffer.byteLength(
      JSON.stringify({
        tools: enabled.listTools().map(({ title: _title, ...rest }) => rest),
      }),
    ),
  ).toBeLessThanOrEqual(COMPACT_TOOL_LIST_CEILING_BYTES);
}, 5000);

for (const expose of [undefined, ["ticket", "memory"]])
  test(`compact keeps its typed tools when a project renames the issue noun, expose ${expose === undefined ? "unset" : "set"}`, async () => {
    const catalog = fakeCatalog(
      sampleWorkEntries().map((entry) => ({
        ...entry,
        op: entry.op.replace(/^issue\./, "ticket."),
      })),
    );
    const handlers = createMcpHandlers(
      catalog,
      { profile: "compact", ...(expose === undefined ? {} : { expose }) },
      { compactOperations: COMPACT_MCP_OPERATIONS },
    );
    const names = handlers.listTools().map(({ name }) => name);
    const typed = COMPACT_MCP_OPERATIONS.map((op) =>
      op.replace(/^issue\./, "ticket.").replaceAll(".", "_"),
    );
    expect(typed.filter((name) => !names.includes(name))).toEqual([]);
    expect(names).not.toContain("ticket_create");
    const refused = await handlers.callTool("catalog_call", {
      op: "ticket.comment",
      input: { value: "hi" },
    });
    expect(JSON.stringify(refused)).toContain(
      "Call the typed tool ticket_comment directly.",
    );
  });

test("compact reads past the tool budget stay reachable through catalog_call and writes stay refused", async () => {
  const catalog = trackedCatalog(sampleWorkEntries());
  const handlers = createMcpHandlers(
    catalog,
    { profile: "compact", budget: 0 },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  );
  expect(
    handlers
      .listTools()
      .map(({ name }) => name)
      .sort(),
  ).toEqual([...agentDiscoveryTools].sort());
  expect(
    await handlers.callTool("catalog_call", {
      op: "issue.orient",
      input: { value: "x" },
    }),
  ).toMatchObject({ ok: true });
  expect(catalog.calls).toHaveLength(1);
  expect(
    await handlers.callTool("catalog_call", {
      op: "issue.comment",
      input: { value: "x" },
    }),
  ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(catalog.calls).toHaveLength(1);
});

test("compact catalog_call runs reads and refuses listed, unlisted, dry-run, and synthetic effectful ops", async () => {
  const entries: McpCandidate[] = [
    ...sampleWorkEntries(),
    {
      ...candidate("sample.new-write", {
        stability: "stable",
        effects: ["sample:write"],
      }),
      blockId: "example.org/sample",
      declaredOp: "sample.new-write",
    },
  ];
  const catalog = trackedCatalog(entries);
  const handlers = createMcpHandlers(
    catalog,
    { profile: "compact", expose: ["issue", "memory", "sample"] },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  );

  const read = await handlers.callTool("catalog_call", {
    op: "issue.show",
    input: { value: "demo-1" },
  });
  expect(read).toMatchObject({
    ok: true,
    status: "OK",
    result: { value: "demo-1" },
  });
  expect(catalog.calls).toHaveLength(1);
  expect(catalog.admits).toHaveLength(1);
  catalog.calls.length = 0;
  catalog.admits.length = 0;

  const listedWrite = await handlers.callTool("catalog_call", {
    op: "issue.comment",
    input: { value: "hi" },
  });
  expect(listedWrite).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });
  expect(!listedWrite?.ok ? listedWrite?.error.repair : undefined).toContain(
    "issue_comment",
  );

  const unlistedWrite = await handlers.callTool("catalog_call", {
    op: "issue.create",
    input: { value: "new" },
  });
  expect(unlistedWrite).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });
  expect(
    !unlistedWrite?.ok ? unlistedWrite?.error.repair : undefined,
  ).toContain("legacy");

  const dryRunWrite = await handlers.callTool("catalog_call", {
    op: "issue.claim",
    input: { value: "demo-1" },
    dryRun: true,
  });
  expect(dryRunWrite).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });

  const syntheticWrite = await handlers.callTool("catalog_call", {
    op: "sample.new-write",
    input: { value: "boom" },
  });
  expect(syntheticWrite).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });
  expect(
    !syntheticWrite?.ok ? syntheticWrite?.error.repair : undefined,
  ).toContain("legacy");

  expect(catalog.admits).toHaveLength(0);
  expect(catalog.calls).toHaveLength(0);
});

test("compact typed writes keep admission and intent_id retry behaviour", async () => {
  const catalog = trackedCatalog(sampleWorkEntries(), {
    admit: (_blockId, op) => {
      if (op === "memory.add")
        return Promise.reject(
          new ForgeFailure({
            code: "ADMISSION_REQUIRED",
            message: "Admit memory first.",
            retry: "never",
          }),
        );
      return Promise.resolve();
    },
  });
  const handlers = createMcpHandlers(
    catalog,
    { profile: "compact" },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  );

  const admitted = await handlers.callTool("issue_comment", {
    value: "hello",
    intent_id: "retry-1",
  });
  expect(admitted).toMatchObject({ ok: true, status: "OK" });
  expect(catalog.admits).toEqual([
    { blockId: "forge/work", op: "issue.comment" },
  ]);
  expect(catalog.calls).toHaveLength(1);
  const firstRequestId = catalog.calls[0]!.requestId;

  const repeat = await handlers.callTool("issue_comment", {
    value: "hello",
    intent_id: "retry-1",
  });
  expect(repeat).toMatchObject({ ok: true, status: "OK" });
  expect(catalog.calls[1]!.requestId).toBe(firstRequestId);

  const refused = await handlers.callTool("memory_add", { value: "note" });
  expect(refused).toMatchObject({
    ok: false,
    error: { code: "ADMISSION_REQUIRED" },
  });
});

test("compact respects custom prefix, explicit expose, readOnly, foregroundOnly, unadmitted targets, and unknown profile", async () => {
  const entries = [
    ...sampleWorkEntries(),
    {
      ...candidate("sample.fg", { foregroundOnly: true }),
      blockId: "example.org/sample",
      declaredOp: "sample.fg",
    },
    {
      ...candidate("sample.unadmitted", { effects: ["sample:write"] }),
      admitted: false,
      blockId: "example.org/sample",
      declaredOp: "sample.unadmitted",
    },
  ];
  const catalog = trackedCatalog(entries);

  const prefixed = createMcpHandlers(
    catalog,
    { profile: "compact", toolPrefix: "fx", expose: ["issue", "memory"] },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  );
  expect(prefixed.listTools().map((tool) => tool.name)).toContain(
    "fx_issue_comment",
  );
  expect(prefixed.listTools().map((tool) => tool.name)).not.toContain(
    "fx_issue_create",
  );
  const search = await prefixed.callTool("catalog_search", { query: "issue" });
  const rows = (search as { result: { op: string; call: string }[] }).result;
  expect(rows.find((row) => row.op === "issue.comment")?.call).toBe(
    "fx_issue_comment",
  );
  expect(rows.find((row) => row.op === "issue.create")?.call).toContain(
    "legacy",
  );
  const prefixedRefusal = await prefixed.callTool("catalog_call", {
    op: "issue.comment",
    input: { value: "hi" },
  });
  expect(prefixedRefusal).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });
  expect(
    !prefixedRefusal?.ok ? prefixedRefusal?.error.repair : undefined,
  ).toContain("fx_issue_comment");

  const explicit = createMcpHandlers(
    catalog,
    { profile: "compact", expose: ["issue.orient", "issue.show"] },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  );
  const explicitNames = explicit.listTools().map((tool) => tool.name);
  expect(explicitNames).toContain("issue_orient");
  expect(explicitNames).not.toContain("issue_show");
  expect(explicitNames).not.toContain("issue_comment");

  const readOnly = createMcpHandlers(
    catalog,
    { profile: "compact", readOnly: true, expose: ["issue"] },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  );
  expect(readOnly.listTools().map((tool) => tool.name)).not.toContain(
    "issue_comment",
  );
  expect(
    await readOnly.callTool("catalog_call", {
      op: "issue.comment",
      input: { value: "hi" },
    }),
  ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });

  const fg = createMcpHandlers(
    catalog,
    { profile: "compact", expose: ["sample.fg", "sample.unadmitted"] },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  );
  expect(
    await fg.callTool("catalog_call", { op: "sample.fg", input: {} }),
  ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(
    await fg.callTool("catalog_call", {
      op: "sample.unadmitted",
      input: { value: "x" },
    }),
  ).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(catalog.admits).toHaveLength(0);
  expect(catalog.calls).toHaveLength(0);

  expect(() =>
    createMcpHandlers(catalog, {
      profile: "invalid",
    } as unknown as McpExposure),
  ).toThrow(RangeError);
});

test.each([
  ["block.add", "block_add"],
  ["skills.sync", "skills_sync"],
])(
  "compact catalog_call refuses the built-in write %s and names its tool",
  async (op, tool) => {
    const handlers = createMcpHandlers(
      fakeCatalog(sampleWorkEntries()),
      { profile: "compact", toolPrefix: "fx" },
      { compactOperations: COMPACT_MCP_OPERATIONS },
    );
    expect(handlers.listTools().map(({ name }) => name)).toContain(tool);
    expect(
      await handlers.callTool("catalog_call", { op, input: {} }),
    ).toMatchObject({
      ok: false,
      op,
      error: {
        code: "UNAVAILABLE",
        repair: `Call the typed tool ${tool} directly.`,
      },
    });
  },
);

test("compact gives default slots only to shipped blocks and admits custom blocks via mcp.expose", () => {
  const customMemory: McpCandidate = {
    ...candidate("memory.add", {
      stability: "stable",
      effects: ["memory:write"],
      retryKey: true,
    }),
    builtin: false,
    blockId: "forge/memory",
    declaredOp: "memory.add",
  };
  const customCatalog = fakeCatalog([
    ...sampleWorkEntries().filter((entry) => entry.op !== "memory.add"),
    customMemory,
  ]);
  const defaultNames = createMcpHandlers(
    customCatalog,
    { profile: "compact" },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  )
    .listTools()
    .map(({ name }) => name);
  expect(defaultNames).not.toContain("memory_add");
  expect(defaultNames).toContain("issue_renew");

  const exposedNames = createMcpHandlers(
    customCatalog,
    { profile: "compact", expose: ["memory.add"] },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  )
    .listTools()
    .map(({ name }) => name);
  expect(exposedNames).toContain("memory_add");

  const renamedShipped: McpCandidate = {
    ...candidate("ticket.renew", {
      stability: "experimental",
      effects: ["issue:write"],
    }),
    builtin: true,
    blockId: "forge/work",
    declaredOp: "issue.renew",
  };
  const renamedNames = createMcpHandlers(
    fakeCatalog([renamedShipped]),
    { profile: "compact" },
    { compactOperations: COMPACT_MCP_OPERATIONS },
  )
    .listTools()
    .map(({ name }) => name);
  expect(renamedNames).toContain("ticket_renew");
});
