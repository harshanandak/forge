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
      "route",
      "get",
      "--role",
      "scrape",
      "--project",
      "forge",
      "--json",
    ],
    {
      env: { ...process.env, FORGE_MODELS_MJS: missing },
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.status).not.toBe(0);
  const envelope = JSON.parse(child.stdout) as {
    ok: boolean;
    error: {
      observed: {
        previous?: { stderr?: string; stdout?: string; exitCode?: number };
        processes?: {
          results: {
            stdout?: string;
            stderr?: string;
            exitCode?: number;
          }[];
        };
      };
    };
  };
  expect(envelope.ok).toBe(false);
  expect(envelope.error.observed.processes?.results.length).toBeGreaterThan(0);
  const serialized = JSON.stringify(envelope.error.observed.processes);
  expect(serialized).not.toContain("fake-user");
  expect(serialized).not.toContain("missing-models.mjs");
  expect(serialized).toContain("[redacted]");
}, 20_000);
