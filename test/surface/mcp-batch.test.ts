import { expect, test } from "bun:test";
import { discoveryOperations } from "../../src/surface/discovery.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { success } from "../../src/surface/dispatch.ts";
import { candidate, fakeCatalog } from "./fixtures/catalog.ts";
import type { McpTransportHandlers } from "../../src/ports/mcp-transport.ts";

const echo = { name: "sample_echo", arguments: { value: "one" } };
const skipped = { status: "not_run" };
function setup(callTool: McpTransportHandlers["callTool"], timeout = 1000) {
  const pending = new WeakMap<object, () => Promise<void>>();
  const batch = createMcpHandlers(
    fakeCatalog([]),
    {},
    { batch: { callTool, pending, timeout } },
  );
  return {
    pending,
    run: (calls: unknown[], signal?: AbortSignal) =>
      batch.callTool("catalog_batch", { calls }, signal),
  };
}

test("ordered calls use the same agent admission and preserve the first refusal", async () => {
  const catalog = fakeCatalog([
    candidate(),
    candidate("private.edit", { callers: ["human"] }),
    candidate("sample.write", { effects: ["project:write"] }),
  ]);
  const single = createMcpHandlers(catalog, { readOnly: true });
  const batch = createMcpHandlers(
    catalog,
    { readOnly: true },
    {
      batch: {
        callTool: (...args) => single.callTool(...args),
        pending: new WeakMap(),
      },
    },
  );
  expect(batch.listTools().slice(0, -1)).toEqual([...single.listTools()]);
  for (const name of ["private_edit", "sample_write", "missing"]) {
    const reply = await batch.callTool("catalog_batch", {
      calls: [echo, { name }, echo],
    });
    expect(reply?.ok).toBe(false);
    expect(reply?.result).toMatchObject({
      results: [{ ok: true, result: { value: "one" } }, { ok: false }, skipped],
    });
  }
  expect(catalog.calls.map((call) => call.op)).toEqual([
    "sample.echo",
    "sample.echo",
    "sample.echo",
  ]);
}, 5000);

test("malformed and nested batches are rejected before any side effects", async () => {
  let count = 0;
  const { run } = setup(() => {
    count++;
    return Promise.resolve(undefined);
  });
  for (const calls of [
    [],
    Array(9).fill(echo),
    [echo, { name: "catalog_call", arguments: { op: "catalog.batch" } }],
    [echo, { name: "catalog_batch" }],
    [echo, { name: "x", arguments: 42 }],
    [null],
  ]) {
    expect((await run(calls))?.ok).toBe(false);
  }
  expect(count).toBe(0);
}, 5000);

test("a later failure preserves delivery confirmation for the returned write", async () => {
  let delivered = false;
  const first = success("sample.echo", 1);
  const { pending, run } = setup((name) =>
    Promise.resolve(name === echo.name ? first : undefined),
  );
  pending.set(first, () => {
    delivered = true;
    return Promise.resolve();
  });
  const reply = await run([echo, { name: "missing" }, echo]);
  expect(delivered).toBe(false);
  await pending.get(reply!)!();
  expect(delivered).toBe(true);
}, 5000);

test("escaped text and structured output share one byte budget", async () => {
  let count = 0;
  const { run } = setup(() =>
    Promise.resolve(
      success("sample.echo", ++count === 1 ? "ok" : '"'.repeat(60000)),
    ),
  );
  const reply = await run([echo, echo, echo]);
  expect(count).toBe(2);
  expect(reply?.result).toEqual({
    results: [
      success("sample.echo", "ok"),
      { status: "finished", ok: true, omitted: true },
      skipped,
    ],
  });
  expect(
    Buffer.byteLength(
      JSON.stringify({
        content: [{ type: "text", text: JSON.stringify(reply) }],
        structuredContent: reply,
      }),
    ),
  ).toBeLessThanOrEqual(256 * 1024);
}, 5000);

for (const cancel of [true, false]) {
  test(
    cancel
      ? "cancellation interrupts a pending call"
      : "deadline interrupts a pending call",
    async () => {
      const controller = new AbortController();
      let count = 0;
      let active: AbortSignal | undefined;
      const { run } = setup(
        async (_name, _args, signal) => {
          if (++count === 1) return success("sample.echo", 1);
          active = signal;
          if (cancel) controller.abort();
          return new Promise<never>(() => {});
        },
        cancel ? 1000 : 30,
      );
      const reply = await run([echo, echo, echo], controller.signal);
      expect(active?.aborted).toBe(true);
      expect(reply?.result).toEqual({
        results: [
          success("sample.echo", 1),
          { status: "outcome_unknown" },
          skipped,
        ],
      });
      expect(count).toBe(2);
    },
    5000,
  );
}

test("an already cancelled signal stops before any call without an unhandled rejection", async () => {
  const controller = new AbortController();
  controller.abort();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  let count = 0;
  const { run } = setup(() => {
    count++;
    return Promise.resolve(success("sample.echo", 1));
  });
  process.on("unhandledRejection", onUnhandled);
  try {
    const reply = await run([echo, echo], controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(count).toBe(0);
    expect(reply).toMatchObject({
      ok: false,
      error: { code: "BATCH_STOPPED", message: "Cancelled." },
      op: "catalog.batch",
      result: { results: [skipped, skipped] },
    });
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}, 5000);

test("eight calls forward arguments and abort signals sequentially", async () => {
  let active = false;
  const seen: unknown[] = [];
  const { run } = setup(async (name, args, signal) => {
    expect(name).toBe(echo.name);
    expect(signal?.aborted).toBe(false);
    expect(active).toBe(false);
    active = true;
    await Promise.resolve();
    seen.push(args);
    active = false;
    return success("sample.echo", args);
  });
  const calls = Array.from({ length: 8 }, (_, value) => ({
    name: echo.name,
    arguments: { value },
  }));
  const answer = await run(calls);
  expect(answer?.ok).toBe(true);
  expect(seen).toEqual(calls.map((call) => call.arguments));
  expect(answer?.result).toEqual({
    results: seen.map((item) => success("sample.echo", item)),
  });
}, 5000);

test("catalog.batch is declared, described, and projected only for enabled MCP", async () => {
  const entry = discoveryOperations.find(({ op }) => op === "catalog.batch");
  expect(entry?.declaration.input).toBe("catalog/batch.input.schema.json");
  const off = createMcpHandlers(fakeCatalog([]));
  expect(off.listTools().some(({ name }) => name === "catalog_batch")).toBe(
    false,
  );
  expect(
    await off.callTool("catalog_batch", { calls: [echo] }),
  ).toBeUndefined();
  const on = createMcpHandlers(
    fakeCatalog([]),
    {},
    {
      batch: {
        pending: new WeakMap(),
        callTool: (...args) => off.callTool(...args),
      },
    },
  );
  expect(
    (await on.callTool("catalog_describe", { op: "catalog.batch" }))?.result,
  ).toMatchObject({ op: "catalog.batch", inputSchema: entry!.inputSchema });
  expect(on.listTools().at(-1)?.inputSchema).toEqual(entry!.inputSchema);
}, 5000);
