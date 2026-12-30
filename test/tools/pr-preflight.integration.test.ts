import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  preflightSteps,
  runSteps,
} from "../../tools/workflows/pr-preflight.ts";

test("an undeclared error code fails preflight even with an unrelated filter", () => {
  const cwd = mkdtempSync(join(tmpdir(), "forge-preflight-"));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(
      join(cwd, "src/example.ts"),
      'fail("UNDECLARED_PREFLIGHT_CODE");',
    );
    const lines: string[] = [];
    const status = runSteps(
      preflightSteps(["--filter", "unrelated"], undefined),
      ({ args }) => {
        const file = "test/contract/error-retry.test.ts";
        if (!args.includes(file)) return 0;
        const result = spawnSync(
          process.execPath,
          args.map((arg) => (arg === file ? resolve(file) : arg)),
          { cwd, encoding: "utf8", windowsHide: true },
        );
        expect(result.stderr).toContain(
          "src/example.ts UNDECLARED_PREFLIGHT_CODE",
        );
        return result.status;
      },
      (line) => lines.push(line),
    );
    expect(status).toBe(1);
    expect(lines).toContain("preflight FAIL: error codes; do not push");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
