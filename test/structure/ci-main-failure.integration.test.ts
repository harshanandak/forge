import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { parse } from "yaml";

interface Step {
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
  env?: Record<string, string>;
}

const workflow = new URL(
  "../../.github/workflows/ci-main-failure.yml",
  import.meta.url,
);

test("main CI and its nightly caller use a completed listener plus scheduled reconciliation", () => {
  const config = parse(readFileSync(workflow, "utf8")) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    concurrency: Record<string, unknown>;
  };
  expect(config.on.workflow_run).toEqual({
    workflows: ["CI", "Nightly Mac run"],
    types: ["completed"],
    branches: ["main", "dev"],
  });
  expect(config.on.schedule).toEqual([{ cron: "13,43 * * * *" }]);
  expect(config.permissions).toEqual({ actions: "read", contents: "read" });
  expect(config.concurrency).toEqual({
    group: "ci-main-failure",
    queue: "max",
  });
}, 1_000);

test("the trusted checkout and secret-free preflight precede the only step with secrets", () => {
  const source = readFileSync(workflow, "utf8");
  const { jobs } = parse(source) as {
    jobs: Record<string, { if: string; steps: Step[] }>;
  };
  const job = jobs.report;
  expect(job?.if).toContain("github.repository == 'harshanandak/forge'");
  expect(job?.if).toContain(
    "github.event.workflow_run.head_repository.full_name == github.repository",
  );
  expect(job?.if).toContain(
    "github.event.workflow_run.event != 'workflow_dispatch'",
  );
  expect(job?.if).toMatch(
    /conclusion == 'failure'[\s\S]*conclusion == 'cancelled'/,
  );
  const checkout = job?.steps.find(({ uses }) =>
    uses?.startsWith("actions/checkout@"),
  );
  expect(checkout?.with).toEqual({
    repository: "harshanandak/forge",
    ref: "refs/heads/main",
    "persist-credentials": false,
  });
  expect(source).not.toMatch(
    /download-artifact|secrets:\s*inherit|write-all|:\s*write\b/,
  );
  expect(source.match(/secrets\./g)).toHaveLength(1);
  expect(job?.steps.slice(-2).map(({ run }) => run)).toEqual([
    "bun tools/ci/main-failure.ts --preflight",
    "bun tools/ci/main-failure.ts",
  ]);
  expect(job?.steps.at(-1)?.env?.FORGE_CI_DEVICE_TOKEN).toBe(
    "${{ secrets.FORGE_CI_DEVICE_TOKEN }}",
  );
}, 1_000);
