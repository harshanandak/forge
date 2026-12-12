import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { reportFixture, withDeviceReportState } from "./fixtures.ts";
import { namespace, summary } from "./probes.ts";

setDefaultTimeout(30_000);

const habitLines = [
  "- If Forge fails, is wrong or confusing, or lacks a capability, file `report.create` once per distinct problem, then continue.",
  "- If Forge cannot run, append one v1 JSONL line to `<deviceRoot>/report-fallback.jsonl`.",
] as const;

function fingerprintFor(
  message: string,
  kind: "bug" | "wrong" | "suggest" | "missing",
): string {
  return `fp1:${createHash("sha256")
    .update(JSON.stringify(["fp1", "report.create", "unknown", kind, message]))
    .digest("hex")}`;
}

async function reportRows(device: string) {
  return withDeviceReportState(device, async (state) => {
    const owner = await state.open(false);
    return (owner?.list(namespace) ?? []).filter((row) =>
      row.key.startsWith("fp1:"),
    );
  });
}

test("agent-instructions-contain-report-habit-once", () => {
  const repo = resolve(import.meta.dirname, "../../..");
  for (const file of [
    "templates/delivery/skills/forge-loop/SKILL.md",
    "src/blocks/report/README.md",
  ]) {
    const text = readFileSync(join(repo, file), "utf8");
    for (const line of habitLines)
      expect(text.split(line).length - 1, `${file} habit line`).toBe(1);
  }
  const skill = readFileSync(
    join(repo, "templates/delivery/skills/forge-loop/SKILL.md"),
    "utf8",
  );
  const fallbackLine = skill
    .split("\n")
    .find((line) => line.includes("report-fallback.jsonl"));
  expect(fallbackLine).toContain(
    "Leave out credentials, project names, paths, and file contents",
  );
});

test("mcp-lists-report-create-by-default-not-in-readonly", async () => {
  using f = reportFixture();
  const writeConfig = (mcp?: object) =>
    writeFileSync(
      f.config,
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {},
        ...(mcp === undefined ? {} : { mcp }),
      }),
    );
  writeConfig();
  await f.withAssembly(async ({ assembly, options }) => {
    const handlers = createMcpHandlers(
      assembly.mcpCatalog,
      assembly.exposure,
      options,
    );
    const names = handlers.listTools().map(({ name }) => name);
    expect(names).toContain("report_create");
    for (const name of [
      "report_configure",
      "report_share",
      "report_sharing",
      "report_preview",
      "report_show",
      "report_top",
    ])
      expect(names).not.toContain(name);
    expect(
      await handlers.callTool("report_create", { message: summary }),
    ).toMatchObject({ ok: true, op: "report.create" });
  });
  for (const mcp of [{ expose: ["report_show"] }, { expose: [] }]) {
    writeConfig(mcp);
    await f.withAssembly(async ({ assembly, options }) => {
      const handlers = createMcpHandlers(
        assembly.mcpCatalog,
        assembly.exposure,
        options,
      );
      expect(handlers.listTools().map(({ name }) => name)).toContain(
        "report_create",
      );
      expect(
        await handlers.callTool("report_create", { message: summary }),
      ).toMatchObject({ ok: true, op: "report.create" });
    });
  }
  const rowsBeforeReadOnly = (await reportRows(f.device)).length;
  writeConfig({ readOnly: true });
  await f.withAssembly(async ({ assembly, options }) => {
    const handlers = createMcpHandlers(
      assembly.mcpCatalog,
      assembly.exposure,
      options,
    );
    expect(handlers.listTools().map(({ name }) => name)).not.toContain(
      "report_create",
    );
    expect(
      await handlers.callTool("catalog_call", {
        op: "report.create",
        input: { message: summary },
      }),
    ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
    expect(
      await handlers.callTool("report_create", { message: summary }),
    ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
  });
  expect((await reportRows(f.device)).length).toBe(rowsBeforeReadOnly);
});

test("bare-report-line-creates-report", async () => {
  using f = reportFixture();
  f.configure({});
  const message = "Bare fixture report line";
  const key = fingerprintFor(message, "wrong");
  await f.withAssembly(async ({ cli }) => {
    const reply = await cli(["report", message, "--kind", "wrong"]);
    expect(reply.envelope).toMatchObject({
      ok: true,
      op: "report.create",
      result: { fingerprint: key, count: 1 },
    });
  });
  const rows = await reportRows(f.device);
  expect(rows.map((row) => row.key)).toEqual([key]);
  expect(rows[0]?.value).toMatchObject({
    fingerprint: key,
    kind: "wrong",
    op: "report.create",
    code: "unknown",
    summary: message,
    count: 1,
  });
});

test("bare-report-shorthand-table", async () => {
  using f = reportFixture();
  f.configure({});
  const message = "Build is red";
  await f.withAssembly(async ({ cli }) => {
    const bare = await cli(["report", message]);
    expect(bare.envelope).toMatchObject({
      ok: true,
      op: "report.create",
      result: { fingerprint: fingerprintFor(message, "bug"), count: 1 },
    });
    const declared = await cli(["report", "create", message]);
    expect(declared.envelope).toMatchObject({
      ok: true,
      op: "report.create",
      result: { fingerprint: fingerprintFor(message, "bug"), count: 2 },
    });
    const mixed = await cli([
      "report",
      message,
      "--input",
      JSON.stringify({ message: "other" }),
    ]);
    expect(mixed.envelope).toMatchObject({
      ok: false,
      error: {
        code: "INPUT_INVALID",
        message: "Do not mix --input with operation arguments.",
      },
    });
  });
  const rows = await reportRows(f.device);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatchObject({ summary: message });
});

test("bare-report-verb-still-wins", async () => {
  using f = reportFixture();
  f.configure({});
  await f.withAssembly(async ({ cli }) => {
    const reply = await cli(["report", "top"]);
    expect(reply.envelope).toMatchObject({
      ok: true,
      op: "report.top",
      result: { reports: [] },
    });
  });
  expect(await reportRows(f.device)).toEqual([]);
});

test("unknown-noun-still-records-missing", async () => {
  using f = reportFixture();
  f.configure({});
  mkdirSync(f.device, { recursive: true });
  const op = "missingnoun.thing";
  await f.withAssembly(async ({ cli }) => {
    const reply = await cli(["missingnoun", "thing"]);
    expect(reply.envelope).toMatchObject({
      ok: false,
      error: {
        code: "UNKNOWN_COMMAND",
        message: `Unknown operation: ${op}`,
      },
    });
  });
  const rows = await reportRows(f.device);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatchObject({
    kind: "missing",
    op: "unknown",
    code: "UNKNOWN_COMMAND",
    summary: "Unknown operation",
    count: 1,
  });
});
