import { expect, test, setDefaultTimeout } from "bun:test";
import { readiness } from "../../tools/workflows/review-ready.ts";
setDefaultTimeout(5000);
const lint = "Lint and format",
  structure = "Structure guards",
  ubuntu = "Verify affected (ubuntu-latest, Node 24, shard 4/4)",
  windows = "Verify (windows-latest, tests, shard 3/4)";
const job = (
  name: string,
  conclusion: string | null = "SUCCESS",
  databaseId = 2,
  runId: number | null = 52725858529,
  workflow = "CI",
) => ({
  name,
  checkSuite: {
    workflowRun: { databaseId: runId, workflow: { name: workflow } },
  },
  startedAt: null,
  completedAt: null,
  conclusion,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  databaseId,
});
const cheap = [job(lint), job(structure)],
  green = [...cheap, job(ubuntu)];
const connection = <T>(nodes: T[]) => ({ nodes, totalCount: nodes.length });
function run(
  jobs = green,
  opts: {
    quota?: string;
    draft?: boolean;
    base?: string;
    moved?: boolean;
    old?: boolean;
    thread?: boolean;
    fail?: boolean;
    cut?: boolean;
    brief?: (s: string) => string;
  } = {},
  pr = 2268,
  prefix = "4df918fd",
) {
  const head = prefix.padEnd(40, "0"),
    other = "b".repeat(40);
  const brief = [
    "#" + pr + " " + head,
    ...[
      "Expected result",
      "Edge cases and failures",
      "Tests",
      "Reused work",
      "Scope",
      "Risk cases",
      "Acceptance",
      "Evidence",
    ].map((s) => "## " + s + "\ncontent"),
  ].join("\n");
  const base = {
    state: "OPEN",
    baseRefName: opts.base ?? "main",
    headRefOid: head,
    isDraft: opts.draft ?? false,
  };
  const body =
    "<!-- codex-review-state:v1 " +
    JSON.stringify({
      code_review: {
        commit_sha: opts.old ? other : head,
        status: "completed",
        has_unresolved_findings: false,
      },
    }) +
    " -->";
  const page = (isResolved: boolean, hasNextPage: boolean) => ({
    data: {
      repository: {
        pullRequest: {
          ...base,
          comments: connection([
            ...(opts.quota
              ? [
                  {
                    author: { login: "chatgpt-codex-connector" },
                    body: "You have reached your Codex usage limits for code reviews. You can see your limits in the [Codex usage](https://chatgpt.com/codex/cloud/settings/usage).",
                    createdAt: opts.quota,
                  },
                ]
              : []),
            ...(!opts.quota || opts.quota === "2026-01-03"
              ? [
                  {
                    author: { login: "chatgpt-codex-connector" },
                    body,
                    createdAt: "2026-01-04",
                  },
                ]
              : []),
          ]),
          reviews: connection([]),
          reviewThreads: {
            totalCount: opts.thread ? 2 : 1,
            nodes: [{ isResolved }],
            pageInfo: { hasNextPage },
          },
          commits: {
            nodes: [
              {
                commit: {
                  pushedDate: "2026-01-02",
                  oid: head,
                  statusCheckRollup: {
                    contexts: {
                      ...connection(jobs.slice(0, 100)),
                      totalCount: jobs.length + Number(!!opts.cut),
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });
  const answers = [
    JSON.stringify(
      opts.thread
        ? [page(true, true), page(false, false)]
        : [page(true, false)],
    ),
    ...(jobs.length > 100
      ? [
          JSON.stringify(
            [jobs.slice(0, 100), jobs.slice(100)].map((nodes, i) => ({
              data: {
                repository: {
                  object: {
                    oid: head,
                    statusCheckRollup: {
                      contexts: {
                        nodes,
                        totalCount: jobs.length,
                        pageInfo: { hasNextPage: i === 0 },
                      },
                    },
                  },
                },
              },
            })),
          ),
        ]
      : []),
    JSON.stringify({ ...base, headRefOid: opts.moved ? other : head }),
  ];
  return readiness(pr, head, opts.brief?.(brief) ?? brief, () => {
    if (opts.fail) throw Error("private");
    return answers.shift()!;
  });
}
test("#2268 pending structure", () =>
  expect(run([job(lint), job(structure, null), job(ubuntu)]).verdict).toBe(
    "NOT_READY",
  ));
test("#2268 failed structure", () =>
  expect(run([job(lint), job(structure, "FAILURE"), job(ubuntu)]).verdict).toBe(
    "NOT_READY",
  ));
test("#2270 failed structure and cancelled tests", () =>
  expect(
    run(
      [job(lint), job(structure, "FAILURE"), job(ubuntu, "CANCELLED")],
      {},
      2270,
      "61c0a9bb",
    ).verdict,
  ).toBe("NOT_READY"));
test("#2246 names all three failing shards", () => {
  const names = [ubuntu, windows, windows.replace("3/4", "4/4")];
  const result = run(
    [...cheap, ...names.map((n) => job(n, "FAILURE"))],
    {},
    2246,
    "2a423754",
  );
  expect(result.verdict).toBe("NOT_READY");
  expect(result.reasons.map((r) => r.message)).toEqual(names);
});
test("running Windows is pending and ready", () => {
  const result = run([...green, job(windows, null)]);
  expect(result.verdict).toBe("READY");
  expect(result.checks).toContainEqual({
    name: windows,
    state: "pending",
    startedAt: null,
    completedAt: null,
  });
});
test("newest rerun wins", () =>
  expect(run([...green, job(ubuntu, "FAILURE", 1)]).verdict).toBe("READY"));
test("head moved", () =>
  expect(run(green, { moved: true }).verdict).toBe("NOT_READY"));
test("draft", () =>
  expect(run(green, { draft: true }).verdict).toBe("NOT_READY"));
test("docs need gate", () => {
  expect(run([...green, job("CI Gate")], { base: "dev" }).verdict).toBe(
    "NOT_READY",
  );
  expect(run([...green, job("CI Gate (dev)")]).verdict).toBe("NOT_READY");
  expect(run([...cheap, job("CI Gate (dev)")]).verdict).toBe("NOT_READY");
  expect(run([...cheap, job("CI Gate (dev)")], { base: "dev" }).verdict).toBe(
    "READY",
  );
  expect(run(cheap).verdict).toBe("NOT_READY");
  expect(run([...cheap, job("CI Gate")]).verdict).toBe("READY");
});
const mainUbuntu = "Verify main (ubuntu-latest, Node 26, tests, shard 1/2)";
const packedUbuntu = "Verify packed (ubuntu-latest, Node 26)";
for (const name of [
  "Verify (ubuntu-latest, Node 24, tests, shard 1/2)",
  ubuntu,
  mainUbuntu,
  "Verify packed affected (ubuntu-latest, Node 24)",
  "Verify packed (ubuntu-latest, Node 24)",
  packedUbuntu,
  "Serve conformance (packed)",
])
  test("pending " + name + " blocks readiness", () =>
    expect(run([...cheap, job("CI Gate"), job(name, null)]).verdict).toBe(
      "NOT_READY",
    ),
  );
test("skipped label jobs do not block selected Ubuntu tests", () =>
  expect(
    run([...green, job(mainUbuntu, "SKIPPED"), job(packedUbuntu, "SKIPPED")])
      .verdict,
  ).toBe("READY"));
test("skipped Ubuntu still needs the docs gate", () => {
  const skipped = [...cheap, job(ubuntu, "SKIPPED")];
  expect(run(skipped).verdict).toBe("NOT_READY");
  expect(run([...skipped, job("CI Gate")]).verdict).toBe("READY");
});
test("open second page thread", () =>
  expect(run(green, { thread: true }).verdict).toBe("NOT_READY"));
test("Codex clean for another head", () =>
  expect(run(green, { old: true }).verdict).toBe("NOT_READY"));
for (const [name, part] of [
  ["missing section", "## Evidence"],
  ["empty section", "## Tests\ncontent"],
  ["another head", "4df918fd"],
  ["another PR", "#2268"],
] as const)
  test(name, () =>
    expect(
      run(green, {
        brief: (s) =>
          s.replace(part, name === "empty section" ? "## Tests" : ""),
      }).verdict,
    ).toBe("NOT_READY"),
  );
test("GitHub error", () =>
  expect(run(green, { fail: true }).verdict).toBe("INCOMPLETE"));
test("truncated checks", () =>
  expect(run(green, { cut: true }).verdict).toBe("INCOMPLETE"));
test("unknown state", () =>
  expect(run([...green, job(windows, "NEW")]).verdict).toBe("INCOMPLETE"));

test("limit after push", () =>
  expect(run(green, { quota: "2026-01-05" })).toMatchObject({
    codex: "quota-exhausted",
    verdict: "READY",
  }));
test("limit before push", () =>
  expect(run(green, { quota: "2026-01-01" }).verdict).toBe("NOT_READY"));
test("clean review after limit", () =>
  expect(run(green, { quota: "2026-01-03" }).codex).toBe("clean"));
test("unexpanded skipped matrix is not an Ubuntu shard", () =>
  expect(
    run([
      ...green,
      job(
        "Verify (ubuntu-latest, Node 24, tests, shard ${{ matrix.shard }})",
        "SKIPPED",
      ),
    ]).verdict,
  ).toBe("READY"));
test("quota does not excuse a Windows timeout", () =>
  expect(
    run([...green, job(windows, "TIMED_OUT")], { quota: "2026-01-05" }).verdict,
  ).toBe("NOT_READY"));
test("full Ubuntu shards count before the gate", () =>
  expect(
    run([
      ...cheap,
      job("Verify (ubuntu-latest, Node 24, tests, shard 1/2)"),
      job("CI Gate", null),
    ]).verdict,
  ).toBe("READY"));
test("a pending rerun supersedes a successful shard", () =>
  expect(run([...green, job(ubuntu, null, 3)]).verdict).toBe("NOT_READY"));
test("brief and GitHub error text stay private", () =>
  expect(
    JSON.stringify(run(green, { fail: true, brief: (s) => s + "private" })),
  ).not.toContain("private"));

test("#2276 ignores cancelled and draft runs while Windows runs", () => {
  const result = run([
    ...green,
    job(windows, null),
    job(
      "needs.changes.outputs.tier == 'quick' && ...",
      "CANCELLED",
      9,
      52725658158,
    ),
    job("CI Gate", "FAILURE", 10, 52725658177),
  ]);
  expect(result.verdict).toBe("READY");
  expect(result.checks.map((c) => c.name)).toEqual([
    lint,
    structure,
    ubuntu,
    windows,
  ]);
});
test("cancelled latest run blocks", () =>
  expect(run([...green, job(windows, "CANCELLED")]).verdict).toBe("NOT_READY"));
test("latest draft run cannot inherit required jobs", () =>
  expect(
    run([...green, job("Quick", "SUCCESS", 3, 52725858530)]).reasons,
  ).toContainEqual({ code: "check_missing", message: lint }));
test("missing workflow run id", () =>
  expect(run([...green, job(windows, null, 3, null)]).verdict).toBe(
    "INCOMPLETE",
  ));
test("another workflow cannot hide a failed job with the same name", () =>
  expect(run([...green, job(lint, "FAILURE", 1, 1, "Other")]).verdict).toBe(
    "NOT_READY",
  ));

test("newest workflow may start on the second page", () =>
  expect(
    run([
      ...Array.from({ length: 100 }, (_, i) =>
        job(String(i), "FAILURE", i + 1, 1),
      ),
      ...green,
    ]).verdict,
  ).toBe("READY"));
