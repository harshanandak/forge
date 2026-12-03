import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

test("seal and accounts use the same owned Git paths and marker", () => {
  const accounts = source("../../src/blocks/accounts/entry.cts");
  const sandbox = source("../../sandbox/forge-sandbox.mjs");
  for (const name of ["MARK", "OWNED"]) {
    const value = new RegExp(`\\b${name} = "([^"]+)"`).exec(accounts)?.[1];
    expect(value).toBeDefined();
    expect(sandbox).toContain(`${name} = "${value}"`);
  }
  for (const path of [
    "forge/accounts.applied.json",
    "forge/accounts.apply.lock",
  ]) {
    expect(accounts).toContain(`"${path}"`);
    expect(sandbox).toContain(`"${path}"`);
  }
}, 5_000);
