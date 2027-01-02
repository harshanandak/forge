import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderStamp } from "../../src/adapters/fs/index.ts";

test("a folder above the entry limit is told apart from one that cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-stamp-"));
  try {
    writeFileSync(join(dir, "first"), "a");
    const small = folderStamp(dir);
    expect(small).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(dir, "first"), "longer");
    expect(folderStamp(dir)).not.toBe(small);
    for (let i = 0; i < 512; i += 1) writeFileSync(join(dir, `f${i}`), "");
    expect(folderStamp(dir)).toBe("over-limit");
    writeFileSync(join(dir, "f1"), "changed");
    expect(folderStamp(dir)).toBe("over-limit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(folderStamp(dir)).toBeUndefined();
}, 10_000);
