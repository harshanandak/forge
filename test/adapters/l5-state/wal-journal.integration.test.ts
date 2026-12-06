import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const fixture = join(
  import.meta.dirname,
  "../../node-fixtures/state/wal-journal.mjs",
);

for (const runtime of [process.execPath, Bun.which("node")!]) {
  for (const mode of [
    "reopen",
    "default-delete",
    "pragmas",
    "reader-close",
    "out-of-band:closed",
    "out-of-band:retained",
    "out-of-band-open:retained",
    "restore",
  ]) {
    test(`integration: WAL store ${mode} (${runtime})`, () => {
      const result = spawnSync(runtime, [fixture, mode], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 20000,
      });
      expect(`${result.stdout}\n${result.stderr}`).toContain(`PASS ${mode}`);
      expect(result.status).toBe(0);
    }, 30000);
  }
}
