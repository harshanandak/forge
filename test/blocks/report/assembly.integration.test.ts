import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../../src/surface/cli.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import {
  filed,
  fingerprint,
  keyFor,
  namespace,
  proveCopies,
  start,
  summary,
} from "./probes.ts";
import { readDeviceReport, reportFixture } from "./fixtures.ts";

test("default built-in report files the exact protected device row", async () => {
  using f = reportFixture();
  f.configure({});
  const config = readFileSync(f.config);
  const before = start();
  const actor = "Fixture Private Actor";
  const session = "Fixture Private Session";
  await f.withAssembly(async ({ assembly, options }) => {
    const reply = await runCli(
      assembly.catalog,
      ["report", "create", summary],
      {
        ...options,
        context: {
          ...options.context,
          actor: { kind: "agent", id: actor },
          session: { id: session, device: "fixture" },
        },
      },
    );
    expect(reply.stdout).not.toMatch(/Fixture Private (Actor|Session)/);
    expect(reply.envelope, "default report.create succeeds").toMatchObject({
      ok: true,
      op: "report.create",
      result: { fingerprint, count: 1, promotion: "unpromoted" },
    });
    expect(
      assembly.catalog.list().find(({ op }) => op === "report.create"),
    ).toMatchObject({
      blockId: "forge/report",
      declaredOp: "report.create",
      builtin: true,
    });
  });
  const first = await filed(f, before, 1);
  for (const ns of ["forge/report", "forge/memory"])
    expect((await readDeviceReport(f.device, ns, fingerprint)).rows).toEqual(
      [],
    );
  const repeatedAt = start();
  await f.withAssembly(async ({ cli }) => {
    const reply = await cli(["--text", "report", "create", summary]);
    expect(reply.envelope).toMatchObject({
      ok: true,
      result: { fingerprint, count: 2 },
      warnings: [],
    });
    expect(reply.stdout).toContain(fingerprint);
  });
  const repeated = await filed(f, repeatedAt, 2, "cli", first.firstSeen);
  expect(readFileSync(f.config)).toEqual(config);
  expect(existsSync(join(f.root, ".forge/state.sqlite"))).toBe(false);
  await f.withAssembly(({ call }) => proveCopies(f, call, repeated));
  expect(
    (await readDeviceReport(f.device, namespace, fingerprint)).events,
  ).toHaveLength(3);
}, 30_000);

for (const [shape, message, expected] of [
  [
    "prefixed assignments",
    "Saw GITHUB_TOKEN=FixtureOpaqueAlpha AWS_SECRET_ACCESS_KEY=FixtureOpaqueBeta db_password=FixtureOpaqueGamma on startup",
    "Saw [redacted] [redacted] [redacted] on startup",
  ],
  [
    "bare JWT",
    "Saw eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.FixtureSyntheticSignature on startup",
    "Saw [redacted] on startup",
  ],
  [
    "whitespace separated token",
    "Saw token FixtureOpaqueValue on startup",
    "Saw [redacted] on startup",
  ],
] as const) {
  test(`device filing masks ${shape} before fingerprinting and storage`, async () => {
    using f = reportFixture();
    const fingerprint = keyFor(expected);
    await f.withAssembly(async ({ cli }) => {
      const result = await cli(["report", "create", message]);
      const stored = await readDeviceReport(f.device, namespace, fingerprint);
      expect({
        envelope: result.envelope,
        row: stored.row?.value,
      }).toMatchObject({
        envelope: { ok: true, result: { fingerprint, count: 1 } },
        row: { summary: expected, fingerprint },
      });
    });
  }, 30_000);
}

test("MCP report guidance follows exposure even when the operation overflows", async () => {
  using f = reportFixture();
  for (const [mcp, listed, reachable] of [
    [{}, false, false],
    [{ expose: ["report.create"], readOnly: true }, false, false],
    [{ expose: ["report.create"], budget: 0 }, false, true],
    [{ expose: ["report.create"] }, true, true],
  ] as const) {
    writeFileSync(
      f.config,
      JSON.stringify({ schemaVersion: "forge.config/1", blocks: {}, mcp }),
    );
    await f.withAssembly(async ({ assembly, options }) => {
      const handlers = createMcpHandlers(
        assembly.mcpCatalog,
        assembly.exposure,
        options,
      );
      const skill = (await assembly.mcpSkills.catalog()).get(
        "skill://report/SKILL.md",
      );
      const direct = handlers
        .listTools()
        .some(({ name }) => name === "report_create");
      const discovery = await handlers.callTool("catalog_call", {
        op: "report.create",
        input: { message: summary },
      });
      expect({
        guidance: new TextDecoder()
          .decode(skill?.bytes)
          .includes("`report.create`"),
        direct,
        callable: discovery?.ok ?? false,
      }).toEqual({ guidance: reachable, direct: listed, callable: reachable });
    });
  }
}, 30_000);
