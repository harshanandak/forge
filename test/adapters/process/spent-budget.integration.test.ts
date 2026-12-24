import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { ProcessResult } from "../../../src/ports/process.ts";

interface Entry {
  result?: ProcessResult;
  error?: string;
  counts: { launches: number; closeCalls: number; stopCalls: number };
}

test("spent setup budget skips launch, releases containment and preserves abort", () => {
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "spent-budget.fixture.ts")],
    { encoding: "utf8", timeout: 15_000, windowsHide: true },
  );
  if (run.status !== 0)
    throw new Error(run.stderr || run.error?.message || "Fixture failed");
  const report = JSON.parse(run.stdout) as Record<
    "spent" | "spentCapture" | "abort" | "normal",
    Entry
  >;
  const closed = { launches: 0, closeCalls: 1, stopCalls: 0 };
  const emptyEvidence = {
    head: "",
    tail: "",
    encoding: "base64",
    totalBytes: 0,
    complete: true,
  };

  expect(report.spent.counts).toEqual(closed);
  expect(report.spent.result).toEqual({
    exitCode: null,
    signal: "SIGKILL",
    stdout: "",
    stderr: "",
    timedOut: true,
    truncated: false,
    durationMs: 100,
    supervision: {
      mode: "supervised",
      backend: "windows-job",
      supervisorPid: 0,
      stoppedPids: [],
      confirmed: true,
      pidSnapshotComplete: true,
      supervisorResidentBytes: 0,
    },
  });
  expect(report.spentCapture.counts).toEqual(closed);
  expect(report.spentCapture.result).toMatchObject({
    exitCode: null,
    signal: "SIGKILL",
    timedOut: true,
    truncated: false,
    durationMs: 150,
    outputEvidence: { stdout: emptyEvidence, stderr: emptyEvidence },
  });
  expect(report.abort).toEqual({ error: "INVALID_OPTIONS", counts: closed });
  expect(report.normal.counts).toEqual({
    launches: 1,
    closeCalls: 1,
    stopCalls: 0,
  });
  expect(report.normal.result).toMatchObject({
    exitCode: 0,
    signal: null,
    timedOut: false,
  });
}, 20_000);
