import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { projectManifestRoot } from "../../../src/assembly/providers.ts";
import {
  exposesReport,
  isReportFiling,
  isReportTop,
  privateReportResult,
  reportHost,
} from "../../../src/assembly/reports.ts";
import { selectMcpTools } from "../../../src/contract/mcp.ts";
import { candidate } from "../../surface/fixtures/catalog.ts";
import { version } from "../../../src/version.ts";
import { redactReport } from "../../../src/blocks/report/redact.ts";
import { reportFixture } from "./fixtures.ts";

test("report filing and top require built-in provenance, identity, and original operation", () => {
  const filing = {
    builtin: true,
    blockId: "forge/report",
    declaredOp: "report.create",
    op: "feedback.create",
  };
  const top = { ...filing, declaredOp: "report.top", op: "feedback.top" };
  expect(isReportFiling(filing)).toBe(true);
  expect(isReportTop(filing)).toBe(false);
  expect(isReportTop(top)).toBe(true);
  expect(isReportFiling(top)).toBe(false);
  for (const base of [filing, top]) {
    for (const value of [
      { ...base, builtin: false },
      { ...base, blockId: "example.org/report" },
      { ...base, declaredOp: "report.list" },
      undefined,
    ]) {
      expect(isReportFiling(value)).toBe(false);
      expect(isReportTop(value)).toBe(false);
    }
  }
}, 5000);

test("report filing bypasses the expose list only with built-in provenance", () => {
  const filing = {
    ...candidate("report.create", {
      args: ["message"],
      effects: ["report:write"],
    }),
    builtin: true,
    blockId: "forge/report",
    declaredOp: "report.create",
  };
  expect(exposesReport(filing, undefined)).toBe(true);
  expect(exposesReport(filing, { expose: [] })).toBe(true);
  expect(exposesReport(filing, { expose: ["report.show"] })).toBe(true);
  expect(exposesReport(filing, { readOnly: true })).toBe(false);
  expect(exposesReport(filing, { expose: [], readOnly: true })).toBe(false);
  for (const fake of [
    { ...filing, builtin: false },
    { ...filing, blockId: "example.org/report" },
  ])
    expect(isReportFiling(fake)).toBe(false);
  const pinned = { ...filing, pinned: true };
  expect(
    selectMcpTools([pinned], { expose: [] }).tools.map(({ name }) => name),
  ).toEqual(["report_create"]);
  expect(
    selectMcpTools([pinned], { expose: [], readOnly: true }).tools,
  ).toEqual([]);
  expect(selectMcpTools([filing], { expose: [] }).tools).toEqual([]);
  const top = candidate("report.top", { effects: [] });
  const tight = selectMcpTools([pinned, top], {
    expose: ["report.top"],
    budget: 1,
  });
  expect(tight.tools.map(({ name }) => name)).toEqual(["report_top"]);
  expect(tight.overflow).toEqual(["report.create"]);
  for (const [op, effects] of [
    ["report.show", []],
    ["report.top", []],
  ] as const) {
    const entry = {
      ...candidate(op, { effects }),
      builtin: true,
      blockId: "forge/report",
      declaredOp: op,
    };
    expect(exposesReport(entry, undefined)).toBe(false);
  }
}, 5000);

test("report host takes labels only from the selected home and checkout", () => {
  using fixture = reportFixture();
  const nested = join(fixture.root, "private-nested-directory");
  const manifest = join(fixture.root, ".forge/project.json");
  mkdirSync(join(fixture.root, ".git"));
  mkdirSync(nested);
  writeFileSync(
    manifest,
    JSON.stringify({
      schema: 1,
      id: "12345678-1234-4123-a123-123456789012",
      name: "planted-project",
    }),
  );
  const checkout = projectManifestRoot(nested);
  expect(checkout).toBe(fixture.root);
  const sharedScope = join(fixture.root, "..", "shared-scope");
  mkdirSync(sharedScope);
  const host = reportHost(checkout, sharedScope, fixture.home, false);
  const homeLabel = basename(fixture.home);
  expect(homeLabel).not.toBe(userInfo().username);
  expect(
    redactReport(
      `Seen near ${homeLabel.replaceAll(" ", "  ")} today`,
      host.labels,
    ),
  ).toBe("Seen near [redacted] today");
  expect(host.labels).toEqual([
    homeLabel,
    "report-checkout",
    userInfo().username,
    "planted-project",
  ]);
  expect(host.context).toEqual({
    forgeVersion: version,
    os: process.platform,
    harness: "cli",
  });
  writeFileSync(manifest, "{ malformed");
  const safeLabels = host.labels.slice(0, -1);
  expect(reportHost(checkout, sharedScope, fixture.home, true)).toMatchObject({
    labels: safeLabels,
    context: { harness: "mcp" },
  });
  rmSync(manifest);
  mkdirSync(manifest);
  expect(reportHost(checkout, sharedScope, fixture.home, false).labels).toEqual(
    safeLabels,
  );
}, 5000);

test("report replies clear warnings and retain the invoked name and failure class", () => {
  const op = "feedback.create";
  const warnings = [{ code: "TEST_WARNING", message: "private-warning" }];
  expect(
    privateReportResult(op, {
      ok: true,
      op,
      status: "OK",
      result: { count: 1 },
      warnings,
    }),
  ).toEqual({
    ok: true,
    op,
    status: "OK",
    result: { count: 1 },
    warnings: [],
  });
  expect(
    privateReportResult(op, {
      ok: false,
      op: "report.create",
      status: "INCOMPLETE",
      error: {
        code: "UNAVAILABLE",
        retry: "reconcile_first",
        message: "private-error",
        repair: "private-repair",
      },
      result: { message: "private-result" },
      warnings,
    }),
  ).toEqual({
    ok: false,
    op,
    status: "INCOMPLETE",
    error: {
      code: "UNAVAILABLE",
      retry: "reconcile_first",
      message: "Could not file a device report.",
    },
    warnings: [],
  });
}, 5000);
