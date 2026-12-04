import { expect, spyOn, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { reserveConfiguredReports } from "../../../src/assembly/report-reservation.ts";
import { createMcpHandlers } from "../../../src/surface/mcp.ts";
import { spawnBudget } from "../../spawn-budget.ts";
import {
  admitFeedback,
  feedbackBlock,
  reportFixture,
  stageFeedback,
} from "./fixtures.ts";

function stageDeclaredReport(root: string) {
  const folder = stageFeedback(root, false, "reporter");
  for (const file of ["forge.block.json", "docs.json", "index.cjs"]) {
    const path = join(folder, file);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replaceAll("reporter.create", "report.create"),
    );
  }
  return folder;
}

test("a disappeared declared report owner is never replaced by the default", async () => {
  using fixture = reportFixture();
  const folder = stageDeclaredReport(fixture.root);
  await fixture.withAssembly(async ({ cli, call }) => {
    await admitFeedback(call, "reporter");
    fixture.configure({ reporter: { source: { path: "./reporter" } } });
    const before = readFileSync(fixture.config);
    expect(
      (await cli(["report", "create", "--name", "World"])).envelope,
    ).toMatchObject({ ok: true, result: { message: "Hello, World!" } });
    rmSync(folder, { recursive: true });
    const failed = await cli(["report", "create", "Missing owner proof"]);
    expect({
      envelope: failed.envelope,
      deviceStore: existsSync(join(fixture.device, "records.sqlite")),
    }).toMatchObject({
      envelope: {
        ok: false,
        error: {
          code: "PROVIDER_MISSING",
          retry: "reconcile_first",
          reconcileWith: "config.show",
        },
      },
      deviceStore: false,
    });
    expect(failed.stdout).toContain("Cannot verify report ownership");
    expect(failed.stdout).toContain("reporter");
    expect(readFileSync(fixture.config)).toEqual(before);
  });
}, 30_000);

test("a renamed block still owns report.create after its directory is deleted", async () => {
  using fixture = reportFixture();
  const folder = stageFeedback(fixture.root);
  await fixture.withAssembly(async ({ assembly, cli, call }) => {
    await admitFeedback(call);
    fixture.configure({ feedback: feedbackBlock });
    expect(
      (await cli(["report", "create", "--name", "World"])).envelope,
    ).toMatchObject({
      ok: true,
      op: "report.create",
      result: { message: "Hello, World!" },
    });
    const before = readFileSync(fixture.config);
    rmSync(folder, { recursive: true });
    expect(readFileSync(fixture.config)).toEqual(before);
    expect(assembly.catalog.unavailable()).toMatchObject([
      { name: "feedback", error: { code: "PROVIDER_MISSING" } },
    ]);
    expect(assembly.catalog.diagnose?.("report.create")).toMatchObject({
      code: "PROVIDER_MISSING",
      retry: "reconcile_first",
      reconcileWith: "config.show",
    });
    const run = spawnBudget(20_000).run(
      "forge report create",
      "node",
      [
        resolve(import.meta.dirname, "../../../dist/bin/forge.js"),
        "report",
        "create",
        "A synthetic report",
      ],
      {
        cwd: fixture.root,
        env: { ...process.env, FORGE_DEVICE_ROOT: fixture.device },
      },
      1,
    );
    expect(JSON.parse(run.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "PROVIDER_MISSING",
        retry: "reconcile_first",
        reconcileWith: "config.show",
      },
    });
    expect(run.stdout).toContain("blocks.feedback.source");
    expect(run.stderr).toBe("");
    expect(readFileSync(fixture.config)).toEqual(before);
    expect(existsSync(join(fixture.device, "records.sqlite"))).toBe(false);
    expect(existsSync(join(fixture.root, ".forge/state.sqlite"))).toBe(false);
  });
}, 30_000);

for (const [kind, noun] of [
  ["rename", "report"],
  ["alias", "report"],
  ["prefix", "report-extra"],
] as const) {
  test(`a surviving ${kind} cannot take over an unavailable report reservation`, async () => {
    using fixture = reportFixture();
    const folder = stageFeedback(fixture.root);
    stageFeedback(fixture.root, kind === "alias", "backup");
    await fixture.withAssembly(async ({ assembly, cli, call }) => {
      await admitFeedback(call);
      await admitFeedback(call, "backup");
      const backup = {
        source: { path: "./backup" },
        ...(kind === "alias" ? {} : { rename: { backup: noun } }),
      };
      fixture.configure({ backup });
      const args = [noun, "create", "--name", "World"];
      expect((await cli(args)).envelope).toMatchObject({ ok: true });
      fixture.configure({ backup, feedback: feedbackBlock });
      const before = readFileSync(fixture.config);
      const invoke = spyOn(assembly.catalog, "invoke");
      try {
        const collision = await cli(["report", "create"]);
        expect(invoke).not.toHaveBeenCalled();
        rmSync(folder, { recursive: true });
        const refused = await cli(["report", "create", "--name", "World"]);
        const prefixed = kind === "prefix" ? await cli(args) : undefined;
        expect(invoke).not.toHaveBeenCalled();
        expect(collision.envelope).toMatchObject({
          ok: false,
          error: { code: "INPUT_INVALID" },
        });
        expect(collision.stdout).toContain("collide");
        expect(refused.envelope).toMatchObject({
          ok: false,
          error: {
            code: "PROVIDER_MISSING",
            retry: "reconcile_first",
            reconcileWith: "config.show",
          },
        });
        if (prefixed) expect(prefixed.envelope.ok).toBe(false);
        expect(readFileSync(fixture.config)).toEqual(before);
      } finally {
        invoke.mockRestore();
      }
    });
  }, 30_000);
}

test("an unavailable entry keeps its readable renamed declaration and exact verb", async () => {
  using fixture = reportFixture();
  const folder = stageFeedback(fixture.root);
  fixture.configure({ feedback: feedbackBlock });
  unlinkSync(join(folder, "index.cjs"));
  await fixture.withAssembly(async ({ assembly, cli }) => {
    expect(assembly.catalog.diagnose?.("report.create")).toMatchObject({
      code: "PROVIDER_MISSING",
      reconcileWith: "config.show",
    });
    expect(assembly.catalog.diagnose?.("report.typo")).toBeUndefined();
    expect(assembly.catalog.diagnose?.("feedback.create")).toBeUndefined();
    expect((await cli(["report", "typo"])).envelope).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
  });
}, 30_000);

test("a configured CLI alias owns its report command until configuration renames it", async () => {
  using fixture = reportFixture();
  const folder = stageFeedback(fixture.root, true);
  await fixture.withAssembly(async ({ assembly, cli, call }) => {
    await admitFeedback(call);
    const args = ["--name", "World"];
    expect((await cli(["report", "create", ...args])).envelope).toMatchObject({
      ok: true,
      op: "feedback.create",
    });
    unlinkSync(join(folder, "index.cjs"));
    expect(assembly.catalog.diagnose?.("report.create")).toMatchObject({
      code: "PROVIDER_MISSING",
      reconcileWith: "config.show",
    });
    fixture.configure({
      feedback: { ...feedbackBlock, rename: { feedback: "suggestion" } },
    });
    expect(assembly.catalog.diagnose?.("report.create")).toBeUndefined();
    expect(assembly.catalog.diagnose?.("suggestion.create")).toMatchObject({
      code: "PROVIDER_MISSING",
      reconcileWith: "config.show",
    });
  });
}, 30_000);

test("removing a configuration-only rename releases ownership on the same assembly", async () => {
  using fixture = reportFixture();
  const folder = stageFeedback(fixture.root);
  unlinkSync(join(folder, "index.cjs"));
  fixture.configure({ feedback: feedbackBlock });
  await fixture.withAssembly(({ assembly }) => {
    expect(assembly.catalog.diagnose?.("report.create")?.code).toBe(
      "PROVIDER_MISSING",
    );
    fixture.configure({ feedback: { source: feedbackBlock.source } });
    expect(assembly.catalog.unavailable()).toHaveLength(1);
    expect(assembly.catalog.diagnose?.("report.create")).toBeUndefined();
  });
}, 30_000);

test("explicit report opt-out still reserves the noun without registering a command", async () => {
  using fixture = reportFixture();
  const blocks = {
    report: { source: { path: "./absent" }, enabled: false },
    disabledBuiltin: { source: { builtin: "forge/report" }, enabled: false },
    collision: {
      source: { path: "./absent" },
      rename: { feedback: "report-local" },
    },
    "report-instance": { source: { path: "./absent" } },
  };
  const reserved = reserveConfiguredReports(blocks);
  expect([...reserved]).toEqual([
    ["report", new Set(["report", "disabledBuiltin"])],
    ["report-local", new Set(["collision"])],
  ]);
  fixture.configure({ report: blocks.report });
  await fixture.withAssembly(({ assembly }) => {
    expect(
      assembly.catalog.list().some(({ op }) => op === "report.create"),
    ).toBe(false);
    expect(assembly.catalog.unavailable()).toEqual([]);
    expect(assembly.catalog.diagnose?.("report.create")).toBeUndefined();
  });
}, 30_000);

const builtinReport = { source: { builtin: "forge/report" } };
const missingOwner = { reporter: { source: { path: "./reporter" } } };
for (const [name, blocks, available] of [
  ["no report configured", {}, false],
  ["disabled report", { report: { ...builtinReport, enabled: false } }, false],
  ["missing manifest-only owner", missingOwner, false],
  ["explicit readable report", { report: builtinReport }, true],
] as const) {
  test(`invalid config with ${name} exposes only explicit filing`, async () => {
    using fixture = reportFixture();
    const before = JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks,
      runtime: { timeoutMs: "invalid" },
      mcp: { expose: ["report.create"] },
    });
    writeFileSync(fixture.config, before);
    if ("reporter" in blocks)
      rmSync(stageDeclaredReport(fixture.root), { recursive: true });
    await fixture.withAssembly(async ({ assembly, cli, options }) => {
      const mcp = createMcpHandlers(
        assembly.mcpCatalog,
        assembly.exposure,
        options,
      );
      const message = "Fixture config repair";
      const replies = [
        (await cli(["report", "create", message])).envelope,
        await mcp.callTool("catalog_call", {
          op: "report.create",
          input: { message },
        }),
      ];
      for (const result of replies) {
        expect(result?.ok).toBe(available);
        if (available || !result || result.ok) continue;
        expect(result.error.code).toBe("INPUT_INVALID");
        expect(result.error.message).toContain("runtime");
        expect(result.error.message).toContain("Fix .forge/config.yaml");
      }
      expect(existsSync(join(fixture.device, "records.sqlite"))).toBe(
        available,
      );
      expect(readFileSync(fixture.config, "utf8")).toBe(before);
    });
  }, 30_000);
}

test("a nested CLI path reserves the report noun before the default is installed", async () => {
  using fixture = reportFixture();
  const folder = stageFeedback(fixture.root, true);
  const manifest = join(folder, "forge.block.json");
  writeFileSync(
    manifest,
    readFileSync(manifest, "utf8").replace(
      '"report.create"',
      '"report.create.feedback"',
    ),
  );
  await fixture.withAssembly(async ({ assembly, cli, call }) => {
    await admitFeedback(call);
    expect(assembly.catalog.list().map(({ op }) => op)).not.toContain(
      "report.create",
    );
    expect(
      (await cli(["report", "create", "feedback", "--name", "World"])).envelope,
    ).toMatchObject({ ok: true, op: "feedback.create" });
  });
}, 30_000);
