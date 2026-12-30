import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control } from "../../src/assembly/serve/background.ts";

test("status and stop distinguish absent records from unreadable or invalid records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-record-"));
  try {
    const log = join(dir, "serve.log");
    for (const stop of [false, true])
      expect(await control(dir, stop)).toMatchObject({ running: false });
    for (const value of ["x".repeat(65537), "{", "{}"]) {
      writeFileSync(log, value, { mode: 0o600 });
      for (const stop of [false, true])
        await expect(control(dir, stop)).rejects.toThrow("serve.log");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 5000);
