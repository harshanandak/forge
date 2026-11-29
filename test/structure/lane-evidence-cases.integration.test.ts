import { expect, test } from "bun:test";
import { laneEvidenceRefusalGroups } from "../tools/lane-evidence-cases.ts";

const expected: Record<string, string[]> = {
  "forbidden-fields": [
    "forbidden-holder",
    "forbidden-command",
    "forbidden-argv",
    "forbidden-env",
    "forbidden-prompt",
  ],
  "required-shape-url": [
    "missing-head",
    "missing-id",
    "short-head",
    "short-digest",
    "relative-workspace",
    "head-branch",
    "external-pr-host",
    "dot-repository",
    "dot-dot-repository",
  ],
  "revision-transition-action": [
    "zero-generation",
    "unsafe-revision",
    "run-transition",
    "harness-kind",
    "premature-reservation",
    "premature-result",
    "invalid-settle-reservation",
    "invalid-settle-observed",
    "arbitrary-action",
  ],
  "hook-size-settlement": [
    "oversized-hook-pr",
    "settlement-missing-reservation",
  ],
};

test("lane evidence refusal groups keep all 25 cases in four bounded groups", () => {
  const groups = laneEvidenceRefusalGroups(
    { id: "work-1", pr: "https://github.com/example/project/pull/7" },
    "fixture-executable",
  );
  expect(groups.map((group) => group.name)).toEqual(Object.keys(expected));
  expect(groups.map((group) => group.cases.length)).toEqual([5, 9, 9, 2]);
  const names = groups.flatMap((group) => group.cases.map((item) => item.name));
  expect(new Set(names).size).toBe(25);
  for (const group of groups)
    expect(group.cases.map((item) => item.name)).toEqual(expected[group.name]!);
  const byName = new Map<string, (typeof groups)[number]["cases"][number]>();
  for (const group of groups)
    for (const item of group.cases) byName.set(item.name, item);
  expect(byName.get("oversized-hook-pr")?.transport).toBe("hook");
  expect(byName.get("oversized-hook-pr")?.scenario).toBe("oversized-hook");
  expect(byName.get("settlement-missing-reservation")?.transport).toBe("cli");
  expect(byName.get("settlement-missing-reservation")?.scenario).toBe(
    "missing-reservation",
  );
  for (const group of groups)
    for (const item of group.cases) {
      if (item.name === "oversized-hook-pr") continue;
      expect(item.transport).toBe("cli");
    }
  expect(byName.get("arbitrary-action")?.patch).toEqual({
    action: {
      lane: "work-1",
      step: "rebuild",
      n: 1,
      kind: "run",
      why: "Read the runtime version",
      expect: "A version string",
      budget: { actions: 1, records: 0 },
      argv: ["fixture-executable", "--version"],
    },
  });
  expect(byName.get("dot-repository")?.patch).toEqual({
    pr: "https://github.com/example/./pull/7",
  });
  expect(byName.get("dot-dot-repository")?.patch).toEqual({
    pr: "https://github.com/example/../pull/7",
  });
}, 30_000);
