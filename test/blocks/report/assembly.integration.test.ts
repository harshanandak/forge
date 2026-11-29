import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../../src/surface/cli.ts";
import {
  filed,
  fingerprint,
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
