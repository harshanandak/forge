import { pathToFileURL } from "node:url";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a workerd crash records the signal or exit code, excluding intentional stops", () => {
  const dir = mkdtempSync(join(tmpdir(), "workerd-exit-"));
  try {
    const status = join(dir, "exit");
    writeFileSync(status, "");
    const monitor = join(
      import.meta.dir,
      "../../cloud/scripts/workerd-exit.mjs",
    );
    const result = spawnSync(
      "node",
      [
        "--import",
        pathToFileURL(monitor).href,
        "-e",
        `
      const { spawn } = require("node:child_process");
      const { copyFileSync, symlinkSync, writeFileSync } = require("node:fs");
      const windows = process.platform === "win32";
      const binary = windows ? "workerd.exe" : "workerd";
      (windows ? copyFileSync : symlinkSync)(process.execPath, binary);
      writeFileSync("serve", "process.exit(23)");
      const run = () => spawn(require("node:path").resolve(binary), ["serve"]);
      run().once("exit", () => {
        writeFileSync("serve", "setTimeout(() => {}, 2000)");
        const stopped = run();
        stopped.kill();
        stopped.once("exit", () => {
          const crashed = run();
          process.kill(crashed.pid, "SIGKILL");
        });
      });
    `,
      ],
      {
        cwd: dir,
        env: { ...process.env, WORKERD_EXIT_FILE: status },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(status, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("workerd exited with code 23");
    expect(lines[1]).toMatch(
      process.platform === "win32" ? /code \d+/ : /signal SIGKILL/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("a failed conformance row names the worker exit even when HTTP fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "workerd-row-"));
  try {
    const status = join(dir, "exit");
    writeFileSync(status, "workerd exited with signal SIGSEGV\n");
    const result = spawnSync(
      "bun",
      ["cloud/conformance/conformance.ts", "revoke"],
      {
        cwd: join(import.meta.dir, "../.."),
        env: {
          ...process.env,
          CLOUD_BASE: "http://127.0.0.1:1",
          CLOUD_ADMIN_TOKEN: "local-test",
          CLOUD_LIVE: "0",
          WORKERD_EXIT_FILE: status,
        },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "a revoked token is refused on its next request: workerd exited with signal SIGSEGV",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);
