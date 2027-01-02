import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const node = Bun.which("node");
if (!node) throw Error("Node runtime required");

function runOutcome(mode: string): Promise<{
  readonly error: Error | undefined;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let error: Error | undefined;
    let settled = false;
    const child = spawn(
      node!,
      [resolve(root, "test/node-fixtures/check/surfaces.mjs"), root, mode],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    const timer = setTimeout(() => {
      if (settled) return;
      error = new Error(`check outcome timed out after 90000ms: ${mode}`);
      child.kill();
    }, 90000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      error ??= err;
    });
    child.on("close", (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ error, status, stdout, stderr });
    });
  });
}

for (const mode of [
  "honest:unknown",
  "honest:fail",
  "honest:missing",
  "honest:timeout",
  "honest:nothing",
  "no-head",
]) {
  test.concurrent(
    `built CLI and MCP check outcomes: ${mode}`,
    async () => {
      const result = await runOutcome(mode);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
    },
    95000,
  );
}
