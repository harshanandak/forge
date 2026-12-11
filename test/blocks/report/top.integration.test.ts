import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import type { SurfaceResponse } from "../../../src/surface/result.ts";
import { reportFixture } from "./fixtures.ts";
import { keyFor, ok } from "./probes.ts";

type Cli = (args: string[]) => Promise<SurfaceResponse>;
type Row = Record<string, unknown>;

async function file(cli: Cli, message: string, count: number) {
  for (let seen = 1; seen <= count; seen++) {
    const reply = await cli(["report", "create", message]);
    expect(reply.envelope).toMatchObject({
      ok: true,
      op: "report.create",
      result: { fingerprint: keyFor(message), count: seen },
    });
  }
}

async function top(cli: Cli, input: object = {}) {
  const reply = await cli(["report", "top", "--input", JSON.stringify(input)]);
  expect(reply.envelope).toMatchObject({ ok: true, op: "report.top" });
  return ok(reply.envelope).reports as Row[];
}

test("top-ranks-by-count-bounded", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(async ({ cli }) => {
    const frequent = "Ranked frequent report";
    const middle = "Ranked middle report";
    const rare = "Ranked rare report";
    await file(cli, frequent, 3);
    await file(cli, middle, 2);
    await file(cli, rare, 1);
    const rows = await top(cli, { limit: 2 });
    expect(rows.map((row) => row.fingerprint)).toEqual([
      keyFor(frequent),
      keyFor(middle),
    ]);
    expect(rows.map((row) => row.count)).toEqual([3, 2]);
    for (const row of rows)
      expect(Object.keys(row).sort()).toEqual([
        "code",
        "count",
        "fingerprint",
        "kind",
        "lastSeen",
        "op",
      ]);
    const over = await cli([
      "report",
      "top",
      "--input",
      JSON.stringify({ limit: 101 }),
    ]);
    expect(over.envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
  });
}, 30_000);

test("top-ties-break-by-fingerprint", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(async ({ cli }) => {
    const alpha = "Tie alpha report";
    const omega = "Tie omega report";
    await file(cli, alpha, 1);
    await file(cli, omega, 1);
    const rows = await top(cli, { limit: 10 });
    expect(rows.map((row) => row.fingerprint)).toEqual(
      [keyFor(alpha), keyFor(omega)].sort(),
    );
    expect(rows.map((row) => row.count)).toEqual([1, 1]);
  });
}, 30_000);

test("top-empty-store-ok", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(async ({ cli }) => {
    expect(await top(cli)).toEqual([]);
  });
  expect(existsSync(join(f.device, "records.sqlite"))).toBe(false);
}, 30_000);

test("top-not-mcp-listed-by-default", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(async ({ assembly, options }) => {
    const handlers = createMcpHandlers(
      assembly.mcpCatalog,
      assembly.exposure,
      options,
    );
    expect(handlers.listTools().map(({ name }) => name)).not.toContain(
      "report_top",
    );
    expect(
      await handlers.callTool("catalog_call", {
        op: "report.top",
        input: {},
      }),
    ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
  });
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {},
      mcp: { readOnly: true, expose: ["report.top"] },
    }),
  );
  await f.withAssembly(async ({ assembly, options }) => {
    const handlers = createMcpHandlers(
      assembly.mcpCatalog,
      assembly.exposure,
      options,
    );
    expect(handlers.listTools().map(({ name }) => name)).toContain(
      "report_top",
    );
    expect(
      await handlers.callTool("catalog_call", {
        op: "report.top",
        input: {},
      }),
    ).toMatchObject({ ok: true, op: "report.top", result: { reports: [] } });
  });
}, 30_000);

test("top-defaults-to-20-and-supports-limit-flag", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(async ({ cli }) => {
    for (let index = 0; index < 21; index++)
      await file(
        cli,
        `Default window row ${String.fromCharCode(97 + index).repeat(3)}`,
        1,
      );
    const defaultReply = await cli(["report", "top"]);
    expect(defaultReply.envelope).toMatchObject({ ok: true, op: "report.top" });
    expect((ok(defaultReply.envelope).reports as Row[]).length).toBe(20);
    const flagReply = await cli(["report", "top", "--limit", "2"]);
    expect(flagReply.envelope).toMatchObject({ ok: true, op: "report.top" });
    expect((ok(flagReply.envelope).reports as Row[]).length).toBe(2);
    const zero = await cli(["report", "top", "--limit", "0"]);
    expect(zero.envelope).toMatchObject({
      ok: false,
      error: { code: "INPUT_INVALID" },
    });
  });
}, 30_000);
