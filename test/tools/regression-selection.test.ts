import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { selectAffectedTests } from "../../tools/ci/affected-domains.ts";
import { discoverSourceFiles } from "../../tools/ci/test-shards.ts";
import * as selection from "../../tools/ci/affected-selection.ts";

const a = "test/a.test.ts",
  b = "test/b.test.ts",
  c = "test/c.test.ts",
  packed = "test/x/packed.integration.test.ts";
const files = [a, b, c, packed];
const group = (command: string) => ({ "sample-regression": command });
const expand = (
  commands: Record<string, unknown>,
  selected = [a],
  inventory = files,
) =>
  selection.expandRegressions(
    selection.regressionGroups(commands, inventory),
    selected,
  );

test("loop memory edit covers the recipe phrase and both complete configured regressions", () => {
  const inventory = discoverSourceFiles();
  const path = "templates/delivery/skills/forge-loop/memory.md";
  const initial = selectAffectedTests([path], inventory, () => false)!.tests;
  const commands = selection.regressionCommands(
    readFileSync(".forge/config.yaml", "utf8"),
  );
  const result = expand(commands, initial, inventory);
  for (const name of ["skills-regression", "memory-rules-regression"])
    for (const file of String(commands[name]).split(" ").slice(2))
      expect(result.tests).toContain(file);
  expect(result.tests).toContain(
    "test/blocks/memory/recipes.integration.test.ts",
  );
}, 5000);

test("overlap closes in reverse order once", () => {
  expect(
    expand({
      ...group(`bun test ${b} ${c}`),
      "other-regression": `bun test ${a} ${b}`,
    }).tests,
  ).toEqual([a, b, c]);
}, 5000);
for (const command of ["npm test", "bun test test/missing.test.ts"])
  test(`names broken regression for ${command}`, () => {
    expect(() => expand(group(command))).toThrow("sample-regression");
  }, 5000);
test("packed members request the packed job", () => {
  expect(expand(group(`bun test ${a} ${packed}`))).toEqual({
    tests: [a],
    packed: true,
  });
}, 5000);
test("a changed command immediately replaces its members", () => {
  expect(expand(group(`bun test ${a} ${b}`)).tests).toEqual([a, b]);
  expect(expand(group(`bun test ${a} ${c}`)).tests).toEqual([a, c]);
}, 5000);
test("Bun filters include sibling folders unless explicitly relative", () => {
  const sibling = "test/x-config/a.test.ts";
  const inventory = ["test/x/a.test.ts", sibling];
  expect(
    selection.regressionGroups(group("bun test test/x"), inventory),
  ).toEqual([inventory]);
  expect(
    selection.regressionGroups(group("bun test ./test/x"), inventory),
  ).toEqual([[inventory[0]!]]);
}, 5000);

test("agent-regression covers agent-config", () => {
  const commands = selection.regressionCommands(
    readFileSync(".forge/config.yaml", "utf8"),
  );
  const members = selection
    .regressionGroups(
      group(String(commands["agent-regression"])),
      discoverSourceFiles(),
    )
    .flat();
  expect(
    members.some((file) => file.startsWith("test/blocks/agent-config/")),
  ).toBe(true);
}, 5000);

test("regression rejects a spec no job runs", () => {
  const spec = "test/group.spec.ts";
  expect(() =>
    expand(group("bun test test/group"), [], [spec, "test/group.test.ts"]),
  ).toThrow("sample-regression: no test job runs test/group.spec.ts");
}, 1000);
