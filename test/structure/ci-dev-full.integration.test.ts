import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(
    new URL("../../.github/workflows/ci-dev-full.yml", import.meta.url),
    "utf8",
  ),
) as {
  on: unknown;
  permissions: unknown;
  concurrency: unknown;
  jobs: {
    dispatch: { permissions: unknown; steps: [{ run: string; env: unknown }] };
  };
};
const job = workflow.jobs.dispatch;
const step = job.steps[0];

test("only the serialized dev dispatcher can start Actions runs", () => {
  expect(workflow.on).toEqual({
    schedule: [{ cron: "17 */6 * * *" }],
    workflow_dispatch: null,
  });
  expect(workflow.permissions).toEqual({});
  expect(workflow.concurrency).toEqual({
    group: "ci-dev-full",
    "cancel-in-progress": false,
  });
  expect(Object.keys(workflow.jobs)).toEqual(["dispatch"]);
  expect(job.permissions).toEqual({ actions: "write", contents: "read" });
  expect(job.steps).toHaveLength(1);
  expect(step.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
}, 30_000);

const sha = "a".repeat(40);
const full = `dev workflow_dispatch ${sha}`;
const fake = `gh() {
  case "$1 $2" in
    "api repos/owner/repo/branches/dev") echo "$SHA" ;;
    "api repos/owner/repo/actions/workflows/ci.yml/runs?branch=dev&event=workflow_dispatch&head_sha=$SHA&per_page=100")
      if [[ "$ROWS" == error ]]; then echo "API error" >&2; return 42; fi
      echo "$ROWS" ;;
    "workflow run") echo "$*" >&2 ;;
    *) return 99 ;;
  esac
}
`;

function run(rows: string) {
  const cwd = mkdtempSync(join(tmpdir(), "forge-dev-full-"));
  const summary = join(cwd, "summary");
  try {
    writeFileSync(summary, "");
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", fake + step.run],
      {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        env: {
          PATH: process.env.PATH,
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_STEP_SUMMARY: "summary",
          SHA: sha,
          ROWS: rows,
        },
      },
    );
    return {
      status: result.status,
      calls: result.stderr.trim(),
      log: result.stdout.trim(),
      summary: readFileSync(summary, "utf8").trim(),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

for (const [name, rows, reason] of [
  ["no runs", "", ""],
  ["passed", `${full} completed success`, "already passed"],
  ["queued", `${full} queued`, "queued"],
  ["running", `${full} in_progress`, "in_progress"],
  ["failed", `${full} completed failure`, ""],
  ["cancelled", `${full} completed cancelled`, ""],
  ["push", `dev push ${sha} completed success`, ""],
  [
    "older commit",
    `dev workflow_dispatch ${"b".repeat(40)} completed success`,
    "",
  ],
] as const) {
  test(`full dev CI handles ${name}`, () => {
    const result = run(rows);
    expect(result.status).toBe(0);
    expect(result.calls).toBe(
      reason ? "" : "workflow run ci.yml --repo owner/repo --ref dev",
    );
    expect(result.log).toContain(reason || "Dispatched");
    expect(result.summary).toBe(result.log);
  }, 30_000);
}

test("a run lookup error fails before dispatch or a skip report", () => {
  expect(run("error")).toEqual({
    status: 42,
    calls: "API error",
    log: "",
    summary: "",
  });
}, 30_000);
