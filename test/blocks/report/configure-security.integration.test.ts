import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { record } from "../../../src/surface/dispatch.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { readDeviceReport, reportFixture, stageFeedback } from "./fixtures.ts";
import { ok, stageProbe } from "./probes.ts";

setDefaultTimeout(30_000);

const builtin = { source: { builtin: "forge/report" } };
const debug = { level: "debug" };
const settingsNamespace = "~builtin/forge-report-settings-v1";
type Fixture = ReturnType<typeof reportFixture>;
const args = (input: object, noun = "report") => [
  noun,
  "configure",
  "--input",
  JSON.stringify(input),
];
const settings = (f: Fixture) =>
  readDeviceReport(f.device, settingsNamespace, "settings");

function configure(f: Fixture, blocks: object, expose: string[]) {
  writeFileSync(
    f.config,
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks,
      mcp: { expose },
    }),
  );
}

test("shipped configure is exact-request-only in configured, renamed and recovery CLI discovery", async () => {
  using f = reportFixture();
  const renamed = { ...builtin, rename: { report: "feedback" } };
  const alias = stageFeedback(f.root, true, "sample");
  const manifest = join(alias, "forge.block.json");
  writeFileSync(
    manifest,
    readFileSync(manifest, "utf8").replace(
      '"cli":"report.create"',
      '"cli":"feedback.configure"',
    ),
  );
  for (const [blocks, noun] of [
    [{ report: builtin }, "report"],
    [{ report: renamed }, "feedback"],
    [{ report: renamed, sample: { source: { path: "./sample" } } }, "feedback"],
    [
      {
        memory: {
          source: { builtin: "forge/memory" },
          config: { conflictThreshold: "invalid" },
        },
      },
      "report",
    ],
  ] as const) {
    f.configure(blocks);
    await f.withAssembly(async ({ assembly, cli }) => {
      const name = `${noun}.configure`;
      expect(
        assembly.catalog
          .list()
          .some((candidate) => candidate.builtin && candidate.op === name),
      ).toBe(false);
      expect((await cli(["--help"])).envelope.ok).toBe(true);
      expect((await cli([noun, "--help", "--json"])).stdout).not.toContain(
        name,
      );
      if ("sample" in blocks) {
        const shown = (await cli(["config", "show"])).envelope;
        expect(shown).toMatchObject({ ok: false, result: { valid: false } });
        const result = record(shown.result);
        const instances: readonly unknown[] = Array.isArray(result?.instances)
          ? result.instances
          : [];
        for (const name of ["report", "sample"])
          expect(
            instances.find((instance) => record(instance)?.name === name),
          ).toMatchObject({ enabled: false });
        expect(JSON.stringify(result?.problems)).toContain(
          "feedback.configure",
        );
        expect((await cli(args(debug, noun))).envelope).toMatchObject({
          ok: false,
          error: { code: "INPUT_INVALID", reconcileWith: "config.show" },
        });
      } else {
        expect(
          (await cli([noun, "configure", "--help", "--json"])).stdout,
        ).toContain(name);
        expect(
          (await cli(["catalog", "describe", name])).envelope,
        ).toMatchObject({ ok: true, result: { op: name } });
        expect(
          (
            await cli([
              "catalog",
              "describe",
              "--input",
              JSON.stringify({ op: name }),
            ])
          ).envelope,
        ).toMatchObject({ ok: true, result: { op: name } });
      }
    });
  }
  expect((await settings(f)).rows).toEqual([]);
});

test("denial and ambiguous approval replies cannot authorize debug or consume the pending request", async () => {
  using f = reportFixture();
  await f.withAssembly(async ({ cli }) => {
    const pending = (await cli(args(debug))).envelope;
    expect(record(record(pending.result)?.request)?.ask).toContain(
      'Reply exactly "yes" to approve.',
    );
    const approval = approvalReply(pending);
    for (const quote of ["No, keep reports local", "Perhaps later"]) {
      expect(
        (await cli(args({ ...debug, approval: { ...approval, quote } })))
          .envelope,
      ).toMatchObject({
        ok: false,
        error: { code: "APPROVAL_REQUIRED" },
      });
      expect((await settings(f)).rows).toEqual([]);
    }
    expect(ok((await cli(args({ ...debug, approval }))).envelope)).toEqual({
      level: "debug",
      revision: 1,
    });
  });
});

test("MCP rechecks shipped configure exposure after a custom target gives way to the shipped block", async () => {
  using f = reportFixture();
  const renamed = { ...builtin, rename: { report: "feedback" } };
  const name = "feedback.configure";
  stageProbe(f.root, "probe", "race");
  for (const file of ["forge.block.json", "docs.json", "index.cjs"]) {
    const path = join(f.root, "probe", file);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replaceAll(
        '"report.create"',
        '"report.configure"',
      ),
    );
  }
  f.configure({ report: renamed });
  await f.withAssembly(async ({ assembly, call, cli, options }) => {
    const approval = approvalReply(
      (await cli(args(debug, "feedback"))).envelope,
    );
    const blocks = {
      probe: { source: { path: "./probe" }, rename: { report: "feedback" } },
      work: { source: { builtin: "forge/work" } },
    };
    configure(f, blocks, [name]);
    const { digest } = ok(await call("block.add", { path: "./probe" }));
    ok(await call("block.admit", { digest }));
    expect(
      assembly.mcpCatalog.list().find((candidate) => candidate.op === name),
    ).toMatchObject({ admitted: true, builtin: false });
    const running = assembly.mcpCatalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: "configure-exposure-reload",
      op: name,
      caller: "agent",
      input: { ...debug, approval },
      context: options.context ?? {},
    });
    configure(f, { report: renamed }, []);
    expect(await running).toMatchObject({
      ok: false,
      error: { code: "UNKNOWN_COMMAND" },
    });
    expect((await settings(f)).rows).toEqual([]);
    expect(
      ok((await cli(args({ ...debug, approval }, "feedback"))).envelope),
    ).toEqual({ level: "debug", revision: 1 });
  });
});
