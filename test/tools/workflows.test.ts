import { expect, setDefaultTimeout, test } from "bun:test";
import {
  gateState,
  type PullRequest,
  reviewState,
  type Run,
  staleRuns,
  unfinishedRuns,
} from "../../tools/workflows/ci-drain.ts";
import {
  preflightSteps,
  runSteps,
} from "../../tools/workflows/pr-preflight.ts";

setDefaultTimeout(30_000);

const head = "a".repeat(40);
const old = "b".repeat(40);

test("preflight runs every quick check and failures take precedence", () => {
  for (const statuses of [
    [2, 1, 0, 0, 2],
    [1, 2, 0, 0, 0],
  ]) {
    const ran: string[] = [];
    const lines: string[] = [];
    const code = runSteps(
      preflightSteps([], undefined),
      (step) => statuses[ran.push(step.name) - 1]!,
      (line) => lines.push(line),
    );
    expect(code).toBe(1);
    expect(ran).toEqual([
      "typecheck",
      "lint",
      "format",
      "build",
      "source scans",
    ]);
    const failed = ran[statuses.indexOf(1)];
    expect(lines).toContain(`preflight FAIL: ${failed}; do not push`);
    expect(lines).not.toContain("preflight PASS");
  }
});

test("preflight skips filtered tests after a failed build", () => {
  const ran: string[] = [];
  const lines: string[] = [];
  const code = runSteps(
    preflightSteps(["--filter", "x"], undefined),
    (step) => (ran.push(step.name), step.name === "build" ? 1 : 0),
    (line) => lines.push(line),
  );
  expect(code).toBe(1);
  expect(ran).toEqual(["typecheck", "lint", "format", "error codes", "build"]);
  expect(lines.slice(-2)).toEqual([
    "preflight FAIL: build; do not push",
    "preflight INCOMPLETE: filtered tests did not run",
  ]);
});

test("preflight excludes source scans from affected tests", () => {
  const [scans, affected] = preflightSteps(["--affected"], undefined).slice(-2);
  expect(scans).toEqual(preflightSteps([], undefined).at(-1));
  expect(affected?.args.slice(0, 2)).toEqual(["run", "test:changed"]);
  expect(affected?.name).toBe("affected tests");
  for (const path of [
    "test/contract/error-retry.test.ts",
    "test/structure/test-timeouts.integration.test.ts",
    "test/structure/source-scans.integration.test.ts",
  ]) {
    expect(scans?.args).toContain(path);
    const ignored = affected!.args.indexOf(path);
    expect(affected?.args[ignored - 1]).toBe("--path-ignore-patterns");
  }
  const slow = "test/structure/ci-selection.integration.test.ts";
  expect(scans?.args).not.toContain(slow);
  expect(affected?.args).not.toContain(slow);
});

test("preflight keeps the steps of a full or filtered run", () => {
  const names = (argv: string[]) =>
    preflightSteps(argv, undefined)
      .slice(3)
      .map(({ name }) => name);
  expect(names(["--all"])).toEqual(["all tests"]);
  expect(names(["--filter", "x"])).toEqual([
    "error codes",
    "build",
    "filtered tests",
  ]);
});

test("preflight reports a step that never ran as incomplete", () => {
  expect(
    runSteps(
      preflightSteps([], undefined),
      () => null,
      () => {},
    ),
  ).toBe(2);
});

test("preflight refuses ambiguous test selection", () => {
  expect(() => preflightSteps(["--all", "--filter", "x"], "r")).toThrow();
  expect(() => preflightSteps(["--affected", "--all"], "r")).toThrow();
  expect(() => preflightSteps(["--affected", "--filter", "x"], "r")).toThrow();
  expect(() => preflightSteps(["--filter="], "r")).toThrow();
});

const run: Run = {
  id: 1,
  path: ".github/workflows/ci.yml",
  status: "in_progress",
  event: "pull_request",
  head_sha: old,
  head_repository: { full_name: "o/r" },
  repository: { full_name: "o/r" },
};

test("only superseded runs of cancellable workflows are stale", () => {
  const kept: Run[] = [
    { ...run, head_sha: head },
    { ...run, status: "completed" },
    { ...run, path: ".github/workflows/release.yml" },
    { ...run, path: ".github/workflows/deploy-cloud.yml" },
    { ...run, head_repository: { full_name: "fork/r" } },
    { ...run, event: "schedule" },
  ];
  expect(staleRuns([run, ...kept], head, false)).toEqual([run]);
  expect(staleRuns([run], head, true)).toEqual([]);
});

test("unfinished runs come from every page and count once", () => {
  const pages: Record<string, Run[][]> = {
    queued: [[run], [{ ...run, id: 2 }]],
    in_progress: [[run]],
  };
  const runs = unfinishedRuns((status) =>
    JSON.stringify(
      (pages[status] ?? [[]]).map((workflow_runs) => ({ workflow_runs })),
    ),
  );
  expect(runs.map(({ id }) => id)).toEqual([1, 2]);
});

const pr = (body: string, login = "chatgpt-codex-connector"): PullRequest => ({
  number: 1,
  title: "t",
  isDraft: false,
  headRefOid: head,
  statusCheckRollup: [],
  comments: [{ author: { login }, body }],
  reviews: [],
});
const state = (sha: string) =>
  `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","status":"completed","has_unresolved_findings":false}} -->`;

test("a review counts only for the exact head and only from Codex", () => {
  expect(reviewState(pr(state(head)))).toBe("clean");
  expect(reviewState(pr(state(old)))).toBe("none for head");
  expect(reviewState(pr(state(head), "someone"))).toBe("none for head");
  expect(reviewState(pr("**Reviewed commit:** `aaaaaaaaaa`"))).toBe(
    "none for head",
  );
});

test("a Codex review of the head without a state is a finding", () => {
  const reviewed = (oid: string, body = "") => ({
    ...pr(body),
    reviews: [
      { author: { login: "chatgpt-codex-connector" }, commit: { oid } },
    ],
  });
  expect(reviewState(reviewed(head))).toBe("findings");
  expect(reviewState(reviewed(old))).toBe("none for head");
  expect(reviewState(reviewed(head, state(head)))).toBe("clean");
});

test("the latest CI Gate run wins", () => {
  expect(
    gateState({
      ...pr(""),
      statusCheckRollup: [
        { name: "CI Gate", conclusion: "SUCCESS", startedAt: "2" },
        { name: "CI Gate", conclusion: "FAILURE", startedAt: "1" },
      ],
    }),
  ).toBe("success");
  expect(
    gateState({
      ...pr(""),
      statusCheckRollup: [
        {
          name: "CI Gate",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          startedAt: "1",
        },
        { name: "CI Gate", status: "QUEUED" },
      ],
    }),
  ).toBe("pending");
  const dev = {
    ...pr(""),
    statusCheckRollup: [{ name: "CI Gate (dev)", conclusion: "SUCCESS" }],
  };
  expect(gateState({ ...dev, baseRefName: "main" })).toBe("missing");
  expect(gateState({ ...dev, baseRefName: "dev" })).toBe("success");
  expect(gateState(pr(""))).toBe("missing");
  expect(
    gateState({
      ...pr(""),
      statusCheckRollup: [{ name: "Structure guards", status: "QUEUED" }],
    }),
  ).toBe("pending");
});
