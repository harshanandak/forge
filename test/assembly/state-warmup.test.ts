import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalState, warmFileSecurity } from "../../src/assembly/state.ts";

setDefaultTimeout(30_000);

test("warming file security never throws and creates no store files", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-warm-security-"));
  const before = readdirSync(root);
  expect(warmFileSecurity()).toBe(true);
  expect(warmFileSecurity()).toBe(true);
  expect(readdirSync(root)).toEqual(before);
});

test("a warmed write still opens the project store on first use", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-warm-write-"));
  const path = join(root, ".forge", "state.sqlite");
  const state = new LocalState(path);
  try {
    expect(warmFileSecurity()).toBe(true);
    const owner = await state.open(true);
    expect(owner).toBeDefined();
  } finally {
    await state.close();
  }
});
