import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

for (const runtime of [process.execPath, Bun.which("node")!])
  for (const mode of [
    "plain",
    "statement",
    "failed",
    "link",
    "replaced",
    "verify",
    "readonly",
    "restore",
    "held",
    "journal",
    "forge",
    "sidecar",
    "trust",
  ])
    test.skipIf(process.platform === "win32")(
      `store preserves locks (${runtime}, ${mode})`,
      () => {
        const root = mkdtempSync(join(tmpdir(), "lock-test-"));
        try {
          const run = spawnSync(
            runtime,
            [
              join(
                import.meta.dirname,
                "../../node-fixtures/state/store-lock.mjs",
              ),
              mode,
            ],
            {
              cwd: root,
              env: { ...process.env, HOME: root, FORGE_HOME: root },
              encoding: "utf8",
            },
          );
          expect(run.status, run.stderr + run.stdout).toBe(0);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
      10000,
    );
