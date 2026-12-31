// [integration] The Windows launcher captures output, feeds stdin and reports the exit like the current path.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  expectedBytes,
  expectedInput,
  fixturePath,
  foreignScenario,
  scenarios,
  type ForeignReport,
  type Scenarios,
} from "./windows-launch-stdio.fixture.ts";

const windows = process.platform === "win32";
const nodePath = windows ? (Bun.which("node") ?? "") : "";

let nodeRun: Scenarios | undefined;
function underNode(): Scenarios {
  if (nodeRun !== undefined) return nodeRun;
  const run = spawnSync(nodePath, [fixturePath, "run"], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.status !== 0)
    throw new Error(`node run failed: ${run.stderr || run.error?.message}`);
  nodeRun = JSON.parse(run.stdout) as Scenarios;
  return nodeRun;
}

let nodeForeign: ForeignReport | undefined;
function foreignUnderNode(): ForeignReport {
  if (nodeForeign !== undefined) return nodeForeign;
  const run = spawnSync(nodePath, [fixturePath, "foreign"], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.status !== 0)
    throw new Error(
      `node foreign run failed: ${run.stderr || run.error?.message}`,
    );
  nodeForeign = JSON.parse(run.stdout) as ForeignReport;
  return nodeForeign;
}

let bunForeign: Promise<ForeignReport> | undefined;
function foreignUnderBun(): Promise<ForeignReport> {
  bunForeign ??= foreignScenario(nodePath);
  return bunForeign;
}

let bunRun: Promise<Scenarios> | undefined;
function underBun(): Promise<Scenarios> {
  bunRun ??= scenarios(nodePath);
  return bunRun;
}

function expectParity(result: Scenarios): void {
  const { launched, current } = result.evidence;
  // The launcher's capture equals what the supervised path captured for the same child.
  expect(launched).toEqual(current);
  expect(launched.exitCode).toBe(7);
  expect(launched.truncated).toBe(true);
  expect(launched.evidence?.stdout.totalBytes).toBe(
    expectedBytes.stdout + "echo:".length + Buffer.byteLength(expectedInput),
  );
  expect(launched.evidence?.stderr.totalBytes).toBe(expectedBytes.stderr);
  expect(launched.evidence?.stdout.complete).toBe(true);
  // The child echoed its stdin, so the tail of stdout is the input.
  const tail = Buffer.from(
    launched.evidence?.stdout.tail ?? "",
    "base64",
  ).toString("utf8");
  expect(tail.endsWith(expectedInput)).toBe(true);
}

function expectCapped(result: Scenarios): void {
  const { launched, current } = result.capped;
  expect(launched).toEqual(current);
  expect(launched.truncated).toBe(true);
  expect(launched.stdout.length).toBe(1000);
  expect(launched.exitCode).toBe(7);
}

function expectMissing(result: Scenarios): void {
  expect(result.missing.length).toBe(2);
  for (const { launched, current } of result.missing) {
    expect(current).toEqual({ code: "SPAWN_FAILED", causeCode: "ENOENT" });
    expect(launched).toEqual(current);
  }
}

function expectForeign(result: ForeignReport): void {
  // Another client got to each pipe first: the capture still equals the normal run, and the
  // stdin intruder received none of the command's input.
  expect(result.launched).toEqual(result.current);
  expect(result.intruderBytes).toBe(0);
  // Wrong bytes are refused on sight: 16 or more of them, and a short prefix that already differs.
  expect(result.closedBeforeLaunch).toEqual({ stdout: true, stderr: true });
}

function expectQuiet(result: Scenarios): void {
  // Windows can still count a process that is shutting down (the console host) just after the
  // command exits, so the stop may skip or terminate. It never does both, and the job ends empty.
  const { skipped, terminations, activeAfter, membersAtExit } = result.quiet;
  expect(terminations, `members at exit ${membersAtExit.join(",")}`).toBe(
    skipped ? 0 : 1,
  );
  expect(activeAfter, `members at exit ${membersAtExit.join(",")}`).toBe(0);
}

describe.skipIf(!windows)("windows launcher stdio", () => {
  test("under node, output, stdin and exit code equal the current path", () => {
    expectParity(underNode());
  }, 150_000);

  test("under bun, output, stdin and exit code equal the current path", async () => {
    expectParity(await underBun());
  }, 150_000);

  test("under node, output above the cap is truncated as today", () => {
    expectCapped(underNode());
  }, 150_000);

  test("under bun, output above the cap is truncated as today", async () => {
    expectCapped(await underBun());
  }, 150_000);

  test("under node, a missing executable gives SPAWN_FAILED with ENOENT", () => {
    expectMissing(underNode());
  }, 150_000);

  test("under bun, a missing executable gives SPAWN_FAILED with ENOENT", async () => {
    expectMissing(await underBun());
  }, 150_000);

  test("under node, a client that reaches the pipes first gets no input and changes no output", () => {
    expectForeign(foreignUnderNode());
  }, 150_000);

  test("under bun, a client that reaches the pipes first gets no input and changes no output", async () => {
    expectForeign(await foreignUnderBun());
  }, 150_000);

  test("under node, stop after a clean exit terminates nothing", () => {
    expectQuiet(underNode());
  }, 150_000);

  test("under bun, stop after a clean exit terminates nothing", async () => {
    expectQuiet(await underBun());
  }, 150_000);
});

for (const runtime of [nodePath, process.execPath]) {
  for (const mode of ["early", "late"])
    test.skipIf(!windows)(
      `${mode} pipe closes survive a blocked drain timer under ${runtime}`,
      () => {
        const result = spawnSync(
          runtime,
          [
            fileURLToPath(
              new URL("./windows-drain.fixture.ts", import.meta.url),
            ),
            mode,
          ],
          {
            encoding: "utf8",
            timeout: 15000,
            windowsHide: true,
          },
        );
        if (result.status !== 0)
          throw new Error(result.stderr || result.error?.message);
        const report = JSON.parse(result.stdout) as {
          before: number;
          bytes: number;
        };
        expect(report.bytes).toBeGreaterThan(0);
        expect(report.before).toBe(mode === "early" ? 0 : report.bytes);
        expect(report).toMatchObject({
          pipesClosed: true,
          exit: 0,
        });
      },
      20000,
    );
}
