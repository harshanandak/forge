import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TEAR = fileURLToPath(
  new URL("../../node_modules/@anomaly/tear/bin/tear.mjs", import.meta.url),
);
const CI_RUNS = "20";
const CI_SEED = "1";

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

for (const model of MODELS)
  test(`tear model ${model} holds its invariants at a fixed seed`, () => {
    const run = spawnSync(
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
      { cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 170_000 },
    );
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    expect(run.status === 0 ? "" : output).toBe("");
    expect(output).toMatch(/^PASS/m);
  }, 180_000);
