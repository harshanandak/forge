import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

test("route.get failure envelope redacts missing FORGE_MODELS_MJS path in observed.processes.results", () => {
  const node = Bun.which("node");
  if (!node) throw new Error("Node runtime required");
  const missing =
    process.platform === "win32"
      ? String.raw`C:\Users\fake-user\missing-models.mjs`
      : "/home/fake-user/missing-models.mjs";
  const child = spawnSync(
    node,
    [
      resolve("dist/bin/forge.js"),
      ...["route", "get", "--role", "scrape", "--project", "forge", "--json"],
    ],
    {
      env: { ...process.env, FORGE_MODELS_MJS: missing },
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    },
  );
  expect(child.error).toBeUndefined();
  const envelope = JSON.parse(child.stdout) as {
    error: { observed: { processes: { results: unknown[] } } };
  };
  const reported = JSON.stringify(envelope.error.observed.processes.results);
  expect(reported).toContain("[redacted]");
  expect(reported).not.toContain("fake-user");
}, 20_000);
