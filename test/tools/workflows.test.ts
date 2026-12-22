import { expect, setDefaultTimeout, test } from "bun:test";
import {
  gateState,
  type PullRequest,
  reviewState,
  type Run,
  staleRuns,
} from "../../tools/workflows/ci-drain.ts";
import {
  preflightSteps,
  runSteps,
} from "../../tools/workflows/pr-preflight.ts";

setDefaultTimeout(30_000);

const head = "a".repeat(40);
const old = "b".repeat(40);

test("preflight stops at the first failing step", () => {
  const ran: string[] = [];
  const code = runSteps(
    preflightSteps([], undefined),
    (step) => (ran.push(step.name), step.name === "lint" ? 1 : 0),
    () => {},
  );
  expect(code).toBe(1);
  expect(ran).toEqual(["typecheck", "lint"]);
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

const pr = (body: string, login = "chatgpt-codex-connector"): PullRequest => ({
  number: 1,
  title: "t",
  isDraft: false,
  headRefOid: head,
  statusCheckRollup: [],
  comments: [{ author: { login }, body }],
});
const state = (sha: string) =>
  `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","status":"completed","has_unresolved_findings":false}} -->`;

test("a review counts only for the exact head and only from Codex", () => {
  expect(reviewState(pr(state(head)))).toBe("clean");
  expect(reviewState(pr(state(old)))).toBe("none for head");
  expect(reviewState(pr(state(head), "someone"))).toBe("none for head");
  expect(reviewState(pr("**Reviewed commit:** `aaaaaaaaaa`"))).toBe("clean");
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
  expect(gateState(pr(""))).toBe("missing");
  expect(
    gateState({
      ...pr(""),
      statusCheckRollup: [{ name: "Structure guards", status: "QUEUED" }],
    }),
  ).toBe("pending");
});
