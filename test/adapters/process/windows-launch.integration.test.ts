// [integration] The Windows launcher starts a command inside its job and builds what Node's spawn builds.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  waitForJson,
  corpus,
  fixturePath,
  grandchildScenario,
  launchedCase,
  planFor,
  relativeScenario,
  type Case,
  withoutHostCopies,
  type Echo,
  type GrandchildReport,
} from "./windows-launch.fixture.ts";

import {
  asNativeFunction,
  openWindowsJob,
  windowsJobHandle,
  windowsNativeFoundation,
} from "../../../src/adapters/process/windows-job.ts";
import {
  launchInJob,
  closeLaunchedProcess,
} from "../../../src/adapters/process/windows-launch.ts";
import {
  isRunning,
  waitUntilGone,
} from "../../node-fixtures/process/liveness.ts";

const windows = process.platform === "win32";
const dir = windows
  ? realpathSync.native(mkdtempSync(join(tmpdir(), "forge-launch-")))
  : "";
afterAll(() => {
  if (windows) rmSync(dir, { recursive: true, force: true });
}, 30_000);

interface NodeRun {
  readonly results: readonly {
    readonly name: string;
    readonly launched: Echo;
    readonly reference: Echo;
  }[];
  readonly grandchild: GrandchildReport;
  readonly relative: ReturnType<typeof relativeScenario>;
}

const nodePath = windows ? (Bun.which("node") ?? "") : "";
let nodeRun: NodeRun | undefined;
function underNode(): NodeRun {
  if (nodeRun !== undefined) return nodeRun;
  const run = spawnSync(nodePath, [fixturePath, "run", dir], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.status !== 0)
    throw new Error(`node run failed: ${run.stderr || run.error?.message}`);
  nodeRun = JSON.parse(run.stdout) as NodeRun;
  return nodeRun;
}

function expectedEcho(testCase: Case, echo: Echo): void {
  expect(echo.argv, testCase.name).toEqual([...testCase.args]);
  const seen = new Map(echo.env.map(([k, v]) => [k.toUpperCase(), v]));
  // Names that differ only by case collapse to the first in sorted order, as in Node.
  const kept = new Map<string, string>();
  for (const key of Object.keys(testCase.env).sort())
    if (!kept.has(key.toUpperCase())) kept.set(key.toUpperCase(), key);
  for (const [folded, key] of kept)
    expect(seen.get(folded), `${testCase.name} ${key}`).toBe(testCase.env[key]);
}

function expectGrandchild(report: GrandchildReport): void {
  expect(report.whileParentRuns).toContain(report.child);
  expect(report.whileParentRuns).toContain(report.grandchild);
  expect(report.parentGone).toBe(true);
  // The parent's exit is proven by `parentGone` (an exit-code probe). The pid list is not used
  // for it: Windows keeps an exited process listed in the job until its object is released, and
  // other holders (the console host) can keep it, so absence from the list is not guaranteed.
  expect(report.afterParentExit).toContain(report.grandchild);
  expect(report.stopped).toContain(report.grandchild);
  expect(report.grandchildGone).toBe(true);
}

function expectRefused(report: ReturnType<typeof relativeScenario>): void {
  expect(report.refused.map((entry) => entry.code)).toEqual(
    report.refused.map(() => "INVALID_OPTIONS"),
  );
  expect(report.refused.every((entry) => entry.started === 0)).toBe(true);
}

describe.skipIf(!windows)("windows launcher", () => {
  for (const breakaway of [true, false]) {
    test(
      breakaway
        ? "a detached handoff survives a breakaway job closing"
        : "a detached handoff reports containment and dies with the Forge job",
      async () => {
        const job = openWindowsJob({
          cleanupTimeoutMs: 5000,
          pollIntervalMs: 25,
        });
        const file = join(dir, String(breakaway) + ".json");
        let pid: number | undefined;
        try {
          if (breakaway) {
            const { kernel32, koffi } = windowsNativeFoundation();
            const setLimits = asNativeFunction<
              [bigint, number, Buffer, number],
              number
            >(
              kernel32.func("__stdcall", "SetInformationJobObject", "int", [
                "void *",
                "int",
                "void *",
                "uint32_t",
              ]),
            );
            const limits = Buffer.alloc(
              koffi.sizeof("void *") === 8 ? 144 : 112,
            );
            limits.writeUInt32LE(0x2800, 16);
            expect(
              setLimits(windowsJobHandle(job), 9, limits, limits.length),
            ).toBe(1);
          }
          const parent = launchInJob(
            {
              file: nodePath,
              args: [fixturePath, "handoff", file],
              windowsVerbatimArguments: false,
            },
            job,
            { cwd: tmpdir(), env: {} },
          );
          closeLaunchedProcess(parent);
          const report = await waitForJson<{
            pid: number;
            warnings: { code: string; message: string }[];
          }>(file);
          pid = report.pid;
          expect(isRunning(pid)).toBe(true);
          job.close();
          expect(await waitUntilGone([pid])).toBe(!breakaway);
          if (breakaway) expect(report.warnings).toEqual([]);
          else {
            expect(report.warnings).toHaveLength(1);
            expect(report.warnings[0]?.code).toBe("UNAVAILABLE");
            expect(report.warnings[0]?.message).toContain(
              "This Home stops when this session ends.",
            );
          }
        } finally {
          job.close();
          if (pid !== undefined && isRunning(pid)) {
            process.kill(pid);
            expect(await waitUntilGone([pid])).toBe(true);
          }
        }
      },
      35000,
    );
  }
  test("under node, a detached grandchild is in the job and ends with it", () => {
    expectGrandchild(underNode().grandchild);
  }, 150_000);

  test("under bun, a detached grandchild is in the job and ends with it", async () => {
    expectGrandchild(await grandchildScenario(nodePath, dir, "bun-gc"));
  }, 60_000);

  test("under node, the corpus matches Node spawn byte for byte", () => {
    const { results } = underNode();
    expect(results.length).toBe(corpus().length);
    for (const [index, result] of results.entries()) {
      const testCase = corpus()[index] as Case;
      expectedEcho(testCase, result.reference);
      expect(result.launched, result.name).toEqual(
        withoutHostCopies(result.reference, testCase.env),
      );
    }
  }, 150_000);

  test("under bun, the corpus matches what Node spawn gave", async () => {
    const { results } = underNode();
    for (const [index, testCase] of corpus().entries()) {
      const { plan, out } = planFor(testCase, index, dir, "bun", nodePath);
      const launched = await launchedCase(testCase, plan, out);
      expect(launched, testCase.name).toEqual(
        withoutHostCopies(
          (results[index] as NodeRun["results"][number]).reference,
          testCase.env,
        ),
      );
    }
  }, 150_000);

  test("a relative program path is refused and nothing starts", () => {
    expectRefused(underNode().relative);
    expectRefused(relativeScenario());
  }, 150_000);
});
