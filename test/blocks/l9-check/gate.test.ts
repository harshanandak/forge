import { expect, test } from "bun:test";
import {
  createCheck,
  type CheckConfig,
  type CheckServices,
  type GateResult,
} from "../../../src/blocks/check/index.ts";
import { createRunnerOutput } from "../../../src/adapters/runner-output/index.ts";
import type { StateRecord } from "../../../src/generated/types.ts";
import type { ProcessResult } from "../../../src/ports/process.ts";
import { captured, trackedChanges } from "./fakes.ts";
import { hash } from "../../../src/blocks/check/receipt.ts";
import entry from "../../../src/blocks/check/entry.cts";
import { checkCrypto } from "../../../src/blocks/check/support.ts";
import type { CatalogServices } from "../../../src/blocks/check/services.ts";
import type { HandlerArgs } from "../../../src/contract/author.ts";
import { checkResult } from "../../../src/assembly/check-result.ts";
import { exitCode } from "../../../src/surface/result.ts";
import type { Catalog } from "../../../src/core/catalog/index.ts";

import recordings from "./github-receipts.json" with { type: "json" };

const head = "a".repeat(40);
// The default reviewer (the Codex connector) is always checked; the fake prints what the real jq filter would.
const reviewLine = `<!-- codex-review-state:v1 ${JSON.stringify({
  code_review: {
    commit_sha: head,
    has_any_findings: false,
    has_unresolved_findings: false,
    status: "completed",
  },
})} -->`;
const base = "c".repeat(40);

function ciPage(checks: unknown, oid = head, endCursor: string | null = null) {
  return {
    data: {
      repository: {
        object: {
          oid,
          statusCheckRollup: {
            contexts: {
              totalCount: Array.isArray(checks) ? checks.length : 0,
              nodes: Array.isArray(checks)
                ? checks.map(
                    (
                      check: { name?: unknown; state?: unknown; app?: string },
                      index,
                    ) => ({
                      __typename: "CheckRun",
                      databaseId: index + 1,
                      checkSuite: check.app
                        ? { app: { slug: check.app }, workflowRun: null }
                        : { workflowRun: { workflow: { databaseId: 10 } } },
                      name: check.name,
                      status:
                        check.state === "IN_PROGRESS"
                          ? "IN_PROGRESS"
                          : "COMPLETED",
                      conclusion: check.state,
                      isRequired: true,
                    }),
                  )
                : checks,
              pageInfo: { hasNextPage: endCursor !== null, endCursor },
            },
          },
        },
      },
    },
  };
}
const config: CheckConfig = {
  commands: { structure: "tool check" },
  timeoutMs: 1000,
  maxOutputBytes: 8192,
  outputHeadBytes: 1024,
  outputTailBytes: 1024,
  maxMetadataBytes: 32768,
  maxReceiptBytes: 262144,
  report: "exit-code",
  stopOnFailure: true,
  inputs: [],
  maxInputBytes: 1048576,
  environment: [],
};
const pullPage =
  "repos/org/repo/pulls?state=all&head=org%3Afeat%2Fx&per_page=2";
const eventPage = "repos/org/repo/issues/7/events?per_page=100&page=";
const before = "2026-01-01T00:00:00Z";
const at = "2026-01-01T00:00:01Z";
const after = "2026-01-01T00:00:02Z";
const currentPull = {
  base: {
    ref: "main",
    repo: { full_name: "org/repo", default_branch: "main" },
  },
  created_at: before,
  closed_at: null,
  id: 7,
  number: 7,
  state: "open",
  head: { ref: "feat/x", sha: head, repo: { full_name: "org/repo" } },
};
function fixture(
  headRefName: unknown = "feat/x",
  policy: {
    branch?: string;
    mergeable?: string;
    laterMergeable?: string;
    laterName?: string;
    laterBranch?: string;
    strict?: unknown;
    laterStrict?: boolean;
    rules?: unknown;
    failRead?: boolean;
  } = {},
  identity = { sha: head, repo: "org/repo", number: 7 },
) {
  const { sha: currentHead, repo, number } = identity;
  const branch = policy.branch ?? "main";
  const history = new Map<string, unknown>([
    [pullPage, [currentPull]],
    [eventPage + "1", []],
  ]);
  const actions = new Map<string, unknown>([
    [
      "jobs/1",
      {
        id: 1,
        name: "CI Gate",
        head_sha: head,
        run_id: 42,
        conclusion: "success",
      },
    ],
    [
      "runs/42",
      {
        id: 42,
        created_at: at,
        head_repository: currentPull.head.repo,
        head_branch: "feat/x",
        status: "completed",
        head_sha: head,
        path: ".github/workflows/ci.yml",
        event: "pull_request",
        conclusion: "success",
        repository: { full_name: "org/repo" },
        pull_requests: [{ number: 7 }],
      },
    ],
  ]);
  let policyReads = 0;
  const records = new Map<string, StateRecord>();
  let receiptHead = currentHead;
  let receiptExit = 0;
  let now = 1_700_000_000_000;
  let views = 0;
  let laterHead = currentHead;
  let bounce = false;
  const headHistory: string[] = [];
  let pinnedChecks: unknown;
  let pinnedFilePages: unknown;
  let ciPages: unknown;
  let comparePages: unknown;
  let laterBase = base;
  let checks: unknown = [{ name: "CI Gate", state: "SUCCESS", bucket: "pass" }];
  let pages: unknown = [
    {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [{ id: "thread-1", isResolved: true }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    },
  ];
  let filePages: unknown = [[{ filename: "src/main.ts", status: "modified" }]];
  let changedFiles = 1;
  let state = "OPEN";
  let mergeStateStatus = "CLEAN";
  let corrupt: Partial<ProcessResult> = {};
  let throwProcess = false;
  const calls: string[][] = [];
  const services: CheckServices = {
    root: "/project",
    environment: { GH_TOKEN: "test-placeholder" },
    clock: { now: () => now },
    output: createRunnerOutput(),
    snapshot: () =>
      Promise.resolve({
        head: receiptHead,
        filesDigest: "sha256:" + "b".repeat(64),
      }),
    state: {
      get: (key) => records.get(key),
      list: (prefix = "") =>
        [...records.values()].filter((r) => r.key.startsWith(prefix)),
      events: () => [],
      put(key, value) {
        const record: StateRecord = {
          namespace: "check",
          key,
          value: structuredClone(value),
          revision: 1,
          updatedAt: "2023-11-14T22:13:20.000Z",
          updatedBy: { kind: "human", id: "test" },
        };
        records.set(key, record);
        return record;
      },
    },
    process: {
      capability: "forge.process/v1",
      resolve: (path) => ({ kind: "resolved", path }),
      run(executable, args, options) {
        if (executable.path !== "gh")
          return Promise.resolve(
            captured(
              {
                exitCode: receiptExit,
                signal: null,
                stdout: "checked",
                stderr: "",
                timedOut: false,
                truncated: false,
                durationMs: 1,
              },
              options,
            ),
          );
        calls.push([...args]);
        expect(options.env.GH_TOKEN).toBe("test-placeholder");
        if (throwProcess) throw new Error("process failed");
        let stdout: string;
        if (args[0] === "pr" && args[1] === "merge") stdout = "";
        else if (args.includes("state,headRefOid,mergeCommit"))
          stdout = JSON.stringify({
            state: "MERGED",
            headRefOid: currentHead,
            mergeCommit: { oid: base },
          });
        else if (args[0] === "pr" && args[1] === "view") {
          headHistory.push(views === 0 ? currentHead : laterHead);
          stdout = JSON.stringify({
            headRefOid: ++views === 1 ? currentHead : laterHead,
            headRefName:
              views === 1 ? headRefName : (policy.laterBranch ?? headRefName),
            headRepositoryOwner: { login: repo.split("/")[0] },
            baseRefOid: views === 1 ? base : laterBase,
            baseRefName: views === 1 ? branch : (policy.laterName ?? branch),
            mergeable:
              (views === 1 ? policy.mergeable : policy.laterMergeable) ??
              "MERGEABLE",
            state,
            mergeStateStatus,
            url: `https://github.com/${repo}/pull/${number}`,
            changedFiles,
          });
        } else if (args[0] === "pr" && args[1] === "checks")
          stdout = JSON.stringify(checks);
        else if (args[0] === "api") {
          if (history.has(args[1]!))
            stdout = JSON.stringify(history.get(args[1]!));
          else if (args[1] === branchPath) throw new Error("unavailable");
          else if (args[1]?.startsWith(`repos/${repo}/actions/`)) {
            const response = actions.get(
              args[1].slice(`repos/${repo}/actions/`.length),
            );
            if (response === undefined) throw new Error("Actions read failed");
            stdout = JSON.stringify(response);
          } else if (args.some((arg) => arg.includes("statusCheckRollup"))) {
            expect(args).toContain(`head=${currentHead}`);
            stdout = JSON.stringify(
              ciPages ?? [ciPage(pinnedChecks ?? checks)],
            );
          } else if (
            args[1] ===
            `repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`
          ) {
            if (policy.failRead) throw new Error("unavailable");
            stdout = JSON.stringify({
              strict:
                ++policyReads === 1
                  ? (policy.strict ?? false)
                  : (policy.laterStrict ?? false),
            });
          } else if (
            args[1] ===
            `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`
          ) {
            expect(args).toContain("--paginate");
            expect(args).toContain("--slurp");
            stdout = JSON.stringify(policy.rules ?? [[]]);
          } else if (args[1]?.includes("/compare/")) {
            expect(args[1]).toContain(`${base}...${currentHead}`);
            if (args.includes("--slurp") && args.includes("--jq"))
              throw new Error("gh api rejects --slurp with --jq");
            const files = pinnedFilePages ?? filePages;
            const raw =
              comparePages ??
              (Array.isArray(files)
                ? files.map((_page, index) => ({
                    status: "ahead",
                    base_commit: { sha: base },
                    ...(index === 0 ? { files: files.flat() } : {}),
                  }))
                : files);
            const jq = args.indexOf("--jq");
            stdout =
              jq === -1
                ? JSON.stringify(raw)
                : (expect(args[jq + 1]).not.toContain("patch"),
                  (Array.isArray(raw) ? raw : [raw])
                    .map((page) => JSON.stringify(projectCompare(page)))
                    .join("\n"));
          } else if (args[1]?.includes(`/issues/${number}/comments`))
            stdout = reviewLine.replace(head, currentHead);
          else
            stdout = JSON.stringify(args[1] === "graphql" ? pages : filePages);
        } else throw new Error(`Unexpected gh command: ${args.join(" ")}`);
        if (bounce && headHistory.length === 1)
          headHistory.push("b".repeat(40));
        const overLimit =
          options.maxOutputBytes !== undefined &&
          Buffer.byteLength(stdout, "utf8") > options.maxOutputBytes;
        return Promise.resolve({
          exitCode: 0,
          signal: null,
          stdout,
          stderr: "",
          timedOut: false,
          truncated: overLimit,
          durationMs: 1,
          ...corrupt,
        });
      },
    },
  };
  const check = createCheck(services);
  return {
    history,
    actions,
    records,
    calls,
    headHistory,
    services,
    async receipt(options: { head?: string; exit?: number } = {}) {
      receiptHead = options.head ?? head;
      receiptExit = options.exit ?? 0;
      now += 1000;
      return await createCheck(services).run({}, config);
    },
    gate(
      gateConfig: CheckConfig = config,
      scope?: { signal: AbortSignal; deadline: number },
    ) {
      return check.gate({ pr: number }, gateConfig, scope);
    },
    alter(options: {
      laterHead?: string;
      laterBase?: string;
      bounce?: boolean;
      pinnedChecks?: unknown;
      pinnedFilePages?: unknown;
      ciPages?: unknown;
      comparePages?: unknown;
      checks?: unknown;
      pages?: unknown;
      filePages?: unknown;
      changedFiles?: number;
      state?: string;
      mergeStateStatus?: string;
      corrupt?: Partial<ProcessResult>;
      throwProcess?: boolean;
    }) {
      laterHead = options.laterHead ?? laterHead;
      laterBase = options.laterBase ?? laterBase;
      bounce = options.bounce ?? bounce;
      pinnedChecks = options.pinnedChecks ?? pinnedChecks;
      pinnedFilePages = options.pinnedFilePages ?? pinnedFilePages;
      ciPages = options.ciPages ?? ciPages;
      comparePages = options.comparePages ?? comparePages;
      checks = options.checks ?? checks;
      pages = options.pages ?? pages;
      filePages = options.filePages ?? filePages;
      changedFiles = options.changedFiles ?? changedFiles;
      state = options.state ?? state;
      mergeStateStatus = options.mergeStateStatus ?? mergeStateStatus;
      corrupt = options.corrupt ?? corrupt;
      throwProcess = options.throwProcess ?? throwProcess;
    },
  };
}
async function refuses(
  f: ReturnType<typeof fixture>,
  code: string,
  gateConfig?: CheckConfig,
) {
  const result = await f.gate(gateConfig);
  expect(result.verdict).toBe("REFUSED");
  expect(result.reasons.map((reason) => reason.code)).toContain(code);
}

test("gate passes only with a verified current-head receipt and complete GitHub evidence", async () => {
  const f = fixture();
  const receipt = await f.receipt();
  const result = await f.gate();
  expect(result).toMatchObject({
    verdict: "PASS",
    head,
    receipt: receipt.id,
    checks: [{ name: "CI Gate", state: "SUCCESS" }],
    unresolvedThreads: 0,
    doorPaths: [],
    reasons: [],
  });
  expect(f.calls.filter((args) => args[1] === "view")).toHaveLength(2);
  expect(
    f.calls.some((args) =>
      args.some((arg) => arg.includes("isRequired(pullRequestNumber:$n)")),
    ),
  ).toBe(true);
  expect(f.calls.some((args) => args[1] === "checks")).toBe(false);
  expect(f.calls.find((args) => args[0] === "api")).toContain("--paginate");
  expect(f.calls.find((args) => args[0] === "api")).toContain("--slurp");
}, 1000);

for (const branch of ["prototype/x", "Prototype/x", "PROTOTYPE/x"])
  test(`gate refuses ${branch} with a direction to port the decision into a slice`, async () => {
    const f = fixture(branch);
    await f.receipt();
    const result = await f.gate();
    expect(result.verdict).toBe("REFUSED");
    expect(result.reasons).toContainEqual({
      code: "PROTOTYPE_BRANCH",
      detail: `${branch}: prototype branches never merge; port the decision into a slice`,
    });
  }, 1000);

for (const branch of [
  "prototypes/x",
  "prototype",
  "feat/prototype/x",
  "feat/x",
])
  test(`gate allows ${branch} with complete evidence`, async () => {
    const f = fixture(branch);
    await f.receipt();
    expect((await f.gate()).verdict).toBe("PASS");
  }, 1000);

test("gate preserves normal branch evidence collection without another gh call", async () => {
  const f = fixture("feat/x");
  await f.receipt();
  expect((await f.gate()).verdict).toBe("PASS");
  const views = f.calls.filter(
    (args) => args[0] === "pr" && args[1] === "view",
  );
  expect(views).toHaveLength(2);
  for (const args of views)
    expect(args[args.indexOf("--json") + 1]?.split(",")).toContain(
      "headRefName",
    );
  expect(f.calls).toHaveLength(6);
}, 1000);

test("gate refuses empty or malformed head branch evidence", async () => {
  for (const headRefName of ["", " ", null, 7]) {
    const f = fixture(headRefName);
    await f.receipt();
    await refuses(f, "GITHUB_EVIDENCE_INVALID");
  }
}, 1000);

for (const [name, options, code] of [
  ["no receipt", null, "RECEIPT_MISSING"],
  ["older head", { head: "b".repeat(40) }, "RECEIPT_HEAD_MISMATCH"],
  ["failed receipt", { exit: 1 }, "RECEIPT_NOT_PASS"],
] as const)
  test(`gate refuses ${name}`, async () => {
    const f = fixture();
    if (options) await f.receipt(options);
    await refuses(f, code);
  }, 1000);

test("gate refuses tampered receipts", async () => {
  const f = fixture();
  const receipt = await f.receipt();
  const record = f.records.get(`runs/${receipt.id}`)!;
  f.records.set(record.key, {
    ...record,
    value: { ...receipt, subject: "bad" },
  });
  await refuses(f, "RECEIPT_INVALID");
}, 1000);

test("gate requires every configured receipt check", async () => {
  const f = fixture();
  await f.receipt();
  await refuses(f, "RECEIPT_CHECK_MISSING", {
    ...config,
    gate: { receiptChecks: ["structure", "typecheck"] },
  });
}, 1000);

for (const [name, checks, code] of [
  [
    "failing check",
    [{ name: "CI Gate", state: "FAILURE", bucket: "fail" }],
    "REQUIRED_CHECK_FAILED",
  ],
  [
    "pending check",
    [{ name: "CI Gate", state: "IN_PROGRESS", bucket: "pending" }],
    "REQUIRED_CHECK_FAILED",
  ],
  ["empty protection", [], "REQUIRED_CHECKS_EMPTY"],
  [
    "malformed checks",
    [{ name: "CI Gate", bucket: "pass" }],
    "GITHUB_EVIDENCE_INVALID",
  ],
] as const)
  test(`gate refuses ${name}`, async () => {
    const f = fixture();
    await f.receipt();
    f.alter({
      checks,
    });
    await refuses(f, code);
  }, 1000);

test("github-required passes when a newer run supersedes a failed run", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    checks: [
      { name: "CI Gate", state: "FAILURE" },
      { name: "CI Gate", state: "SUCCESS" },
    ],
  });
  expect(await f.gate()).toMatchObject({
    verdict: "PASS",
    checks: [{ name: "CI Gate", state: "SUCCESS" }],
  });
}, 1000);

test("github-required refuses when a newer failure supersedes a successful run", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    checks: [
      { name: "CI Gate", state: "SUCCESS" },
      { name: "CI Gate", state: "FAILURE" },
    ],
  });
  const result = await f.gate();
  expect(result.verdict).toBe("REFUSED");
  expect(result.reasons.map(({ code }) => code)).toContain(
    "REQUIRED_CHECK_FAILED",
  );
  expect(result.checks).toEqual([{ name: "CI Gate", state: "FAILURE" }]);
}, 1000);

test("a passing check from another app cannot supersede a required failure with the same name", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    checks: [
      { name: "build", state: "FAILURE", app: "first-app" },
      { name: "build", state: "SUCCESS", app: "second-app" },
    ],
  });
  await refuses(f, "REQUIRED_CHECK_FAILED", {
    ...config,
    gate: { requiredChecks: ["build"] },
  });
}, 1000);

test("dev gate cannot satisfy main", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    checks: [{ name: "CI Gate (dev)", state: "SUCCESS", bucket: "pass" }],
  });
  await refuses(f, "REQUIRED_CHECK_MISSING", {
    ...config,
    gate: { requiredChecks: ["CI Gate"] },
  });
}, 1000);

test("only Forge's own dev branch renames its required gate", async () => {
  const named = { ...config, gate: { requiredChecks: ["CI Gate"] } };
  for (const [repo, name, verdict] of [
    ["org/repo", "CI Gate", "PASS"],
    ["org/repo", "CI Gate (dev)", "REFUSED"],
    ["harshanandak/forge", "CI Gate", "REFUSED"],
    ["harshanandak/forge", "CI Gate (dev)", "PASS"],
  ] as const) {
    const f = fixture(
      "feat/x",
      { branch: "dev" },
      { sha: head, repo, number: 7 },
    );
    await f.receipt();
    f.alter({ checks: [{ name, state: "SUCCESS", bucket: "pass" }] });
    const result = await f.gate(named);
    expect([repo, name, result.verdict]).toEqual([repo, name, verdict]);
  }
}, 1000);

test("named required checks must be present; unrelated failure is not required", async () => {
  const f = fixture();
  await f.receipt();
  await refuses(f, "REQUIRED_CHECK_MISSING", {
    ...config,
    gate: { requiredChecks: ["absent"] },
  });
  const g = fixture();
  await g.receipt();
  g.alter({
    checks: [
      { name: "CI Gate", state: "SUCCESS", bucket: "pass" },
      { name: "optional", state: "FAILURE", bucket: "fail" },
    ],
  });
  expect(
    (await g.gate({ ...config, gate: { requiredChecks: ["CI Gate"] } }))
      .verdict,
  ).toBe("PASS");
}, 1000);

test("gate counts unresolved review threads on later pages", async () => {
  const f = fixture();
  await f.receipt();
  const page = (isResolved: boolean, hasNextPage: boolean) => ({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [{ id: isResolved ? "one" : "two", isResolved }],
            pageInfo: { hasNextPage, endCursor: hasNextPage ? "cursor" : null },
          },
        },
      },
    },
  });
  f.alter({ pages: [page(true, true), page(false, false)] });
  await refuses(f, "UNRESOLVED_THREADS");
}, 1000);

test("gate refuses incomplete review pagination and GraphQL errors", async () => {
  for (const pages of [
    [],
    [{ errors: [{ message: "not authorized" }] }],
    [
      {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: "cursor" },
              },
            },
          },
        },
      },
    ],
  ]) {
    const f = fixture();
    await f.receipt();
    f.alter({ pages });
    await refuses(f, "GITHUB_EVIDENCE_INVALID");
  }
}, 1000);

test("gate refuses configured door globs including a root match for double-star", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    changedFiles: 3,
    filePages: [
      [
        { filename: "src/main.ts", status: "modified" },
        { filename: "migrations/new.sql", status: "added" },
        { filename: "release.yml", status: "modified" },
      ],
    ],
  });
  const gateConfig = {
    ...config,
    gate: { doorPaths: ["migrations/**", "**/release.yml"] },
  };
  await refuses(f, "DOOR_PATH_TOUCHED", gateConfig);
}, 1000);

test("gate refuses renaming a protected source outside its door glob", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    filePages: [
      [
        {
          filename: "archive/critical.sql",
          previous_filename: "migrations/critical.sql",
          status: "renamed",
        },
      ],
    ],
  });
  await refuses(f, "DOOR_PATH_TOUCHED", {
    ...config,
    gate: { doorPaths: ["migrations/**"] },
  });
}, 1000);

test("gate checks renamed destinations in paginated comparisons", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    changedFiles: 2,
    filePages: [
      [{ filename: "src/main.ts", status: "modified" }],
      [
        {
          filename: "migrations/critical.sql",
          previous_filename: "archive/critical.sql",
          status: "renamed",
        },
      ],
    ],
  });
  const result = await f.gate({
    ...config,
    gate: { doorPaths: ["migrations/**"] },
  });
  expect(result.verdict).toBe("REFUSED");
  expect(result.doorPaths).toEqual(["migrations/critical.sql"]);
  const requests = f.calls.filter((args) => args[0] === "api");
  expect(requests).toHaveLength(4);
  for (const args of requests)
    expect(
      args.slice(
        args.indexOf("--hostname") + 1,
        args.indexOf("--hostname") + 2,
      ),
    ).toEqual(["github.com"]);
}, 1000);

test("gate refuses incomplete, capped or malformed file evidence", async () => {
  for (const options of [
    { filePages: [] },
    { filePages: [[{ filename: "new.sql", status: "renamed" }]] },
    {
      filePages: [
        [{ filename: "new.sql", previous_filename: " ", status: "renamed" }],
      ],
    },
    { filePages: [[{ filename: "new.sql", status: "unknown" }]] },
    { changedFiles: 2 },
    { changedFiles: 301 },
    {
      changedFiles: 2,
      filePages: [
        [
          { filename: "same.sql", status: "modified" },
          { filename: "same.sql", status: "modified" },
        ],
      ],
    },
  ]) {
    const f = fixture();
    await f.receipt();
    f.alter(options);
    await refuses(f, "GITHUB_EVIDENCE_INVALID");
  }
}, 1000);

test("gate refuses a head that moves during evidence collection", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({ laterHead: "b".repeat(40) });
  await refuses(f, "HEAD_MOVED");
}, 1000);

test("gate cannot use B's clean files when the head moves A -> B -> A", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    bounce: true,
    pinnedFilePages: [
      [{ filename: "migrations/critical.sql", status: "modified" }],
    ],
  });
  const result = await f.gate({
    ...config,
    gate: { doorPaths: ["migrations/**"] },
  });
  expect(f.headHistory).toEqual([head, "b".repeat(40), head]);
  expect(result.verdict).toBe("REFUSED");
  expect(result.doorPaths).toEqual(["migrations/critical.sql"]);
}, 1000);

test("gate cannot use B's green CI when the head moves A -> B -> A", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    bounce: true,
    pinnedChecks: [{ name: "CI Gate", state: "FAILURE", bucket: "fail" }],
  });
  await refuses(f, "REQUIRED_CHECK_FAILED");
  expect(f.headHistory).toEqual([head, "b".repeat(40), head]);
}, 1000);

test("gate refuses unbound or incomplete commit CI evidence", async () => {
  const wrongHead = ciPage([], "b".repeat(40));
  const missingPage = ciPage([]);
  missingPage.data.repository.object.statusCheckRollup.contexts.pageInfo = {
    hasNextPage: true,
    endCursor: "more",
  };
  const missingContext = ciPage([]);
  missingContext.data.repository.object.statusCheckRollup.contexts.totalCount = 1;
  for (const ciPages of [
    [],
    [wrongHead],
    [missingPage],
    [missingContext],
    [{ errors: [{ message: "denied" }] }],
  ]) {
    const f = fixture();
    await f.receipt();
    f.alter({ ciPages });
    await refuses(f, "GITHUB_EVIDENCE_INVALID");
  }
}, 1000);

test("gate reads required CI on later pages and supports commit statuses", async () => {
  const first = ciPage([]);
  first.data.repository.object.statusCheckRollup.contexts.totalCount = 1;
  first.data.repository.object.statusCheckRollup.contexts.pageInfo = {
    hasNextPage: true,
    endCursor: "more",
  };
  const last = ciPage([]);
  last.data.repository.object.statusCheckRollup.contexts.totalCount = 1;
  last.data.repository.object.statusCheckRollup.contexts.nodes = [
    {
      __typename: "StatusContext",
      context: "CI Gate",
      state: "SUCCESS",
      isRequired: true,
    },
  ];
  const f = fixture();
  await f.receipt();
  f.alter({ ciPages: [first, last] });
  expect((await f.gate()).checks).toEqual([
    { name: "CI Gate", state: "SUCCESS" },
  ]);
  expect((await f.gate()).verdict).toBe("PASS");
}, 1000);

test("gate refuses a changed base and unbound compare evidence", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({ laterBase: "d".repeat(40) });
  await refuses(f, "BASE_MOVED");
  const g = fixture();
  await g.receipt();
  g.alter({
    comparePages: [
      {
        base_commit: { sha: "d".repeat(40) },
        files: [{ filename: "src/main.ts", status: "modified" }],
      },
    ],
  });
  await refuses(g, "GITHUB_EVIDENCE_INVALID");
}, 1000);

function projectCompare(page: unknown) {
  if (typeof page !== "object" || !page) return page;
  const r = page as Record<string, unknown>;
  const sha = (r.base_commit as { sha?: unknown } | null)?.sha ?? null;
  if (!("files" in r)) return { status: r.status, base_commit: { sha } };
  const files = Array.isArray(r.files)
    ? r.files.map((item: unknown) => {
        if (typeof item !== "object" || !item) return item;
        const { filename, status, previous_filename } = item as Record<
          string,
          unknown
        >;
        return "previous_filename" in item
          ? { filename, status, previous_filename }
          : { filename, status };
      })
    : r.files;
  return { status: r.status, base_commit: { sha }, files };
}

test("gate passes when compare patches exceed the output limit", async () => {
  const f = fixture();
  await f.receipt();
  const patch = "x".repeat(300_000);
  f.alter({ filePages: [[{ filename: "a.ts", status: "modified", patch }]] });
  expect((await f.gate()).verdict).toBe("PASS");
  const compare = f.calls.find((a) => a[1]?.includes("/compare/"));
  expect(compare).toContain("--jq");
  expect(compare).not.toContain("--slurp");
}, 1000);

test("divergence needs fresh non-strict policy and a stable mergeable base", async () => {
  for (const [policy, code] of [
    [{ mergeable: "CONFLICTING" }, "BASE_NOT_UPDATED"],
    [{ mergeable: "UNKNOWN" }, "BASE_NOT_UPDATED"],
    [{ strict: "false" }, "BASE_NOT_UPDATED"],
    [{ rules: [] }, "BASE_NOT_UPDATED"],
    [{ rules: [[{ type: "merge_queue" }]] }, "BASE_NOT_UPDATED"],
    [
      {
        rules: [
          [
            {
              type: "required_status_checks",
              parameters: { strict_required_status_checks_policy: true },
            },
          ],
        ],
      },
      "BASE_NOT_UPDATED",
    ],
    [{ laterStrict: true }, "BASE_NOT_UPDATED"],
    [{ laterName: "release" }, "BASE_MOVED"],
    [{ laterMergeable: "UNKNOWN" }, "PR_NOT_MERGEABLE"],
    [{ failRead: true }, "GITHUB_EVIDENCE_INVALID"],
  ] as const) {
    const f = fixture("feat/x", policy);
    await f.receipt();
    f.alter({
      comparePages: [
        {
          status: "diverged",
          base_commit: { sha: base },
          files: [{ filename: "src/main.ts", status: "modified" }],
        },
      ],
    });
    await refuses(f, code);
  }
}, 1000);

test("divergence accepts a non-strict base name containing a plus sign", async () => {
  const f = fixture("feat/x", { branch: "release+hotfix" });
  await f.receipt();
  f.alter({
    comparePages: [
      {
        status: "diverged",
        base_commit: { sha: base },
        files: [{ filename: "src/main.ts", status: "modified" }],
      },
    ],
  });
  expect((await f.gate()).verdict).toBe("PASS");
  const encoded = encodeURIComponent("release+hotfix");
  expect(
    f.calls.some(
      (a) =>
        a[1] ===
        `repos/org/repo/branches/${encoded}/protection/required_status_checks`,
    ),
  ).toBe(true);
  expect(
    f.calls.some((a) => a[1] === `repos/org/repo/rules/branches/${encoded}`),
  ).toBe(true);
}, 1000);

test("divergence refuses base names with forbidden characters or traversal", async () => {
  for (const branch of [
    "release hotfix",
    "release?hotfix",
    "release#hotfix",
    "release%hotfix",
    "release..hotfix",
  ]) {
    const f = fixture("feat/x", { branch });
    await f.receipt();
    f.alter({
      comparePages: [
        {
          status: "diverged",
          base_commit: { sha: base },
          files: [{ filename: "src/main.ts", status: "modified" }],
        },
      ],
    });
    await refuses(f, "BASE_NOT_UPDATED");
    expect(
      f.calls.some(
        (a) =>
          a[1]?.includes("/protection/required_status_checks") ||
          a[1]?.includes("/rules/branches/"),
      ),
    ).toBe(false);
  }
}, 1000);

test("gate refuses malformed or incomplete compare output", async () => {
  const file = { filename: "a.ts", status: "modified" };
  const page = { status: "ahead", base_commit: { sha: base }, files: [file] };
  for (const comparePages of [
    [],
    [null],
    [{ base_commit: { sha: base }, files: [file] }],
    [page, { status: "ahead", base_commit: { sha: base }, files: [] }],
  ]) {
    const f = fixture();
    await f.receipt();
    f.alter({ comparePages });
    await refuses(f, "GITHUB_EVIDENCE_INVALID");
  }
  for (const stdout of [`${JSON.stringify(page)}\n{`, ""]) {
    const f = fixture();
    await f.receipt();
    f.alter({ corrupt: { stdout } });
    await refuses(f, "GITHUB_EVIDENCE_INVALID");
  }
}, 1000);

for (const [state, mergeStateStatus] of [
  ["CLOSED", "CLEAN"],
  ["OPEN", "BLOCKED"],
  ["OPEN", "UNKNOWN"],
])
  test(`gate refuses ${state}/${mergeStateStatus}`, async () => {
    const f = fixture();
    await f.receipt();
    f.alter({ state: state!, mergeStateStatus: mergeStateStatus! });
    await refuses(f, "PR_NOT_MERGEABLE");
  }, 1000);

for (const corrupt of [
  { exitCode: 1 },
  { timedOut: true },
  { truncated: true },
  { signal: "SIGTERM" },
  { stdout: "not-json" },
])
  test(`gate fails closed on ${JSON.stringify(corrupt)}`, async () => {
    const f = fixture();
    await f.receipt();
    f.alter({ corrupt });
    expect((await f.gate()).verdict).toBe("REFUSED");
  }, 1000);

test("gate fails closed when process service throws", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({ throwProcess: true });
  expect((await f.gate()).verdict).toBe("REFUSED");
}, 1000);

test("a newer failure outvotes an older pass at the same head", async () => {
  const f = fixture();
  await f.receipt();
  await f.receipt({ exit: 1 });
  await refuses(f, "RECEIPT_NOT_PASS", {
    ...config,
    gate: { receiptChecks: ["structure"] },
  });
}, 1000);

test("a newer pass supersedes a failure at the same head", async () => {
  const f = fixture();
  await f.receipt({ exit: 1 });
  const latest = await f.receipt();
  expect(await f.gate()).toMatchObject({ verdict: "PASS", receipt: latest.id });
}, 1000);

for (const phase of ["before", "after", "both"])
  test(`a dirty-tree receipt ${phase} cannot pass the head delivery gate`, async () => {
    const f = fixture();
    trackedChanges(f.services, [
      phase === "after" ? [] : ["behavior.txt"],
      phase === "before" ? [] : ["behavior.txt"],
    ]);
    await f.receipt();
    const result = await f.gate();
    expect(result.verdict).toBe("REFUSED");
    const dirty = result.reasons.find(
      (reason) => reason.code === "TRACKED_INPUTS_DIRTY",
    );
    expect(dirty).toBeDefined();
    expect(dirty?.detail).toContain("behavior.txt");
    trackedChanges(f.services, [[], []]);
    await f.receipt();
    expect((await f.gate()).verdict).toBe("PASS");
  }, 1000);

test("separate clean runs cannot revive an older combined dirty receipt", async () => {
  const f = fixture();
  let now = 1_700_000_000_000;
  f.services.clock.now = () => ++now;
  const checks = {
    ...config,
    commands: { A: "tool check", B: "tool check" },
    gate: { receiptChecks: ["A", "B"] },
  };
  trackedChanges(f.services, [["behavior.txt"]]);
  await createCheck(f.services).run({}, checks);
  trackedChanges(f.services, [[]]);
  const engine = createCheck(f.services);
  await engine.run({ checks: ["A"] }, checks);
  await engine.run({ checks: ["B"] }, checks);
  await refuses(f, "RECEIPT_CHECK_MISSING", checks);
}, 1000);

test("conflicting results in the same millisecond refuse regardless of UUID order", async () => {
  const f = fixture();
  const pass = await f.receipt();
  const failed = await f.receipt({ exit: 1 });
  const { digest: _digest, ...body } = {
    ...failed,
    id: "00000000-0000-0000-0000-000000000000",
    checkedAt: pass.checkedAt,
  };
  const key = `runs/${body.id}`;
  f.records.delete(`runs/${failed.id}`);
  f.records.set(key, {
    ...f.records.get(`runs/${pass.id}`)!,
    key,
    value: { ...body, digest: hash(body) },
  });
  await refuses(f, "RECEIPT_NOT_PASS");
}, 1000);

test("gate chooses the newest eligible verified receipt", async () => {
  const f = fixture();
  await f.receipt();
  const latest = await f.receipt();
  expect((await f.gate()).receipt).toBe(latest.id);
  await f.receipt({ exit: 1 });
  await refuses(f, "RECEIPT_NOT_PASS");
}, 1000);

test("an explicit empty required list refuses", async () => {
  const f = fixture();
  await f.receipt();
  await refuses(f, "REQUIRED_CHECKS_EMPTY", {
    ...config,
    gate: { requiredChecks: [] },
  });
}, 1000);

test("invalid file paths refuse instead of bypassing door globs", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({
    filePages: [
      [{ filename: "migrations/escaped\tname.sql", status: "added" }],
    ],
  });
  await refuses(f, "GITHUB_EVIDENCE_INVALID", {
    ...config,
    gate: { doorPaths: ["migrations/**"] },
  });
}, 1000);

test("cancelled and expired gates refuse before launching gh", async () => {
  for (const aborted of [true, false]) {
    const f = fixture();
    await f.receipt();
    const controller = new AbortController();
    if (aborted) controller.abort();
    const result = await f.gate(config, {
      signal: controller.signal,
      deadline: aborted ? 1_800_000_000_000 : 1,
    });
    expect(result.verdict).toBe("REFUSED");
    expect(f.calls).toHaveLength(0);
  }
}, 1000);

test("captured gate handler selects gh credentials and returns configured receipt checks", async () => {
  const f = fixture();
  await f.receipt();
  const handlers = entry as unknown as {
    "check.gate"(
      args: HandlerArgs<{ pr: number }, CheckConfig, CatalogServices>,
    ): Promise<GateResult>;
    "check.list"(
      args: HandlerArgs<Record<string, never>, CheckConfig, CatalogServices>,
    ): { commands: readonly string[]; receiptChecks: readonly string[] };
  };
  const services: CatalogServices = {
    process: f.services.process,
    state: f.services.state,
    output: f.services.output,
    crypto: checkCrypto,
    files: {
      root: f.services.root,
      read: () => undefined,
      snapshot: f.services.snapshot,
    },
    environment: {
      select(names) {
        expect(names).toContain("GH_TOKEN");
        return f.services.environment;
      },
    },
  };
  const args = {
    services,
    config: { ...config, gate: { receiptChecks: ["structure"] } },
    signal: new AbortController().signal,
    deadline: Date.now() + 1000,
  };
  expect(handlers["check.list"]({ ...args, input: {} })).toEqual({
    commands: ["structure"],
    receiptChecks: ["structure"],
  });
  expect(
    (await handlers["check.gate"]({ ...args, input: { pr: 7 } })).verdict,
  ).toBe("PASS");
}, 1000);

test("gate envelope preserves refusals with exit 1 and passes with exit 0 through aliases", () => {
  const catalog = {
    resolve: () => ({
      block: { manifest: { id: "forge/check" } },
      operation: { declaredOp: "check.gate" },
    }),
  } as unknown as Catalog;
  for (const verdict of ["PASS", "REFUSED"] as const) {
    const result = {
      verdict,
      head,
      checks: [],
      unresolvedThreads: 0,
      doorPaths: [],
      reasons: [],
    };
    const envelope = checkResult(catalog, "verify.gate", {
      ok: true,
      op: "verify.gate",
      status: "OK",
      result,
      warnings: [],
    });
    expect(envelope.ok).toBe(verdict === "PASS");
    expect(exitCode(envelope)).toBe(verdict === "PASS" ? 0 : 1);
    expect(envelope.result).toBe(result);
  }
}, 1000);

test("gate passes GITHUB_TOKEN and GITHUB_ENTERPRISE_TOKEN and gh config folders and omits unset names", async () => {
  const ghNames = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "GH_CONFIG_DIR",
    "XDG_CONFIG_HOME",
  ] as const;
  const cases: ReadonlyArray<{
    readonly source: Record<string, string>;
    readonly expected: Record<string, string>;
  }> = [
    {
      source: { PATH: "tools", GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
      expected: { GH_CONFIG_DIR: "gh", XDG_CONFIG_HOME: "xdg" },
    },
    {
      source: { PATH: "tools", GITHUB_TOKEN: "placeholder-github-token" },
      expected: { GITHUB_TOKEN: "placeholder-github-token" },
    },
    {
      source: {
        PATH: "tools",
        GITHUB_ENTERPRISE_TOKEN: "placeholder-enterprise-token",
      },
      expected: { GITHUB_ENTERPRISE_TOKEN: "placeholder-enterprise-token" },
    },
    {
      source: { PATH: "tools" },
      expected: {},
    },
  ];
  const handlers = entry as unknown as {
    "check.gate"(
      args: HandlerArgs<{ pr: number }, CheckConfig, CatalogServices>,
    ): Promise<GateResult>;
  };
  for (const row of cases) {
    const f = fixture();
    await f.receipt();
    const seenEnvs: Array<Readonly<Record<string, string>>> = [];
    const services: CatalogServices = {
      process: {
        capability: "forge.process/v1",
        resolve: (path) => ({ kind: "resolved", path }),
        run(executable, args, options) {
          if (executable.path === "gh") {
            seenEnvs.push(options.env);
            return Promise.resolve(
              captured(
                {
                  exitCode: 0,
                  signal: null,
                  stdout: JSON.stringify({
                    headRefOid: head,
                    state: "OPEN",
                    mergeStateStatus: "CLEAN",
                    url: "https://github.com/org/repo/pull/7",
                  }),
                  stderr: "",
                  timedOut: false,
                  truncated: false,
                  durationMs: 1,
                },
                options,
              ),
            );
          }
          return f.services.process.run(executable, args, options);
        },
      },
      state: f.services.state,
      output: f.services.output,
      crypto: checkCrypto,
      files: {
        root: f.services.root,
        read: () => undefined,
        snapshot: f.services.snapshot,
      },
      environment: {
        select: (names) =>
          Object.fromEntries(
            names
              .filter((name) => name in row.source)
              .map((name) => [name, row.source[name]!]),
          ),
      },
    };
    await handlers["check.gate"]({
      services,
      config,
      input: { pr: 7 },
      signal: new AbortController().signal,
      deadline: Date.now() + 1000,
    });
    expect(seenEnvs.length).toBeGreaterThan(0);
    for (const env of seenEnvs) {
      for (const name of ghNames) {
        if (name in row.expected) expect(env[name]).toBe(row.expected[name]);
        else expect(name in env).toBe(false);
      }
    }
  }
}, 5000);

const hostedConfig: CheckConfig = {
  ...config,
  gate: {
    requiredChecks: ["CI Gate"],
    receiptChecks: ["structure"],
    githubReceipts: { workflow: ".github/workflows/ci.yml" },
  },
};
const hostedResult = {
  receipt: `github-actions:check-run:1:${head}:success`,
  receiptKind: "github-actions",
  runUrl: "https://github.com/org/repo/actions/runs/42",
};

function replay(
  record: (typeof recordings)[keyof typeof recordings],
  sha = record.job.head_sha,
) {
  const { check, job, run, pull, events } = record;
  const repo = pull.base.repo.full_name;
  const f = fixture(pull.head.ref, {}, { repo, number: pull.number, sha });
  const branch = encodeURIComponent(`harshanandak:${pull.head.ref}`);
  f.history.set(`repos/${repo}/pulls?state=all&head=${branch}&per_page=2`, [
    { ...pull, state: "open", closed_at: null, head: { ...pull.head, sha } },
  ]);
  f.history.set(
    `repos/${repo}/issues/${pull.number}/events?per_page=100&page=1`,
    events,
  );
  f.actions.set(`jobs/${job.id}`, job);
  f.actions.set(`runs/${run.id}`, run);
  const page = ciPage([check], sha);
  page.data.repository.object.statusCheckRollup.contexts.nodes = [check];
  f.alter({ ciPages: [page] });
  return f;
}

test("Forge #2132 supplies a receipt only with GitHub receipts enabled", async () => {
  const { green } = recordings;
  await refuses(replay(green), "RECEIPT_MISSING", {
    ...config,
    gate: { requiredChecks: ["CI Gate"], receiptChecks: ["structure"] },
  });
  expect(await replay(green).gate(hostedConfig)).toMatchObject({
    verdict: "PASS",
    receiptKind: "github-actions",
    receipt: `github-actions:check-run:${green.job.id}:${green.job.head_sha}:success`,
  });
}, 1000);

test("Forge #2136 failed CI Gate refuses its historical head", async () => {
  await refuses(
    replay(recordings.failed),
    "REQUIRED_CHECK_FAILED",
    hostedConfig,
  );
}, 1000);

test("Forge #2132 green job cannot cover a different head", async () => {
  const f = replay(recordings.green, recordings.failed.job.head_sha);
  await refuses(f, "GITHUB_EVIDENCE_INVALID", hostedConfig);
  expect(f.calls.flat()).toContain(
    `repos/harshanandak/forge/actions/jobs/${recordings.green.job.id}`,
  );
}, 1000);

test("even replayed as open, merged Forge #2131 lacks a run association", async () => {
  const f = replay(recordings.merged);
  await refuses(f, "GITHUB_EVIDENCE_INVALID", hostedConfig);
  expect(f.calls.flat()).toContain(
    `repos/harshanandak/forge/actions/runs/${recordings.merged.run.id}`,
  );
}, 1000);

test("Actions evidence is opt-in and a covering local receipt takes priority", async () => {
  const f = fixture();
  await refuses(f, "RECEIPT_MISSING");
  expect(
    f.calls
      .flat()
      .some((arg) =>
        /headRepositoryOwner|pulls\?|\/events|\/actions\//.test(arg),
      ),
  ).toBe(false);
  const pass = await f.receipt();
  expect(await f.gate(hostedConfig)).toMatchObject({
    verdict: "PASS",
    receipt: pass.id,
    receiptKind: "local",
  });
  expect(f.calls.some((args) => args[1]?.includes("/actions/"))).toBe(false);
  expect(await f.gate()).not.toHaveProperty("receiptKind");
}, 1000);

test("the accepted job wins even with a newer skipped title edit run", async () => {
  const f = fixture();
  f.alter({
    checks: [
      { name: "CI Gate", state: "SUCCESS" },
      { name: "Edited PR title", state: "SKIPPED" },
    ],
  });
  expect(await f.gate(hostedConfig)).toMatchObject({
    verdict: "PASS",
    ...hostedResult,
  });
  expect(
    f.calls
      .filter((args) => args[1]?.includes("/actions/"))
      .map((args) => args[1]),
  ).toEqual([
    "repos/org/repo/actions/jobs/1",
    "repos/org/repo/actions/runs/42",
  ]);
}, 1000);

test("a successful commit status cannot serve as an Actions job", async () => {
  const f = fixture();
  const page = ciPage([{ name: "CI Gate", state: "SUCCESS" }]);
  Object.assign(
    (
      page.data.repository.object.statusCheckRollup.contexts.nodes as object[]
    )[0]!,
    { __typename: "StatusContext", context: "CI Gate", state: "SUCCESS" },
  );
  f.alter({ ciPages: [page] });
  await refuses(f, "GITHUB_EVIDENCE_INVALID", hostedConfig);
}, 1000);

for (const [path, patch] of [
  ["jobs/1", { id: 2 }],
  ["jobs/1", { run_id: 0 }],
  ["runs/42", { pull_requests: [] }],
  ["jobs/1", { name: "other" }],
  ["jobs/1", { head_sha: base }],
  ["jobs/1", { conclusion: "skipped" }],
  ["runs/42", { id: 43 }],
  ["runs/42", { head_repository: { full_name: "org/fork" } }],
  ["runs/42", { created_at: "2026-02-29T00:00:00Z" }],
  ["runs/42", { created_at: "2026-01-01T00:00:01+00:00" }],
  ["runs/42", { head_branch: "other" }],
  ["runs/42", { status: "in_progress" }],
  ["runs/42", { head_sha: base }],
  ["runs/42", { path: ".github/workflows/other.yml" }],
  ["runs/42", { event: "push" }],
  ["runs/42", { repository: { full_name: "org/other" } }],
  ["runs/42", { pull_requests: [{ number: 8 }] }],
  ["runs/42", { pull_requests: [{ number: 7 }, { number: 8 }] }],
  ["runs/42", { conclusion: "failure" }],
] as const) {
  test(`Actions refuses ${path} with ${JSON.stringify(patch)}`, async () => {
    const f = fixture();
    Object.assign(f.actions.get(path) as object, patch);
    await refuses(f, "GITHUB_EVIDENCE_INVALID", hostedConfig);
  }, 1000);
}
for (const path of ["jobs/1", "runs/42"]) {
  for (const response of [undefined, null]) {
    test(`Actions refuses ${path} response ${response}`, async () => {
      const f = fixture();
      f.actions.set(path, response);
      await refuses(f, "GITHUB_EVIDENCE_INVALID", hostedConfig);
    }, 1000);
  }
}
for (const path of [
  ".github/workflows/ci.yml",
  ".forge/config.yaml",
  "tools/ci/select.ts",
  ".GiTHub/ci.yml",
  ".forge",
  ".github",
  "tools/ci",
  "TOOLS/CI/x",
  "tools/git-executable.ts",
]) {
  for (const file of [
    { filename: path, status: "modified" },
    { filename: "other.ts", previous_filename: path, status: "renamed" },
  ]) {
    test(`Actions cannot cover ${file.status} ${path}`, async () => {
      const f = fixture();
      f.alter({ filePages: [[file]] });
      await refuses(f, "RECEIPT_MISSING", hostedConfig);
      expect(f.calls.some((args) => args[1]?.includes("/actions/"))).toBe(
        false,
      );
    }, 1000);
  }
}
test("all required checks need Actions evidence", async () => {
  const f = fixture();
  f.alter({
    checks: [
      { name: "CI Gate", state: "SUCCESS" },
      { name: "other", state: "SUCCESS" },
    ],
  });
  await refuses(f, "GITHUB_EVIDENCE_INVALID", {
    ...config,
    gate: { ...hostedConfig.gate, requiredChecks: ["CI Gate", "other"] },
  });
}, 1000);

test("a local failure blocks Actions evidence", async () => {
  const f = fixture();
  await f.receipt({ exit: 1 });
  await refuses(f, "RECEIPT_NOT_PASS", hostedConfig);
}, 1000);

test("dirty and incomplete local runs allow Actions evidence", async () => {
  const f = fixture();
  trackedChanges(f.services, [["changed.ts"]]);
  await f.receipt();
  expect(await f.gate(hostedConfig)).toMatchObject({
    verdict: "PASS",
    ...hostedResult,
  });
  const g = fixture();
  let count = 0;
  Object.assign(g.services, {
    snapshot: () =>
      Promise.resolve({
        head,
        filesDigest: "sha256:" + (++count === 1 ? "a" : "b").repeat(64),
      }),
  });
  expect((await g.receipt()).status).toBe("INCOMPLETE");
  expect(await g.gate(hostedConfig)).toMatchObject({
    verdict: "PASS",
    ...hostedResult,
  });
}, 1000);

test("pr.merge carries the Actions receipt and link through readback", async () => {
  const f = fixture();
  const handlers = entry as unknown as {
    "pr.merge"(
      args: HandlerArgs<{ pr: number }, CheckConfig, CatalogServices>,
    ): Promise<unknown>;
  };
  const result = await handlers["pr.merge"]({
    input: { pr: 7 },
    config: hostedConfig,
    deadline: Date.now() + 120000,
    signal: new AbortController().signal,
    services: {
      process: f.services.process,
      state: f.services.state,
      output: f.services.output,
      crypto: checkCrypto,
      files: {
        root: f.services.root,
        read: () => undefined,
        snapshot: f.services.snapshot,
      },
      environment: { select: () => f.services.environment },
    },
  });
  expect(result).toMatchObject({
    outcome: "MERGED",
    ...hostedResult,
    gate: { verdict: "PASS", ...hostedResult },
  });
}, 1000);

const otherPull = {
  ...currentPull,
  id: 8,
  number: 8,
  state: "closed",
  closed_at: before,
};
for (const closed_at of [null, at, after]) {
  test(`Actions refuses a competing PR closed at ${closed_at} or still open`, async () => {
    const f = fixture();
    f.history.set(pullPage, [
      currentPull,
      {
        ...otherPull,
        closed_at,
        state: closed_at ? "closed" : "open",
        head: { ...currentPull.head, sha: base },
      },
    ]);
    await refuses(f, "GITHUB_HEAD_SHARED", hostedConfig);
  }, 1000);
}
test("Actions refuses a closed-event run created after the competing PR closed", async () => {
  const f = fixture();
  f.history.set(pullPage, [
    currentPull,
    { ...otherPull, base: { ref: "evil" } },
  ]);
  await refuses(f, "GITHUB_HEAD_SHARED", hostedConfig);
}, 1000);
test("Actions refuses an older merge on the same base and SHA", async () => {
  const f = fixture();
  f.history.set(pullPage, [currentPull, { ...otherPull, merged_at: before }]);
  await refuses(f, "GITHUB_HEAD_SHARED", hostedConfig);
}, 1000);
test("Actions accepts a rerun created when the only PR opened", async () => {
  const f = fixture();
  f.history.set(pullPage, [{ ...currentPull, created_at: at }]);
  Object.assign(f.actions.get("runs/42") as object, {
    run_attempt: 2,
    run_started_at: after,
  });
  expect(await f.gate(hostedConfig)).toMatchObject({
    verdict: "PASS",
    ...hostedResult,
  });
  for (const path of [pullPage, eventPage + "1"])
    expect(f.calls.find((args) => args[1] === path)).toContain("--jq");
}, 1000);
const branchPath = "repos/org/repo/branches/release%2Fnext";
const branchProtectionJq =
  "{name,protected,protection:{enabled:.protection.enabled,required_status_checks:.protection.required_status_checks}}";
const enforced = { enforcement_level: "everyone", contexts: ["CI Gate"] };
function releaseGate(
  status: unknown,
  protectedFlag: unknown = true,
  branchOverrides: Record<string, unknown> = {},
  protectionOverrides: Record<string, unknown> = {},
) {
  const branch = "release/next";
  const f = fixture("feat/x", { branch });
  f.history.set(pullPage, [
    { ...currentPull, base: { ...currentPull.base, ref: branch } },
  ]);
  f.history.set(branchPath, {
    name: branch,
    protected: protectedFlag,
    protection: { required_status_checks: status, ...protectionOverrides },
    ...branchOverrides,
  });
  return f;
}
test("Actions skips branch lookup for the default base", async () => {
  const f = fixture();
  expect(await f.gate(hostedConfig)).toMatchObject({ verdict: "PASS" });
  expect(f.calls.some((args) => args[1]?.includes("/branches/"))).toBe(false);
}, 1000);
for (const status of [
  enforced,
  {
    enforcement_level: "everyone",
    checks: [{ context: "CI Gate", app_id: 15368 }],
  },
]) {
  test(`Actions verifies encoded protected base with ${Object.keys(status).at(-1)}`, async () => {
    const f = releaseGate(status);
    expect(await f.gate(hostedConfig)).toMatchObject({
      verdict: "PASS",
      ...hostedResult,
    });
    const lookups = f.calls.filter((args) => args[1] === branchPath);
    expect(lookups).toHaveLength(2);
    for (const args of lookups) {
      expect(args).toContain("--jq");
      expect(args).toContain(branchProtectionJq);
    }
  }, 1000);
}
for (const [label, status, flag, branchOverrides, protectionOverrides] of [
  ["unprotected", enforced, false],
  ["wrong flag type", enforced, "true"],
  ["off", { ...enforced, enforcement_level: "off" }],
  ["non_admins", { ...enforced, enforcement_level: "non_admins" }],
  ["unknown", { ...enforced, enforcement_level: "some" }],
  ["empty", { ...enforced, contexts: [] }],
  ["missing level", { contexts: ["CI Gate"] }],
  ["wrong type", { ...enforced, contexts: "CI Gate" }],
  ["malformed check", { ...enforced, checks: [null] }],
  ["unverified context", { ...enforced, contexts: ["other"] }],
  [
    "unverified check",
    {
      enforcement_level: "everyone",
      checks: [{ context: "other", app_id: 15368 }],
    },
  ],
  [
    "contexts vs checks mismatch",
    {
      enforcement_level: "everyone",
      contexts: ["CI Gate"],
      checks: [{ context: "other", app_id: 15368 }],
    },
  ],
  ["missing status", null],
  ["mismatched branch name", enforced, true, { name: "other" }],
  ["protection disabled", enforced, true, {}, { enabled: false }],
] as const) {
  test(`Actions refuses branch protection: ${label}`, async () => {
    await refuses(
      releaseGate(status, flag, branchOverrides, protectionOverrides),
      "GITHUB_BASE_CHANGED",
      hostedConfig,
    );
  }, 1000);
}
test("Actions refuses mid-gate protection drop on non-default base", async () => {
  const f = releaseGate(enforced);
  const run = f.services.process.run.bind(f.services.process);
  let reads = 0;
  f.services.process.run = async (executable, args, options) => {
    if (args[0] === "api" && args[1] === branchPath && ++reads === 2) {
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          name: "release/next",
          protected: false,
          protection: { enabled: false, required_status_checks: null },
        }),
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 1,
      };
    }
    return run(executable, args, options);
  };
  await refuses(f, "GITHUB_BASE_CHANGED", hostedConfig);
  expect(reads).toBe(2);
}, 1000);
test("Actions refuses mid-gate addition of unverified required check", async () => {
  const f = releaseGate(enforced);
  const run = f.services.process.run.bind(f.services.process);
  let reads = 0;
  f.services.process.run = async (executable, args, options) => {
    if (args[0] === "api" && args[1] === branchPath && ++reads === 2) {
      return {
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          name: "release/next",
          protected: true,
          protection: {
            enabled: true,
            required_status_checks: {
              enforcement_level: "everyone",
              checks: [
                { context: "CI Gate", app_id: 15368 },
                { context: "extra-check", app_id: 15368 },
              ],
            },
          },
        }),
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 1,
      };
    }
    return run(executable, args, options);
  };
  await refuses(f, "GITHUB_BASE_CHANGED", hostedConfig);
  expect(reads).toBe(2);
}, 1000);
test("Actions returns INVOCATION_TIMEOUT on branches read timeout", async () => {
  const f = releaseGate(enforced);
  const run = f.services.process.run.bind(f.services.process);
  f.services.process.run = async (executable, args, options) => {
    if (args[0] === "api" && args[1] === branchPath) {
      return {
        exitCode: 124,
        signal: null,
        stdout: "",
        stderr: "timed out",
        timedOut: true,
        truncated: false,
        durationMs: 1,
      };
    }
    return run(executable, args, options);
  };
  await refuses(f, "INVOCATION_TIMEOUT", hostedConfig);
}, 1000);
test("Actions refuses protected path on non-default base without local PASS", async () => {
  const f = releaseGate(enforced);
  f.alter({
    filePages: [[{ filename: ".github/workflows/ci.yml", status: "modified" }]],
  });
  await refuses(f, "RECEIPT_MISSING", hostedConfig);
}, 1000);
test("Actions refuses a failed protection read", async () => {
  const f = releaseGate(enforced);
  f.history.delete(branchPath);
  await refuses(f, "GITHUB_BASE_CHANGED", hostedConfig);
}, 1000);
test("Actions refuses retargeting even onto a protected base", async () => {
  const f = releaseGate(enforced);
  f.history.set(eventPage + "1", [{ id: 1, event: "base_ref_changed" }]);
  await refuses(f, "GITHUB_BASE_CHANGED", hostedConfig);
  expect(f.calls.some((args) => args[1] === eventPage + "1")).toBe(true);
}, 1000);
for (const rerun of [false, true]) {
  test(`Actions refuses a run predating this PR (rerun ${rerun})`, async () => {
    const f = fixture();
    f.history.set(pullPage, [{ ...currentPull, created_at: after }]);
    if (rerun)
      Object.assign(f.actions.get("runs/42") as object, {
        run_started_at: after,
      });
    await refuses(f, "GITHUB_HEAD_SHARED", hostedConfig);
  }, 1000);
}
test("Actions refuses a rerun after the old PR moved to another SHA and closed and the branch returned to the run SHA for main", async () => {
  const f = fixture();
  f.history.set(pullPage, [
    { ...currentPull, created_at: after },
    {
      ...otherPull,
      base: { ref: "other" },
      head: { ...currentPull.head, sha: base },
      closed_at: after,
    },
  ]);
  Object.assign(f.actions.get("runs/42") as object, {
    run_started_at: "2026-01-02T00:00:00Z",
  });
  await refuses(f, "GITHUB_HEAD_SHARED", hostedConfig);
}, 1000);
for (const [policy, reason] of [
  [{ laterName: "other" }, "BASE_MOVED"],
  [{ laterBranch: "other" }, "HEAD_MOVED"],
] as const) {
  test(`Actions rereads branch names for ${reason}`, async () => {
    await refuses(fixture("feat/x", policy), reason, hostedConfig);
  }, 1000);
}
for (const event of [
  "automatic_base_change_succeeded",
  "base_ref_force_pushed",
  "added_to_stack",
]) {
  test(`Actions refuses ${event}`, async () => {
    const f = fixture();
    f.history.set(eventPage + "1", [{ id: 1, event }]);
    await refuses(f, "GITHUB_BASE_CHANGED", hostedConfig);
  }, 1000);
}
test("Actions refuses ten full event pages even if the next is empty", async () => {
  const f = fixture();
  for (let page = 1; page <= 10; page++)
    f.history.set(
      eventPage + page,
      Array.from({ length: 100 }, (_, i) => ({
        id: page * 100 + i,
        event: "labeled",
      })),
    );
  f.history.set(eventPage + "11", []);
  await refuses(f, "GITHUB_HISTORY_INVALID", hostedConfig);
  expect(f.calls.some((args) => args[1] === eventPage + "10")).toBe(true);
}, 1000);
test("Actions checks the original creation time of every required run", async () => {
  const f = fixture();
  f.alter({
    checks: [
      { name: "CI Gate", state: "SUCCESS" },
      { name: "other", state: "SUCCESS" },
    ],
  });
  f.actions.set("jobs/2", {
    ...(f.actions.get("jobs/1") as object),
    id: 2,
    name: "other",
    run_id: 43,
  });
  f.actions.set("runs/43", {
    ...(f.actions.get("runs/42") as object),
    id: 43,
    created_at: after,
  });
  const cfg = {
    ...config,
    gate: { ...hostedConfig.gate, requiredChecks: ["CI Gate", "other"] },
  };
  f.history.set(pullPage, [{ ...currentPull, created_at: after }]);
  await refuses(f, "GITHUB_HEAD_SHARED", cfg);
  Object.assign(f.actions.get("runs/42") as object, { created_at: after });
  expect(await f.gate(cfg)).toMatchObject({ verdict: "PASS" });
}, 1000);
test("Actions refuses a base change on the second event page", async () => {
  const f = fixture();
  f.history.set(
    eventPage + "1",
    Array.from({ length: 100 }, (_, i) => ({ id: i + 1, event: "labeled" })),
  );
  f.history.set(eventPage + "2", [{ id: 101, event: "base_ref_changed" }]);
  await refuses(f, "GITHUB_BASE_CHANGED", hostedConfig);
}, 1000);
for (const [name, path, rows] of [
  ["missing current PR", pullPage, []],
  [
    "duplicate event",
    eventPage,
    [
      { id: 1, event: "labeled" },
      { id: 1, event: "labeled" },
    ],
  ],
  [
    "oversized pull page",
    pullPage,
    [currentPull, otherPull, { ...otherPull, id: 9 }],
  ],
  [
    "wrong head owner",
    pullPage,
    [
      {
        ...currentPull,
        head: { ...currentPull.head, repo: { full_name: "other/repo" } },
      },
    ],
  ],
  [
    "wrong branch",
    pullPage,
    [{ ...currentPull, head: { ...currentPull.head, ref: "other" } }],
  ],
  [
    "wrong base repository",
    pullPage,
    [
      {
        ...currentPull,
        base: {
          ref: "main",
          repo: { full_name: "org/other", default_branch: "main" },
        },
      },
    ],
  ],
  ["unreadable events", eventPage, null],
  [
    "closed current PR",
    pullPage,
    [{ ...currentPull, state: "closed", closed_at: after }],
  ],
  [
    "wrong current SHA",
    pullPage,
    [{ ...currentPull, head: { ...currentPull.head, sha: base } }],
  ],
  ["open with closure", pullPage, [{ ...currentPull, closed_at: before }]],
  [
    "invalid creation",
    pullPage,
    [{ ...currentPull, created_at: "2025-12-01" }],
  ],
  ["malformed head", pullPage, [{ ...currentPull, head: null }]],
  ["malformed event", eventPage, [{ id: 1 }]],
  [
    "truncated events",
    eventPage,
    [{ id: 1, event: "labeled", body: "x".repeat(262144) }],
  ],
] as const) {
  test(`Actions refuses ${name}`, async () => {
    const f = fixture();
    f.history.set(path === pullPage ? path : path + "1", rows);
    await refuses(f, "GITHUB_HISTORY_INVALID", hostedConfig);
  }, 1000);
}
for (const filename of ["src/./file", "src//file", "src/../file"]) {
  test(`Actions rejects invalid path ${filename}`, async () => {
    const f = fixture();
    f.alter({ filePages: [[{ filename, status: "modified" }]] });
    await refuses(f, "GITHUB_EVIDENCE_INVALID", hostedConfig);
  }, 1000);
}
test("empty and dot path components retain the local gate behavior", async () => {
  const f = fixture();
  await f.receipt();
  f.alter({ filePages: [[{ filename: "src//./file", status: "modified" }]] });
  expect(await f.gate()).toMatchObject({ verdict: "PASS" });
}, 1000);
const protectedFiles = [
  [{ filename: ".github/workflows/ci.yml", status: "modified" }],
];
test("protected changes accept a clean local PASS with Actions enabled", async () => {
  const f = fixture();
  f.alter({ filePages: protectedFiles });
  const pass = await f.receipt();
  expect(await f.gate(hostedConfig)).toMatchObject({
    verdict: "PASS",
    receiptKind: "local",
    receipt: pass.id,
  });
}, 1000);
test("protected changes report dirty tracked inputs", async () => {
  const f = fixture();
  f.alter({ filePages: protectedFiles });
  trackedChanges(f.services, [["changed.ts"]]);
  await f.receipt();
  await refuses(f, "TRACKED_INPUTS_DIRTY", hostedConfig);
}, 1000);
test("a newer INCOMPLETE leaves an older PASS usable only for ordinary changes", async () => {
  const f = fixture();
  const pass = await f.receipt();
  let count = 0;
  Object.assign(f.services, {
    snapshot: () =>
      Promise.resolve({
        head,
        filesDigest: "sha256:" + (++count === 1 ? "a" : "b").repeat(64),
      }),
  });
  expect((await f.receipt()).status).toBe("INCOMPLETE");
  expect(await f.gate(hostedConfig)).toMatchObject({
    verdict: "PASS",
    receipt: pass.id,
    receiptKind: "local",
  });
  f.alter({ filePages: protectedFiles });
  await refuses(f, "RECEIPT_NOT_PASS", hostedConfig);
}, 1000);
