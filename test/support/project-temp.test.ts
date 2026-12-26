import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectTemp } from "./project-temp.ts";

test("projectTemp uses RUNNER_TEMP on Windows when present and falls back to tmpdir otherwise", () => {
  const fast = mkdtempSync(join(tmpdir(), "forge-project-temp-test-"));
  try {
    const selected = projectTemp({ RUNNER_TEMP: fast }, "win32");
    expect(selected).toBe(join(fast, "forge-project-temp"));
    expect(existsSync(selected)).toBe(true);
    expect(projectTemp({ RUNNER_TEMP: fast }, "linux")).toBe(tmpdir());
    expect(projectTemp({ RUNNER_TEMP: "" }, "win32")).toBe(tmpdir());
    expect(
      projectTemp({ RUNNER_TEMP: join(fast, "missing-dir") }, "win32"),
    ).toBe(tmpdir());
    expect(projectTemp({}, "win32")).toBe(tmpdir());
  } finally {
    rmSync(fast, { recursive: true, force: true });
  }
}, 10_000);
