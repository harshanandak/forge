import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the list of built-in blocks stays as it is", () => {
  const source = readFileSync(
    new URL("../../src/assembly/first-party.ts", import.meta.url),
    "utf8",
  );
  const from = source.indexOf("export const firstPartyBlocks");
  const declared = source.slice(from, source.indexOf("\n};", from));
  const listed = [...declared.matchAll(/"([^"]+)":/g)];
  expect(
    listed.map(([, id]) => id).sort(),
    "Forge ships no further built-in blocks. Make a new ability an optional block that a person adds and admits; see docs/writing-a-block.md and examples/external-hello.",
  ).toEqual([
    "forge/accounts",
    "forge/agent",
    "forge/agent-config",
    "forge/board",
    "forge/check",
    "forge/cloud",
    "forge/memory",
    "forge/mesh",
    "forge/policy",
    "forge/report",
    "forge/serve",
    "forge/work",
  ]);
}, 5_000);
