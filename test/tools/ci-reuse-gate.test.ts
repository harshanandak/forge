import { expect, test } from "bun:test";
import { reuseGate } from "../../tools/ci/reuse-gate.ts";

const head = "a".repeat(40);
const green = {
  id: 1,
  run_number: 10,
  head_sha: head,
  head_repository: { id: 7 },
  pull_requests: [{ number: 42, base: { ref: "main" } }],
  status: "completed",
  conclusion: "success",
};
const current = { ...green, id: 3, run_number: 12, status: "in_progress" };
const latest = { ...green, id: 2, run_number: 11 };
const gate = { name: "CI Gate", status: "completed", conclusion: "success" };

for (const [label, runs, jobs, expected] of [
  ["dev gate", [green], [{ ...gate, name: "CI Gate (dev)" }], false],
  [
    "dev base",
    [{ ...green, pull_requests: [{ number: 42, base: { ref: "dev" } }] }],
    [gate],
    false,
  ],
  ["green", [green], [gate], true],
  ["red", [green, { ...latest, conclusion: "failure" }], [gate], false],
  ["cancelled", [{ ...latest, conclusion: "cancelled" }, green], [gate], false],
  [
    "text edit interrupts a base edit",
    [green, { ...latest, status: "in_progress" }],
    [gate],
    false,
  ],
  ["without gate", [green], [], false],
  ["failed gate", [green], [{ ...gate, conclusion: "failure" }], false],
  ["duplicate gate", [green], [gate, gate], false],
  ["other PR", [{ ...green, pull_requests: [{ number: 43 }] }], [gate], false],
  ["other repo", [{ ...green, head_repository: { id: 8 } }], [gate], false],
  ["fork omits PR", [green, { ...latest, pull_requests: [] }], [gate], false],
  ["wrong head", [{ ...green, head_sha: "b".repeat(40) }], [gate], false],
  ["itself only", [], [gate], false],
  ["API failure", [green], null, false],
  ["more runs", [green], [gate], false],
  ["more jobs", [green], [gate], false],
] as const) {
  test(`CI Gate reuse: ${label}`, () => {
    const result = reuseGate(head, 7, 42, 3, (path) => {
      if (
        path ===
        `workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=100`
      )
        return JSON.stringify({
          total_count: runs.length + 1 + Number(label === "more runs"),
          workflow_runs: [current, ...runs],
        });
      if (!jobs) throw new Error("API failure");
      return JSON.stringify({
        total_count: jobs.length + Number(label === "more jobs"),
        jobs,
      });
    });
    expect(result).toBe(expected);
  }, 1000);
}

test("dev text edits bind the previous gate to base commit, labels and policy", () => {
  const key = "a".repeat(64);
  const run = {
    ...green,
    pull_requests: [{ number: 42, base: { ref: "dev" } }],
  };
  for (const [prior, name, expected] of [
    [key, "CI Gate (dev)", true],
    ["", "CI Gate (dev)", false],
    ["b".repeat(64), "CI Gate (dev)", false],
    [key, "CI Gate", false],
  ] as const) {
    const jobs = [
      { ...gate, name },
      {
        ...gate,
        name: "Changes",
        steps: [{ name: "Scope " + prior, conclusion: "success" }],
      },
    ];
    expect(
      reuseGate(
        head,
        7,
        42,
        3,
        (path) =>
          JSON.stringify(
            path.includes("/jobs?")
              ? { total_count: 2, jobs }
              : { total_count: 1, workflow_runs: [run] },
          ),
        "dev",
        key,
      ),
    ).toBe(expected);
  }
}, 30_000);
