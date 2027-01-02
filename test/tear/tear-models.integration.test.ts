import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TEAR = fileURLToPath(
  new URL("../../node_modules/@anomaly/tear/bin/tear.mjs", import.meta.url),
);
const CI_RUNS = "20";
const CI_SEED = "1";
const MAX_PARALLEL = 4;

const MODELS = [
  "v3-issues",
  "v3-retry",
  "v3-propose-forget",
  "v3-capacity",
  "v3-cipher",
  "reply-cache",
  "state-owner",
  "state-leases",
  "serve-auth",
  "daemon-ipc",
] as const;

let active = 0;
const waiters: (() => void)[] = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_PARALLEL)
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
    waiters.shift()?.();
  }
}

function runTearModel(model: string): Promise<{
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return withSlot(
    () =>
      new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        const child = spawn(
          process.execPath,
          [
            TEAR,
            "test",
            `test/tear/${model}.tear.ts`,
            "--runs",
            CI_RUNS,
            "--seed",
            CI_SEED,
          ],
          {
            cwd: ROOT,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        const timer = setTimeout(() => {
          if (settled) return;
          stderr += `\nTear model timed out after 170000ms: ${model}`;
          child.kill();
        }, 170_000);
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.on("error", (err) => {
          stderr += `\n${err.message}`;
        });
        child.on("close", (status) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      }),
  );
}

for (const model of MODELS)
  test.concurrent(
    `tear model ${model} holds its invariants at a fixed seed`,
    async () => {
      const run = await runTearModel(model);
      const output = `${run.stdout}${run.stderr}`;
      expect(run.status === 0 ? "" : output).toBe("");
      expect(output).toMatch(/^PASS/m);
    },
    180_000,
  );
