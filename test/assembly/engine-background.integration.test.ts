import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const node = Bun.which("node");
if (!node) throw new Error("Node runtime required");

test("integration: warm reads leave no scoped async work behind", () => {
  const probe = spawnSync(
    node,
    [
      resolve(import.meta.dirname, "fixtures/engine-background.mjs"),
      resolve(import.meta.dirname, "../.."),
    ],
    {
      encoding: "utf8",
      timeout: 120_000,
      windowsHide: true,
    },
  );
  expect(probe.error).toBeUndefined();
  expect(probe.status, `${probe.stdout}\n${probe.stderr}`).toBe(0);
  const report = JSON.parse(probe.stdout) as {
    checked: readonly unknown[];
    leaks: readonly unknown[];
  };
  expect(report.checked.length).toBeGreaterThan(0);
  expect(report.leaks).toEqual([]);
}, 150_000);
