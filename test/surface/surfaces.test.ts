import { expect, test } from "bun:test";
import { runCli } from "../../src/surface/cli.ts";
import { runHook } from "../../src/surface/hook.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import { exitCode, failure } from "../../src/surface/result.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";
import { SchemaRegistry } from "../../src/contract/schema.ts";
import { PassThrough } from "node:stream";
import { runCommand } from "../../src/surface/command.ts";

test("catalog_call enforces exposure filters without blocking budget overflow", async () => {
  const catalog = fakeCatalog([
    candidate("sample.allowed"),
    candidate("sample.hidden"),
    candidate("sample.private", { callers: ["human"] }),
    candidate("sample.experimental", { stability: "experimental" }),
  ]);
  for (const [exposure, op] of [
    [{ expose: ["sample.allowed"] }, "sample.hidden"],
    [{}, "sample.private"],
    [{}, "sample.experimental"],
  ] as const) {
    const handlers = createMcpHandlers(catalog, exposure);
    expect(await handlers.callTool("catalog_call", { op })).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  }
  expect(catalog.calls).toHaveLength(0);
  for (const budget of [0, 1]) {
    const handlers = createMcpHandlers(catalog, { budget });
    expect(handlers.listTools().map((tool) => tool.name)).not.toContain(
      "sample_hidden",
    );
    const listed = await handlers.callTool("catalog_list", {});
    expect(listed?.ok ? listed.result : undefined).toContainEqual({
      op: "sample.hidden",
      summary: "Run sample.hidden",
    });
    const full = await handlers.callTool("catalog_list", { full: true });
    expect(full?.ok ? full.result : undefined).toContainEqual(
      candidate("sample.hidden"),
    );
    expect(
      await handlers.callTool("catalog_describe", { op: "sample.hidden" }),
    ).toMatchObject({
      ok: true,
      result: { op: "sample.hidden" },
    });
    expect(
      await handlers.callTool("catalog_call", {
        op: "sample.hidden",
        input: { value: "overflow" },
      }),
    ).toMatchObject({
      ok: true,
      op: "sample.hidden",
      result: { value: "overflow" },
    });
  }
  expect(catalog.calls).toHaveLength(2);
  expect(
    await createMcpHandlers(catalog, {
      expose: ["sample.experimental"],
      budget: 0,
    }).callTool("catalog_call", { op: "sample.experimental" }),
  ).toMatchObject({ ok: true });
  expect(
    await createMcpHandlers(catalog, { expose: ["sample.allowed"] }).callTool(
      "catalog_call",
      { op: "sample.allowed" },
    ),
  ).toMatchObject({ ok: true });
}, 30_000);

test("scoped CLI help includes the built-in catalog declarations", async () => {
  const catalog = fakeCatalog();
  for (const argv of [
    ["catalog", "--help"],
    ["catalog.list", "--help"],
    ["catalog", "list", "--help"],
  ]) {
    const reply = await runCli(catalog, argv);
    expect(reply.envelope).toMatchObject({
      ok: true,
      result: {
        operations:
          argv.length === 2 && argv[0] === "catalog"
            ? [
                { op: "catalog.describe" },
                { op: "catalog.list" },
                { op: "catalog.search" },
                { op: "catalog.batch" },
                { op: "catalog.call" },
              ]
            : [{ op: "catalog.list" }],
      },
    });
    expect(reply.stdout).not.toContain("sample.echo");
  }
  expect(catalog.calls).toHaveLength(0);
}, 30_000);

test("CLI positionals follow declaration args rather than schema order", async () => {
  const entry = candidate("sample.ordered", { args: ["count", "value"] });
  const catalog = fakeCatalog([entry]);
  expect(
    (await runCli(catalog, [entry.op, "2", "hello"])).envelope,
  ).toMatchObject({
    ok: true,
    result: { count: 2, value: "hello" },
  });
}, 30_000);

test("CLI refuses positionals when no args are declared and explains the alternative", async () => {
  const { args: _args, ...declaration } = candidate().declaration;
  const catalog = fakeCatalog([{ ...candidate(), declaration }]);
  const reply = await runCli(catalog, ["sample.echo", "hello"]);
  expect(reply.envelope).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
  expect(reply.stdout).toContain("--input");
  expect(catalog.calls).toHaveLength(0);
  expect(
    (await runCli(catalog, ["sample.echo", "--value", "hello"])).envelope.ok,
  ).toBe(true);
}, 30_000);

test("unadmitted operations stay out of discovery but named calls reach admission refusal", async () => {
  const entry = { ...candidate("pending.inspect"), admitted: false };
  const refusal = {
    ...failure("ADMISSION_REQUIRED", "Run block admit pending."),
    status: "INCOMPLETE" as const,
  };
  const catalog = fakeCatalog([entry], refusal);
  const displayed = {
    ...refusal,
    error: { ...refusal.error, disposition: { retry: "unsafe" as const } },
  };
  expect((await runCli(catalog, ["--help"])).stdout).not.toContain(entry.op);
  expect((await runCli(catalog, ["catalog.list"])).stdout).not.toContain(
    entry.op,
  );
  expect(
    (await runCli(catalog, ["catalog.describe", "--op", entry.op])).envelope,
  ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
  expect((await runCli(catalog, ["pending.inspec"])).stdout).not.toContain(
    '"pending.inspect"',
  );
  expect(
    createMcpHandlers(catalog)
      .listTools()
      .some((tool) => tool.name === "pending_inspect"),
  ).toBe(false);
  expect(catalog.calls).toHaveLength(0);
  const handlers = createMcpHandlers(catalog, { budget: 0 });
  expect(await handlers.callTool("catalog_list", {})).toMatchObject({
    ok: true,
  });
  expect(
    JSON.stringify(await handlers.callTool("catalog_list", {})),
  ).not.toContain(entry.op);
  expect(
    await handlers.callTool("catalog_describe", { op: entry.op }),
  ).toMatchObject({
    ok: false,
    error: { code: "UNKNOWN_COMMAND" },
  });
  expect(await handlers.callTool("catalog_call", { op: entry.op })).toEqual(
    displayed,
  );
  expect((await runCli(catalog, [entry.op, "--input", "{}"])).envelope).toEqual(
    displayed,
  );
  expect(
    (
      await runCli(catalog, [
        "catalog.call",
        "--input",
        JSON.stringify({ op: entry.op }),
      ])
    ).envelope,
  ).toEqual(displayed);
  expect(catalog.calls).toHaveLength(3);
}, 30_000);

test("a new catalog entry appears in help, describe and MCP with no surface changes", async () => {
  const catalog = fakeCatalog([candidate("fresh.inspect")]);
  expect((await runCli(catalog, ["fresh", "--help"])).stdout).toContain(
    "fresh inspect",
  );
  expect(
    (await runCli(catalog, ["catalog", "describe", "fresh.inspect"])).envelope,
  ).toMatchObject({ ok: true, result: { op: "fresh.inspect" } });
  expect(
    createMcpHandlers(catalog)
      .listTools()
      .map((t) => t.name),
  ).toContain("fresh_inspect");
  expect(catalog.calls).toHaveLength(0);
}, 30_000);

test("argv maps schema fields, kebab flags, JSON input and dry-run without flag leaks", async () => {
  const catalog = fakeCatalog();
  const reply = await runCli(catalog, [
    "--json",
    "sample",
    "echo",
    "hello",
    "--count=2",
    "--pre-release",
    "--dry-run",
  ]);
  expect(reply.envelope).toMatchObject({
    ok: true,
    result: { value: "hello", count: 2, preRelease: true },
  });
  expect(catalog.calls[0]).toMatchObject({
    caller: "agent",
    dryRun: true,
    input: { value: "hello", count: 2, preRelease: true },
  });
  expect(
    (await runCli(catalog, ["sample.echo", "--input", '{"value":"--text"}']))
      .envelope,
  ).toMatchObject({ ok: true, result: { value: "--text" } });
  expect(
    (await runCli(catalog, ["sample.echo", "--", "--text"])).envelope,
  ).toMatchObject({ ok: true, result: { value: "--text" } });
  for (const args of [
    ["sample.echo", "x", "--nope"],
    ["sample.echo", "--input"],
    ["sample.echo", "x", "--count", "oops"],
    ["sample.echo", "--input", "{}", "x"],
  ]) {
    expect((await runCli(catalog, args)).exitCode).toBe(6);
  }
}, 30_000);

test("MCP output schemas describe the full shared envelope", () => {
  const base = candidate();
  const handlers = createMcpHandlers(
    fakeCatalog([
      {
        ...base,
        outputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
      },
    ]),
  );
  const tool = handlers.listTools().find((t) => t.name === "sample_echo");
  const registry = new SchemaRegistry([
    { $id: "urn:tool", ...tool?.outputSchema },
  ]);
  expect(
    registry.validate("urn:tool", {
      ok: true,
      op: base.op,
      status: "OK",
      result: { value: "hello" },
      warnings: [],
    }),
  ).toEqual([]);
  expect(
    registry.validate("urn:tool", failure("NOT_FOUND", "Missing")),
  ).toEqual([]);
  expect(
    registry.validate("urn:tool", { value: "hello" }).length,
  ).toBeGreaterThan(0);
}, 30_000);

test("command entry routes hook stdin, version and absent transport into observable exits", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors = new PassThrough();
  let stdout = "";
  let stderr = "";
  output.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  errors.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const options = {
    catalog: fakeCatalog(),
    version: "1.2.3",
    input,
    output,
    errorOutput: errors,
  };
  expect(await runCommand(["--version"], options)).toBe(0);
  expect(stdout).toBe("1.2.3\n");
  stdout = "";
  input.end('{"value":"from stdin"}');
  expect(await runCommand(["--hook", "sample.echo"], options)).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({
    ok: true,
    result: { value: "from stdin" },
  });
  stdout = "";
  expect(await runCommand(["--mcp"], options)).toBe(1);
  expect(stdout).toBe("");
  expect(JSON.parse(stderr)).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });
  input.destroy();
  output.destroy();
  errors.destroy();
}, 30_000);

test("05538ad7: failures retain their full envelope and contract exit, batches stay enveloped", async () => {
  for (const [code, exit] of [
    ["NOT_FOUND", 3],
    ["REVISION_CONFLICT", 4],
    ["INPUT_INVALID", 6],
    ["INTERNAL", 1],
  ] as const) {
    const answer = failure(code, "Refused", ["sample.echo"]);
    const catalog = fakeCatalog([candidate()], answer);
    const cli = await runCli(catalog, ["sample", "echo", "x"]);
    const hook = await runHook(catalog, "sample.echo", chunks('{"value":"x"}'));
    const mcp = await createMcpHandlers(catalog).callTool("sample_echo", {
      value: "x",
    });
    const displayed = {
      ...answer,
      error: { ...answer.error, disposition: { retry: "unsafe" as const } },
    };
    expect(JSON.parse(cli.stdout)).toEqual(displayed);
    expect(hook.envelope).toEqual(displayed);
    expect(mcp).toEqual(displayed);
    expect(cli.exitCode).toBe(exit);
    expect(hook.exitCode).toBe(exit);
    expect(exitCode(answer)).toBe(exit);
  }
  const batch = {
    ok: true as const,
    op: "sample.echo",
    status: "OK" as const,
    result: { count: 2, results: [{ ok: true }, { ok: true }] },
    warnings: [],
  };
  expect(
    (await runCli(fakeCatalog([candidate()], batch), ["sample.echo"])).envelope,
  ).toEqual(batch);
  expect(
    exitCode({
      ...failure("PROVIDER_MISSING", "Unavailable"),
      status: "INCOMPLETE",
    }),
  ).toBe(2);
}, 30_000);

test("stable budget is configurable; discovery preserves human and read-only boundaries", async () => {
  const entries = Array.from({ length: 45 }, (_, i) =>
    candidate(`sample.op${i}`),
  );
  entries.push(
    candidate("sample.private", { callers: ["human"] }),
    candidate("sample.experimental", { stability: "experimental" }),
    candidate("sample.write", { effects: ["external:network"] }),
  );
  const catalog = fakeCatalog(entries);
  const handlers = createMcpHandlers(catalog);
  const coreTools = discoveryOperations
    .filter(
      ({ op, declaration }) =>
        op !== "catalog.batch" && declaration.callers.includes("agent"),
    )
    .map(({ op }) => op.replaceAll(".", "_"));
  expect(handlers.listTools()).toHaveLength(40 + coreTools.length);
  expect(
    handlers
      .listTools()
      .some(
        (t) => t.name === "sample_private" || t.name === "sample_experimental",
      ),
  ).toBe(false);
  expect(
    createMcpHandlers(catalog, { budget: 0 })
      .listTools()
      .map(({ name }) => name)
      .sort(),
  ).toEqual(coreTools.sort());
  expect(coreTools).not.toContain("store_reinit");
  expect(
    (await handlers.callTool("catalog_call", { op: "sample.op44", input: {} }))
      ?.ok,
  ).toBe(true);
  expect(
    (await handlers.callTool("catalog_call", { op: "sample.op9", input: {} }))
      ?.ok,
  ).toBe(true);
  expect(
    (await handlers.callTool("catalog_call", { op: "sample.private" }))?.ok,
  ).toBe(false);
  expect(
    (await handlers.callTool("catalog_describe", { op: "sample.private" }))?.ok,
  ).toBe(false);
  expect(
    JSON.stringify(await handlers.callTool("catalog_list", {})),
  ).not.toContain("sample.private");
  const readonly = createMcpHandlers(catalog, { readOnly: true });
  expect(
    await readonly.callTool("catalog_call", { op: "sample.write" }),
  ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
  const write = createMcpHandlers(catalog, {
    expose: ["sample.write"],
  }).listTools()[0];
  expect(write?.annotations).toMatchObject({
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  });
  expect(await handlers.callTool("missing_tool", {})).toBeUndefined();
  expect(() => createMcpHandlers(catalog, { budget: -1 })).toThrow();
}, 30_000);

test("generic text, suggestions and bounded hook stdin preserve actionable failures", async () => {
  const catalog = fakeCatalog();
  const typo = await runCli(catalog, ["sample", "echp"]);
  expect(typo.envelope).toMatchObject({
    ok: false,
    error: { suggest: ["sample.echo"] },
  });
  expect(
    (await runCli(catalog, ["sample.echo", "hello", "--text"])).stdout,
  ).toContain("value: hello");
  expect(
    (await runHook(catalog, "sample.echo", chunks("invalid"))).exitCode,
  ).toBe(6);
  expect(
    (await runHook(catalog, "sample.echo", chunks("{}"), {}, 1)).envelope,
  ).toMatchObject({ ok: false, error: { code: "LIMIT_EXCEEDED" } });
  expect(
    (await runHook(catalog, "sample.echo", chunks('{"value":"✓"}'))).envelope,
  ).toMatchObject({ ok: true, result: { value: "✓" } });
}, 30_000);

async function* chunks(text: string): AsyncIterable<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  for (const byte of bytes) yield await Promise.resolve(Uint8Array.of(byte));
}

for (const transport of ["mcp", "unadmitted-cli"] as const) {
  test(`catalog calls refuse foreground targets before context validation through ${transport}`, async () => {
    const catalog = fakeCatalog([
      {
        ...candidate("sample.echo", { foregroundOnly: true }),
        admitted: transport === "mcp",
      },
    ]);
    const input = {
      op: "sample.echo",
      context: {
        actor: { kind: "human", id: { value: "private-context-marker" } },
      },
    };
    const answer =
      transport === "mcp"
        ? await createMcpHandlers(catalog).callTool("catalog_call", input)
        : (
            await runCli(catalog, [
              "catalog",
              "call",
              "--input",
              JSON.stringify(input),
            ])
          ).envelope;
    expect(answer).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(JSON.stringify(answer)).not.toContain("private-context-marker");
    expect(catalog.calls).toHaveLength(0);
  }, 30_000);
}

test("catalog_search finds an operation beyond the MCP budget and catalog_call runs it", async () => {
  const catalog = fakeCatalog([
    candidate("sample.alpha"),
    {
      ...candidate("sample.zeta"),
      docs: {
        title: "Archive widget",
        summary: "Archive stale widgets cleanly.\nExtra detail.",
        description: "Supports dry-run archival for custom blocks.",
      },
    },
  ]);
  const handlers = createMcpHandlers(catalog, { budget: 1 });
  expect(handlers.listTools().map((tool) => tool.name)).not.toContain(
    "sample_zeta",
  );
  const searched = await handlers.callTool("catalog_search", {
    query: "archive widgets",
    limit: 5,
  });
  expect(searched).toMatchObject({
    ok: true,
    op: "catalog.search",
    result: [
      {
        op: "sample.zeta",
        summary: "Archive stale widgets cleanly.",
        effects: [],
        call: 'catalog.call { op: "sample.zeta" }',
      },
    ],
  });
  const first = (searched?.ok ? searched.result : []) as Array<{
    op: string;
    inputSchema?: unknown;
  }>;
  expect(first[0]?.inputSchema).toBeUndefined();
  expect(
    await handlers.callTool("catalog_call", {
      op: first[0]!.op,
      input: { value: "ran" },
    }),
  ).toMatchObject({
    ok: true,
    op: "sample.zeta",
    result: { value: "ran" },
  });
}, 30_000);

test("catalog_search names catalog commands directly because catalog_call refuses them", async () => {
  const handlers = createMcpHandlers(fakeCatalog([]), { budget: 0 });
  const searched = await handlers.callTool("catalog_search", {
    query: "catalog",
    limit: 20,
  });
  const found = (
    (searched?.ok ? searched.result : []) as Array<{ op: string; call: string }>
  ).filter((item) => item.op.startsWith("catalog."));
  expect(found.map((item) => item.op).sort()).toEqual([
    "catalog.batch",
    "catalog.call",
    "catalog.describe",
    "catalog.list",
    "catalog.search",
  ]);
  for (const item of found) {
    expect(item.call).toBe(item.op);
    expect(
      await handlers.callTool("catalog_call", { op: item.op, input: {} }),
    ).toMatchObject({ ok: false, error: { code: "INPUT_INVALID" } });
  }
}, 30_000);

test("catalog_search enforces visibility, readOnly, caller and admission rules", async () => {
  const catalog = fakeCatalog([
    candidate("sample.allowed"),
    candidate("sample.hidden"),
    {
      ...candidate("sample.mutating"),
      declaration: {
        ...candidate("sample.mutating").declaration,
        effects: ["sample:write"],
      },
    },
    candidate("sample.private", { callers: ["human"] }),
    { ...candidate("sample.unadmitted"), admitted: false },
  ]);
  const exposed = createMcpHandlers(catalog, {
    expose: ["sample.allowed", "sample.mutating", "sample.private"],
    readOnly: true,
  });
  const searched = await exposed.callTool("catalog_search", {
    query: "sample",
    limit: 20,
  });
  const ops = (
    (searched?.ok ? searched.result : []) as Array<{ op: string }>
  ).map((item) => item.op);
  expect(ops).toContain("sample.allowed");
  expect(ops).not.toContain("sample.hidden");
  expect(ops).not.toContain("sample.mutating");
  expect(ops).not.toContain("sample.private");
  expect(ops).not.toContain("sample.unadmitted");
  const listResult = await exposed.callTool("catalog_list", {});
  const listedOps = new Set(
    ((listResult?.ok ? listResult.result : []) as Array<{ op: string }>).map(
      (item) => item.op,
    ),
  );
  for (const op of ops) expect(listedOps.has(op)).toBe(true);
}, 30_000);

test("catalog_search refuses empty queries, returns empty on no match, caps output and ranks deterministically", async () => {
  const many = Array.from({ length: 25 }, (_, i) => ({
    ...candidate(`sample.item-${String(i).padStart(2, "0")}`),
    docs: {
      title: `Item ${i}`,
      summary: "Widget batch helper.",
      ...(i === 12 ? { description: "Matches zebra token in docs." } : {}),
    },
  }));
  const catalog = fakeCatalog([
    ...many,
    {
      ...candidate("custom.renamed"),
      declaredOp: "vendor.special",
      docs: {
        title: "Custom helper",
        summary: "Handles custom block task.",
      },
    },
  ]);
  const handlers = createMcpHandlers(catalog, { budget: 0 });
  for (const query of ["", "   "]) {
    expect(await handlers.callTool("catalog_search", { query })).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
  }
  expect(
    await handlers.callTool("catalog_search", { query: "nonexistentzzz" }),
  ).toMatchObject({
    ok: true,
    op: "catalog.search",
    result: [],
  });
  expect(
    await handlers.callTool("catalog_search", { query: "!!!" }),
  ).toMatchObject({
    ok: true,
    op: "catalog.search",
    result: [],
  });
  const docMatch = await handlers.callTool("catalog_search", {
    query: "zebra",
  });
  expect(
    ((docMatch?.ok ? docMatch.result : []) as Array<{ op: string }>).map(
      (item) => item.op,
    ),
  ).toEqual(["sample.item-12"]);
  const declaredMatch = await handlers.callTool("catalog_search", {
    query: "vendor",
  });
  expect(declaredMatch).toMatchObject({
    ok: true,
    result: [
      {
        op: "custom.renamed",
        declaredOp: "vendor.special",
      },
    ],
  });
  const cappedDefault = await handlers.callTool("catalog_search", {
    query: "widget",
  });
  expect(
    (cappedDefault?.ok ? cappedDefault.result : []) as unknown[],
  ).toHaveLength(10);
  const cappedMax = await handlers.callTool("catalog_search", {
    query: "widget",
    limit: 20,
  });
  expect((cappedMax?.ok ? cappedMax.result : []) as unknown[]).toHaveLength(20);
  expect(
    await handlers.callTool("catalog_search", { query: "widget", limit: 21 }),
  ).toMatchObject({
    ok: false,
    error: { code: "INPUT_INVALID" },
  });
  const secondRun = await handlers.callTool("catalog_search", {
    query: "widget",
    limit: 20,
  });
  expect(secondRun).toEqual(cappedMax);
}, 30_000);

test("former names dispatch only the current operation on both surfaces", async () => {
  const catalog = fakeCatalog([
    candidate("sample.echo", { formerly: ["sample.old"] }),
  ]);
  const handlers = createMcpHandlers(catalog, { expose: ["sample.echo"] });
  expect(
    handlers
      .listTools()
      .map((t) => t.name)
      .filter((n) => n.startsWith("sample_")),
  ).toEqual(["sample_echo"]);
  const listing = await handlers.callTool("catalog_list", {});
  expect(listing?.ok && JSON.stringify(listing.result)).not.toContain(
    "sample.old",
  );
  for (const result of [
    (await runCli(catalog, ["sample", "old", "hello"])).envelope,
    await handlers.callTool("sample_old", { value: "hello" }),
    await handlers.callTool("catalog_call", {
      op: "sample.old",
      input: { value: "hello" },
    }),
  ]) {
    expect(result).toMatchObject({
      ok: true,
      op: "sample.echo",
      result: { value: "hello" },
    });
    expect(result?.warnings[0]?.message).toContain("sample.echo");
  }
  expect(catalog.calls.map((c) => c.op)).toEqual(
    Array<string>(3).fill("sample.echo"),
  );
}, 5000);

test("former names cannot bypass MCP exposure or compact write restrictions", async () => {
  const catalog = fakeCatalog([
    candidate("sample.echo", {
      formerly: ["sample.old"],
      effects: ["sample:write"],
    }),
  ]);
  const hidden = createMcpHandlers(catalog, { expose: ["sample.old"] });
  expect(await hidden.callTool("sample_old", {})).toBeUndefined();
  expect(
    await hidden.callTool("catalog_call", { op: "sample.old" }),
  ).toMatchObject({ ok: false });
  const compact = createMcpHandlers(catalog, { profile: "compact" });
  expect(
    await compact.callTool("catalog_call", { op: "sample.old" }),
  ).toMatchObject({ ok: false, op: "sample.echo" });
  expect(catalog.calls).toHaveLength(0);
}, 5000);

test("renamed former CLI calls keep value output clean and warn on stderr", async () => {
  const catalog = fakeCatalog([
    {
      ...candidate("local.echo", { formerly: ["sample.old"] }),
      declaredOp: "sample.echo",
      rename: { sample: "local" },
      outputSchema: { "x-cli-output": "value" },
    },
  ]);
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  expect(
    await runCommand(["local.old", "hello"], {
      catalog,
      version: "1.0.0",
      output,
      errorOutput,
    }),
  ).toBe(0);
  expect(String(output.read())).toBe('{"value":"hello"}\n');
  expect(String(errorOutput.read())).toContain("local.echo");
}, 5000);

test("hook resolves a former operation before dispatch", async () => {
  const catalog = fakeCatalog([
    candidate("sample.echo", { formerly: ["sample.old"] }),
  ]);
  const answer = await runHook(
    catalog,
    "sample.old",
    chunks('{"value":"hello"}'),
  );
  expect(answer.envelope).toMatchObject({
    ok: true,
    op: "sample.echo",
    warnings: [{ code: "OPERATION_DEPRECATED" }],
  });
}, 5000);

test("MCP refuses former foreground names before catalog call validation", async () => {
  const catalog = fakeCatalog([
    candidate("sample.echo", {
      formerly: ["sample.old"],
      foregroundOnly: true,
    }),
  ]);
  const handlers = createMcpHandlers(catalog);
  for (const op of ["sample.echo", "sample.old"])
    expect(await handlers.callTool("catalog_call", { op })).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
  expect(catalog.calls).toHaveLength(0);
}, 5000);

test("former CLI names keep text output and name the command to type", async () => {
  const catalog = {
    ...fakeCatalog([
      candidate("sample.echo-list", {
        cli: "sample.echo.list",
        formerly: ["sample.old"],
      }),
    ]),
    textLines: () => ["plain line"],
  };
  const answer = await runCli(catalog, ["sample", "old", "hello", "--text"]);
  expect(answer.stdout).toBe("plain line\n");
  expect(answer.stderr).toContain("Use sample.echo.list.");
  for (const args of [["hello"], ["hello", "--json"], []]) {
    const { stderr } = await runCli(catalog, ["sample", "old", ...args]);
    expect(stderr).toContain("Use sample.echo.list.");
  }
}, 5000);

for (const output of ["text", "value", "pretty"])
  test(`a ${output} answer still shows notes about waiting edits`, async () => {
    const entry = {
      ...candidate(),
      outputSchema: { "x-cli-output": output },
    };
    const catalog = {
      ...fakeCatalog([entry], {
        ok: true,
        op: entry.op,
        status: "OK",
        result: "hello",
        warnings: [],
        local: [{ message: "Q6 sent." }],
      }),
      textLines: () => ["plain line"],
    };
    const answer = await runCli(catalog, ["sample", "echo", "hello"]);
    expect(answer.stderr).toBe("Q6 sent.\n");
  }, 5000);
