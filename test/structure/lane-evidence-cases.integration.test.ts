import { expect, test } from "bun:test";
import {
  laneEvidenceRefusalGroups,
  type LaneEvidenceRefusalCase,
  type LaneEvidenceRefusalGroup,
} from "../tools/lane-evidence-cases.ts";

const pr = "https://github.com/example/project/pull/7";
const action = {
  lane: "work-1",
  step: "rebuild",
  n: 1,
  kind: "run",
  why: "Read the runtime version",
  expect: "A version string",
  budget: { actions: 1, records: 0 },
  argv: ["fixture-executable", "--version"],
};
const cli = (
  name: string,
  patch: Record<string, unknown>,
): LaneEvidenceRefusalCase => ({
  name,
  patch,
  transport: "cli",
});

const expected: LaneEvidenceRefusalGroup[] = [
  {
    name: "forbidden-fields",
    cases: ["holder", "command", "argv", "env", "prompt"].map((field) =>
      cli(`forbidden-${field}`, { [field]: {} }),
    ),
  },
  {
    name: "required-shape-url",
    cases: [
      cli("missing-head", { head: undefined }),
      cli("missing-id", { id: undefined }),
      cli("short-head", { head: "short" }),
      cli("short-digest", { digest: "sha256:short" }),
      cli("relative-workspace", { workspace: "relative" }),
      cli("head-branch", { branch: "HEAD" }),
      cli("external-pr-host", { pr: "https://example.com/a/b/pull/1" }),
      cli("dot-repository", { pr: "https://github.com/example/./pull/7" }),
      cli("dot-dot-repository", {
        pr: "https://github.com/example/../pull/7",
      }),
    ],
  },
  {
    name: "revision-transition-action",
    cases: [
      cli("zero-generation", { generation: 0 }),
      cli("unsafe-revision", { expectRevision: Number.MAX_SAFE_INTEGER + 1 }),
      cli("run-transition", { transition: "run" }),
      cli("harness-kind", { kind: "harness" }),
      cli("premature-reservation", { reservation: 1 }),
      cli("premature-result", { result: "PASS" }),
      cli("invalid-settle-reservation", {
        transition: "settle",
        reservation: 1,
      }),
      cli("invalid-settle-observed", {
        transition: "settle",
        reservation: 1,
        result: "observed",
      }),
      cli("arbitrary-action", { action }),
    ],
  },
  {
    name: "hook-size-settlement",
    cases: [
      {
        name: "oversized-hook-pr",
        patch: {
          pr: `https://github.com/example/${"a".repeat(300_000)}/pull/7`,
        },
        transport: "hook",
        scenario: "oversized-hook",
      },
      {
        ...cli("settlement-missing-reservation", {
          transition: "settle",
          expectRevision: 1,
          result: "PASS",
        }),
        scenario: "missing-reservation",
      },
    ],
  },
];

test("lane evidence refusal groups keep all 25 cases and inputs in four bounded groups", () => {
  const groups = laneEvidenceRefusalGroups(
    { id: "work-1", pr },
    "fixture-executable",
  );
  expect(groups.map((group) => group.cases.length)).toEqual([5, 9, 9, 2]);
  const names = groups.flatMap((group) => group.cases.map((item) => item.name));
  expect(new Set(names).size).toBe(25);
  expect(groups).toStrictEqual(expected);
}, 30_000);
