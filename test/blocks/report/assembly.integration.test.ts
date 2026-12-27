import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../../src/surface/cli.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import {
  filed,
  fingerprint,
  keyFor,
  namespace,
  ok,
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
    "token with an explicit prose separator",
    "Saw token is FixtureOpaqueValue on startup",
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

test("ordinary token prose files distinct summaries and fingerprints", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ cli }) => {
    for (const word of ["budget", "limit"]) {
      const summary = `The token ${word} is exhausted`;
      const fingerprint = keyFor(summary);
      expect(
        ok((await cli(["report", "create", summary])).envelope),
      ).toMatchObject({
        fingerprint,
        count: 1,
      });
      const { row } = await readDeviceReport(f.device, namespace, fingerprint);
      expect(row?.value).toMatchObject({ summary, fingerprint, count: 1 });
    }
  });
}, 30_000);

test("MCP skill lint knows report CLI commands that MCP does not expose", async () => {
  using f = reportFixture();
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {},
      mcp: { readOnly: true },
    }),
  );
  const template = "tpl/forge.template.json";
  const skillDir = join(f.root, "tpl/skills/reporting");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(f.root, template),
    JSON.stringify({
      schemaVersion: "forge.template/1",
      id: "fixture/reporting",
      version: "1.0.0",
      summary: "Report a problem.",
      config: { schemaVersion: "forge.config/1", blocks: {} },
    }),
  );
  const command = 'forge report create "Fixture report"';
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: reporting\ndescription: Report a problem.\n---\n\nUse \`${command}\`.\n`,
  );
  await f.withAssembly(async ({ call, assembly }) => {
    const expectRevision = String(ok(await call("config.show", {})).revision);
    ok(await call("template.import", { template, expectRevision }));
    const catalog = await assembly.mcpSkills.catalog();
    expect(catalog.has("skill://report/SKILL.md")).toBe(false);
    expect(
      new TextDecoder().decode(
        catalog.get("skill://reporting/SKILL.md")?.bytes,
      ),
    ).toContain(command);
  });
}, 30_000);

test("disk report skill retains CLI guidance and states the MCP prerequisite", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ call }) => {
    ok(await call("skills.sync", {}));
    const skill = readFileSync(
      join(f.root, ".agents/skills/report/SKILL.md"),
      "utf8",
    );
    expect(skill).toContain("forge <noun> <verb>");
    expect(skill).toContain("`report.create`");
    expect(skill).toContain(
      "For exposed operations omitted from the tool list",
    );
    expect(skill).toContain(
      "Under `mcp`, set `expose` for experimental operations and turn off `readOnly` for writes.",
    );
  });
}, 30_000);

test("MCP report guidance follows exposure even when the operation overflows", async () => {
  using f = reportFixture();
  for (const [mcp, listed, reachable] of [
    [{}, true, true],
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
