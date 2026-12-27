import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { parse } from "yaml";

type Job = {
  if?: string;
  needs?: string;
  uses?: string;
  with?: Record<string, string>;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: { id?: string; run?: string; env?: Record<string, string> }[];
};
type Workflow = {
  name: string;
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency?: Record<string, unknown>;
  jobs: Record<string, Job>;
};

const load = (file: string) =>
  parse(
    readFileSync(
      new URL(`../../.github/workflows/${file}`, import.meta.url),
      "utf8",
    ),
  ) as Workflow;
const sha = "a".repeat(40);

function runStep(job: Job, gh: string, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "forge-scheduled-runs-"));
  const paths = {
    calls: join(dir, "calls"),
    output: join(dir, "output"),
    summary: join(dir, "summary"),
  };
  try {
    for (const path of Object.values(paths)) writeFileSync(path, "");
    const stub = [
      "gh() {",
      `  printf '%s\\n' "$*" >> "$GH_CALLS"`,
      gh,
      "}",
      "",
    ].join("\n");
    const result = spawnSync(
      "bash",
      [
        "--noprofile",
        "--norc",
        "-eo",
        "pipefail",
        "-c",
        stub + (job.steps?.[0]?.run ?? "exit 99"),
      ],
      {
        env: {
          PATH: process.env.PATH,
          GITHUB_REPOSITORY: "harshanandak/forge",
          GITHUB_SHA: sha,
          GITHUB_OUTPUT: paths.output,
          GITHUB_STEP_SUMMARY: paths.summary,
          GH_CALLS: paths.calls,
          ...env,
        },
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      },
    );
    return {
      status: result.status,
      log: result.stdout + result.stderr,
      calls: readFileSync(paths.calls, "utf8").trim().split("\n"),
      output: readFileSync(paths.output, "utf8"),
      summary: readFileSync(paths.summary, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("package builds run at 01:00 and 13:00 UTC, only after the main check asks for them", () => {
  const workflow = load("ci-packages.yml");
  expect(workflow.name).toBe("Package builds");
  expect(workflow.on).toEqual({ schedule: [{ cron: "0 1,13 * * *" }] });
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs.moved?.permissions).toEqual({ actions: "read" });
  expect(workflow.jobs.moved?.outputs).toEqual({
    build: "${{ steps.check.outputs.build }}",
  });
  expect(workflow.jobs.moved?.steps?.[0]?.id).toBe("check");
  expect(workflow.jobs.packages).toEqual({
    permissions: { contents: "read", actions: "read" },
    needs: "moved",
    if: "needs.moved.outputs.build == 'true'",
    uses: "./.github/workflows/ci.yml",
    with: { run: "packages" },
  });
}, 1_000);

test.each([
  ["no green package run covers main", "echo 0", 0, "build=true\n"],
  ["a green package run covers main", "echo 1", 0, "build=false\n"],
  ["GitHub answers without a count", "echo null", 1, ""],
  ["GitHub answers nothing", "true", 1, ""],
  ["the GitHub call fails", "return 1", 1, ""],
])(
  "the package run decides whether to build when %s",
  (_label, gh, status, output) => {
    const { moved } = load("ci-packages.yml").jobs;
    const result = runStep(moved!, gh, {});
    expect(result.status, result.log).toBe(status);
    expect(result.output).toBe(output);
    expect(result.calls).toHaveLength(1);
    for (const filter of [
      "actions/workflows/ci-packages.yml/runs?",
      "branch=main",
      "event=schedule",
      "status=success",
      `head_sha=${sha}`,
    ])
      expect(result.calls[0]).toContain(filter);
    if (output === "build=false\n")
      expect(result.summary).toContain("Nothing built");
  },
  20_000,
);

test("the reporter follows both scheduled workflows and alone may write issues", () => {
  const workflow = load("ci-scheduled-failure.yml");
  expect(workflow.on).toEqual({
    workflow_run: {
      workflows: ["ci-macos-nightly.yml", "ci-packages.yml"].map(
        (file) => load(file).name,
      ),
      types: ["completed"],
    },
  });
  expect(workflow.permissions).toEqual({});
  expect(workflow.concurrency).toEqual({
    group: "ci-scheduled-failure",
    queue: "max",
  });
  expect(Object.keys(workflow.jobs)).toEqual(["report"]);
  const report = workflow.jobs.report!;
  expect(report.permissions).toEqual({ issues: "write" });
  expect(report.if).toBe(
    "github.event.workflow_run.event == 'schedule' && github.event.workflow_run.conclusion != 'success'",
  );
  expect(report).not.toHaveProperty("continue-on-error");
  expect(report.steps).toHaveLength(1);
  expect(report.steps?.[0]).not.toHaveProperty("continue-on-error");
  expect(report.steps?.[0]?.env?.GH_TOKEN).toBe("${{ github.token }}");
}, 1_000);

const reported = {
  WORKFLOW: "Package builds",
  CONCLUSION: "failure",
  HEAD_SHA: sha,
  RUN_URL: "https://github.com/harshanandak/forge/actions/runs/7/attempts/1",
};
const answer = (list: string, post: string) =>
  `  case "$*" in *--paginate*) ${list} ;; *) ${post} ;; esac`;
const report = (list: string, post: string) =>
  runStep(
    load("ci-scheduled-failure.yml").jobs.report!,
    answer(list, post),
    reported,
  );

test("a first failure opens one issue that names the workflow, commit and run", () => {
  const result = report("true", "echo https://example.invalid/issues/5");
  expect(result.status, result.log).toBe(0);
  expect(result.calls).toHaveLength(2);
  expect(result.calls[0]).toContain("creator=github-actions%5Bbot%5D");
  expect(result.calls[0]).toContain(
    '.title == "Scheduled run did not pass: Package builds"',
  );
  expect(result.calls[1]).toStartWith(
    "api --method POST repos/harshanandak/forge/issues -f title=Scheduled run did not pass: Package builds ",
  );
  expect(result.calls[1]).toContain(sha);
  expect(result.calls[1]).toContain(reported.RUN_URL);
  expect(result.summary).toContain("https://example.invalid/issues/5");
}, 20_000);

test("a repeated failure comments on the open issue instead of opening another", () => {
  const result = report(
    "printf '41\\n40\\n'",
    "echo https://example.invalid/issues/41",
  );
  expect(result.status, result.log).toBe(0);
  expect(result.calls).toHaveLength(2);
  expect(result.calls[1]).toStartWith(
    "api --method POST repos/harshanandak/forge/issues/41/comments ",
  );
}, 20_000);

test.each([
  ["cannot list issues", "return 1", "echo https://example.invalid/issues/5"],
  ["cannot create the issue", "true", "return 1"],
  ["cannot comment on the issue", "echo 41", "return 1"],
  ["gets no confirmation", "true", "true"],
])(
  "the reporter is red when it %s",
  (_label, list, post) => {
    const result = report(list, post);
    expect(result.status, result.log).not.toBe(0);
    expect(result.summary).toBe("");
  },
  20_000,
);
