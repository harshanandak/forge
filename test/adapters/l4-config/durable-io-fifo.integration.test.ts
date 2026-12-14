import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function dir(): string {
  return mkdtempSync(join(tmpdir(), "forge-durable-io-fifo-"));
}

const posixTest = process.platform === "win32" ? test.skip : test;
const FIFO_PROBE = `
const io = await import(process.env.FORGE_T_MODULE);
const [root, fifo] = [process.env.FORGE_T_ROOT, process.env.FORGE_T_FIFO];
let read = "accepted";
try { io.readPrivateText(root, fifo, 64); } catch { read = "refused"; }
console.log(read, io.removePrivateTextIf(fifo, "key"));
`;

posixTest(
  "a FIFO key entry is refused without blocking on read or removal",
  () => {
    const root = dir();
    try {
      const fifo = join(root, "daemon.key");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const run = spawnSync(process.execPath, ["-e", FIFO_PROBE], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...process.env,
          FORGE_T_MODULE: new URL(
            "../../../src/adapters/fs/durable-io.ts",
            import.meta.url,
          ).href,
          FORGE_T_ROOT: root,
          FORGE_T_FIFO: fifo,
        },
      });
      expect(run.error).toBeUndefined();
      expect(run.stdout.trim()).toBe("refused false");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);
