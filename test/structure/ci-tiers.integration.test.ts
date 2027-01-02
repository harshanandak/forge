import assert from "node:assert/strict";
import { setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { parse } from "yaml";
import { prPolicy } from "../../tools/ci/pr-policy.ts";
import { greenBase } from "../../tools/ci/green-base.ts";
import { changedPaths, classifyChange } from "../../tools/ci/change-scope.ts";
import { gitExecutable } from "../../tools/git-executable.ts";
import { nativeTargets } from "../../tools/release/native-packages.ts";

setDefaultTimeout(1_000);

type Step = {
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  id?: string;
  "working-directory"?: string;
  uses?: string;
  with?: {
    ref?: string;
    name?: string;
    path?: string;
    repository?: string;
    "sparse-checkout"?: string;
    "artifact-ids"?: string;
    "if-no-files-found"?: string;
    "retention-days"?: number;
    "node-version"?: string;
    "bun-version"?: string;
  };
};
type RunDefaults = { run?: { shell?: string } };
type Job = {
  name?: string;
  needs?: string | string[];
  if?: string;
  "continue-on-error"?: boolean | string;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  defaults?: RunDefaults;
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  strategy?: { matrix: { include?: unknown[]; os?: string[] } };
  steps: Step[];
};
const ci = new URL("../../.github/workflows/ci.yml", import.meta.url);
const workflow = parse(readFileSync(ci, "utf8"), { maxAliasCount: 200 }) as {
  on: Record<string, { types?: string[] } | null>;
  env: Record<string, string>;
  defaults?: RunDefaults;
  jobs: Record<string, Job>;
};
const jobs = workflow.jobs;
const capacityWriter = readFileSync(
  new URL("../cloud/v3-capacity-admission.test.ts", import.meta.url),
  "utf8",
);
const gate = jobs["ci-gate"]!;
const gateStep = gate.steps[0]!;
const quickTier = "needs.changes.outputs.tier == 'quick'";
const outsideQuick = "needs.changes.outputs.tier != 'quick'";
const fullScope = "needs.changes.outputs.scope == 'full'";
const mainJobsSelected = "needs.changes.outputs.main_jobs == 'true'";
const node26Selected =
  "needs.changes.outputs.main_jobs == 'true' && github.event_name != 'push' || needs.changes.outputs.main_jobs == 'true' && github.ref != 'refs/heads/dev'";
const sourceScope = "needs.changes.outputs.scope != 'none'";
const macSelected =
  "needs.changes.outputs.mac == 'true' && needs.changes.outputs.tier == 'mac' || needs.changes.outputs.mac == 'true' && needs.changes.outputs.tier == 'full'";
const macNativeSelected =
  "!cancelled() && needs.changes.result == 'success' && needs.changes.outputs.mac == 'true' && needs.changes.outputs.tier == 'mac' || !cancelled() && needs.changes.result == 'success' && needs.changes.outputs.mac == 'true' && needs.changes.outputs.tier == 'full'";
const macPackagesNativeSelected =
  "!cancelled() && needs.changes.result == 'success' && needs.changes.outputs.mac == 'true' && needs.changes.outputs.tier == 'packages' || !cancelled() && needs.changes.result == 'success' && needs.changes.outputs.mac == 'true' && needs.changes.outputs.tier == 'full'";
const macPackagesPackedSelected =
  "!cancelled() && needs.changes.result == 'success' && needs.pack.result == 'success' && needs.changes.outputs.mac == 'true' && needs.changes.outputs.tier == 'packages' || !cancelled() && needs.changes.result == 'success' && needs.pack.result == 'success' && needs.changes.outputs.mac == 'true' && needs.changes.outputs.tier == 'full'";
const packagesSelected =
  "needs.changes.outputs.tier == 'packages' || needs.changes.outputs.tier == 'full'";
const tierExpression =
  "${{ inputs.run || (github.event_name == 'push' && 'main') || (github.event_name == 'workflow_dispatch' && 'full') || (github.event.pull_request.draft && 'quick') || (github.base_ref == 'main' && github.head_ref == 'dev' && 'full') || 'merge' }}";

const packageJson = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as {
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
};

test("workflows and package scripts do not download attw at run time", () => {
  const downloader =
    /\b(?:bunx|bun[ \t]+x|npx)\b[^\r\n;&|]*?[\s=\x22\x27](?:@arethetypeswrong\/cli|attw)(?=[@\s\x22\x27;&|]|$)/i;
  const assertLocal = (command: string, location: string) => {
    assert.doesNotMatch(command.replace(/\\\r?\n/g, " "), downloader, location);
  };
  const workflows = new URL(".", ci);
  for (const file of readdirSync(workflows)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const { jobs: workflowJobs } = parse(
      readFileSync(new URL(file, workflows), "utf8"),
      { maxAliasCount: 200 },
    ) as { jobs: Record<string, { steps?: Step[] }> };
    for (const [id, job] of Object.entries(workflowJobs)) {
      for (const step of job.steps ?? []) {
        if (step.run)
          assertLocal(
            step.run,
            `${file}: ${id} / ${step.name ?? step.id ?? "run"}`,
          );
      }
    }
  }
  for (const [name, command] of Object.entries(packageJson.scripts)) {
    assertLocal(command, `package.json: scripts.${name}`);
  }
}, 1_000);

test("attw is an exact-pinned dev dependency", () => {
  assert.match(
    packageJson.devDependencies["@arethetypeswrong/cli"] ?? "",
    /^\d+\.\d+\.\d+$/,
    "package.json must pin @arethetypeswrong/cli to an exact version",
  );
}, 1_000);

test("capacity report records the tested checkout SHA separately from the PR head", () => {
  const steps = jobs.verify!.steps;
  const identify = steps.find((step) => step.id === "capacity-report")!;
  const unit = steps.find((step) => step.id === "unit-tests")!;
  assert.match(identify.run!, /tested_sha=\$\(git rev-parse HEAD\)/);
  assert.match(
    identify.run!,
    /echo "tested-sha=\$tested_sha" >> "\$GITHUB_OUTPUT"/,
  );
  assert.equal(
    unit.env?.FORGE_CAPACITY_TESTED_SHA,
    "${{ steps.capacity-report.outputs.tested-sha }}",
  );
  assert.equal(unit.env?.FORGE_CAPACITY_HEAD, "${{ env.CI_HEAD }}");
  assert.match(
    capacityWriter,
    /testedSha: process\.env\.FORGE_CAPACITY_TESTED_SHA,/,
  );
  assert.match(capacityWriter, /headSha: process\.env\.FORGE_CAPACITY_HEAD,/);
});

test("capacity artifact identity and JSON both include the GitHub run attempt", () => {
  const steps = jobs.verify!.steps;
  const identify = steps.find((step) => step.id === "capacity-report")!;
  const upload = steps.find(
    (step) => step.name === "Upload v3 capacity report",
  )!;
  assert.match(
    identify.run!,
    /echo "name=\$GITHUB_JOB-\$JOB_INDEX-\$GITHUB_RUN_ATTEMPT"/,
  );
  assert.equal(
    upload.with?.name,
    "v3-capacity-${{ steps.capacity-report.outputs.name }}",
  );
  assert.match(capacityWriter, /runAttempt: process\.env\.GITHUB_RUN_ATTEMPT,/);
});

test("capacity writer and finalizer reject separators and dot segments before joining paths", () => {
  const finalize = jobs.verify!.steps.find(
    (step) => step.name === "Finalize v3 capacity report",
  )!;
  const guard =
    /if \(\/\[\^a-zA-Z0-9_-\]\/\.test\(FORGE_CAPACITY_REPORT\)\) \{\s*throw new Error\(/;
  const path = "join(RUNNER_TEMP, `v3-capacity-${FORGE_CAPACITY_REPORT}.json`)";
  for (const [label, source] of [
    ["writer", capacityWriter],
    ["finalizer", finalize.run!],
  ] as const) {
    const guardIndex = source.search(guard);
    assert.ok(guardIndex !== -1 && guardIndex < source.indexOf(path), label);
  }
});

test("CI requests checks on merge group commits and keeps the PR triggers", () => {
  assert.deepEqual(workflow.on.merge_group, { types: ["checks_requested"] });
  assert.deepEqual(workflow.on.pull_request?.types, [
    "opened",
    "synchronize",
    "reopened",
    "edited",
    "ready_for_review",
    "converted_to_draft",
    "labeled",
    "unlabeled",
  ]);
}, 1_000);

test("Changes selects the tier from the event and draft flag", () => {
  assert.equal(jobs.changes?.outputs?.tier, tierExpression);
  assert.equal(
    jobs.changes?.steps.find((step) => step.id === "diff")?.env?.PROMOTION,
    "${{ github.base_ref == 'main' && github.head_ref == 'dev' && !github.event.pull_request.draft }}",
  );
  assert.equal(gateStep.env?.EVENT, "${{ github.event_name }}");
  assert.equal(gateStep.env?.DRAFT, "${{ github.event.pull_request.draft }}");
  assert.equal(gateStep.env?.TIER, "${{ needs.changes.outputs.tier }}");
}, 1_000);

test("only owner can override the base policy", () => {
  const condition = jobs.changes!.outputs!.policy!.slice(4).split(" && ")[0]!;
  for (const FALLBACK of ["", "clean", "flagged", "owner"]) {
    assert.equal(selects(condition, { FALLBACK }), FALLBACK === "owner");
  }
}, 1000);

test("Changes preserves the diff, outputs and setup steps", () => {
  const changes = jobs.changes!;
  assert.deepEqual(changes.outputs, {
    policy:
      "${{ steps.diff.outputs.fallback_policy == 'owner' && 'owner' || steps.policy.outputs.policy || 'owner' }}",
    base_scope: "${{ steps.policy.outputs.scope }}",
    base_heavy: "${{ steps.policy.outputs.heavy }}",
    title: "${{ steps.title.outcome }}",
    reuse: "${{ steps.previous.outputs.reuse }}",
    scope: "${{ steps.diff.outputs.scope }}",
    diff_scope: "${{ steps.diff.outputs.diff_scope }}",
    windows: "${{ steps.diff.outputs.windows }}",
    comment_guard: "${{ steps.diff.outputs.comment_guard }}",
    cloud: "${{ steps.diff.outputs.cloud }}",
    team: "${{ steps.diff.outputs.team }}",
    native: "${{ steps.diff.outputs.native }}",
    packed: "${{ steps.diff.outputs.packed }}",
    mac: "${{ github.ref != 'refs/heads/dev' && 'true' || 'false' }}",
    main_jobs:
      "${{ (github.event_name == 'push' && github.ref != 'refs/heads/dev' || github.event_name == 'workflow_dispatch' || github.base_ref == 'main' && github.head_ref == 'dev' && !github.event.pull_request.draft || steps.main-jobs.outputs.selected == 'true') && 'true' || 'false' }}",
    source_manifest: "${{ steps.upload-source-manifest.outputs.artifact-id }}",
    started: "${{ steps.start.outputs.at }}",
    tier: tierExpression,
  });
  assert.deepEqual(
    changes.steps.map((step) => step.id ?? step.uses?.split("@")[0]),
    [
      "start",
      "actions/checkout",
      "oven-sh/setup-bun",
      "predecessor",
      "policy",
      "previous",
      "diff",
      "manifest-precheck",
      "merge-check",
      "main-jobs",
      "manifest-cache",
      "source-manifest",
      "upload-source-manifest",
      "title",
    ],
  );
  assert.deepEqual(changes.steps[1]?.with, { "fetch-depth": 0 });
  assert.match(
    changes.steps[3]?.run ?? "",
    /bun tools\/ci\/green-base\.ts >> "\$GITHUB_OUTPUT"/,
  );
  assert.match(
    readFileSync(
      new URL("../../tools/ci/green-base.ts", import.meta.url),
      "utf8",
    ),
    /branch=\$\{process\.env\.GITHUB_REF_NAME === "dev" \? "dev" : "main"\}&event=push&status=success&per_page=30/,
  );
  assert.ok(
    changes.steps[6]?.run?.includes(
      'BASE_SHA="${VERIFIED_BEFORE:-${{ github.event.before }}}"',
    ),
  );
  assert.match(
    changes.steps[6]?.run ?? "",
    /tools\/check-admit.ts test\/structure\/fixtures\/no-comments-break.patch/,
  );
  assert.equal(
    changes.steps[6]?.run?.trim().split("\n").at(-1)?.trim(),
    'bun tools/ci/change-scope.ts | tee -a "$GITHUB_OUTPUT"',
  );
}, 1_000);

const select = jobs.changes?.steps.find((step) => step.id === "main-jobs");

test("main jobs allow a label outside dev and are mandatory for promotion", () => {
  assert.equal(
    select?.if,
    "github.event_name == 'pull_request' && !github.event.pull_request.draft && steps.previous.outputs.reuse != 'true'",
  );
  assert.equal(
    select?.env?.LABELED,
    "${{ contains(github.event.pull_request.labels.*.name, 'ci:main-jobs') }}",
  );
  assert.match(select?.run ?? "", /LABELED/);
  assert.doesNotMatch(select?.run ?? "", /git diff/);
  assert.equal(
    gateStep.env?.MAIN_JOBS,
    "${{ needs.changes.outputs.main_jobs }}",
  );
}, 1_000);

test("main jobs run on main push and in a full run without a label, never on schedule", () => {
  const mainJobsOutput = jobs.changes?.outputs?.main_jobs ?? "";
  assert.match(mainJobsOutput, /github\.event_name == 'push'/);
  assert.match(mainJobsOutput, /github\.event_name == 'workflow_dispatch'/);
  assert.doesNotMatch(mainJobsOutput, /schedule/);
}, 1_000);

test("the main-jobs label selects extra jobs only outside dev", () => {
  const run = select?.run;
  assert.ok(run);
  const cwd = mkdtempSync(join(tmpdir(), "forge-main-jobs-"));
  const output = join(cwd, "output");
  const shellArgs = ["--noprofile", "--norc", "-eo", "pipefail", "-c", run];
  try {
    for (const base of ["main", "dev"])
      for (const labeled of ["false", "true"]) {
        writeFileSync(output, "");
        execFileSync("bash", shellArgs, {
          cwd,
          env: {
            ...process.env,
            LABELED: labeled,
            GITHUB_BASE_REF: base,
            GITHUB_OUTPUT: output,
          },
          timeout: 5_000,
          windowsHide: true,
        });
        assert.equal(
          readFileSync(output, "utf8"),
          base !== "dev" && labeled === "true" ? "selected=true\n" : "",
          `LABELED=${labeled}`,
        );
      }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10_000);

test("CI loads local actions from the workflow commit", () => {
  const workflowSha = "${{ github.sha }}";
  const workflowRepository = "${{ github.repository }}";
  const envPrefix = "${{ env.";
  const envSuffix = " }}";
  function resolveWorkflowEnv(value: string | undefined) {
    if (!value?.startsWith(envPrefix) || !value.endsWith(envSuffix)) {
      return value;
    }
    const name = value.slice(envPrefix.length, -envSuffix.length);
    return Object.hasOwn(workflow.env, name) ? workflow.env[name] : value;
  }
  const failures: string[] = [];
  for (const [job, { steps }] of Object.entries(jobs)) {
    const checkouts: Step[] = [];
    let excludesWorkflowActions = false;
    for (const step of steps ?? []) {
      if (step.uses?.startsWith("actions/checkout@")) {
        if (
          step.with?.path === ".workflow-actions" &&
          !excludesWorkflowActions
        ) {
          failures.push(
            `${job} checks out .workflow-actions before excluding it`,
          );
        }
        checkouts.unshift(step);
      }
      if (
        step.run?.includes("info/exclude") &&
        step.run.includes("/.workflow-actions/")
      ) {
        excludesWorkflowActions = true;
      }
      if (!step.uses?.startsWith("./")) continue;

      const actionPath = posix.resolve("/", step.uses);
      const checkout = checkouts.find(({ with: inputs }) => {
        const directory = posix.resolve("/", inputs?.path ?? "");
        return directory === "/" || actionPath.startsWith(`${directory}/`);
      });
      const ref = resolveWorkflowEnv(checkout?.with?.ref);
      const repository = resolveWorkflowEnv(checkout?.with?.repository);
      if (
        !checkout ||
        (ref && ref !== workflowSha) ||
        (repository && repository !== workflowRepository)
      ) {
        failures.push(
          `${job} loads ${step.uses} outside the workflow checkout`,
        );
      }
    }
  }
  assert.deepEqual(failures, []);
}, 1_000);

test("Changes validates the tested merge manifest before any install on pull requests", () => {
  const steps = jobs.changes!.steps;
  const precheck = steps.find((step) => step.id === "manifest-precheck");
  assert.equal(
    precheck?.if,
    "github.event_name == 'pull_request' && steps.previous.outputs.reuse != 'true'",
  );
  assert.deepEqual(precheck?.env, {
    EVENT: "${{ github.event_name }}",
    BASE_SHA: "${{ github.event.pull_request.base.sha }}",
    HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
  });
  assert.equal(
    precheck?.run?.trim(),
    "bun tools/ci/change-scope.ts --precheck",
  );
  const diffIndex = steps.findIndex((step) => step.id === "diff");
  const cacheIndex = steps.findIndex((step) => step.id === "manifest-cache");
  assert.ok(diffIndex >= 0 && diffIndex < steps.indexOf(precheck));
  assert.ok(steps.indexOf(precheck) < cacheIndex);
  for (const step of steps.slice(0, steps.indexOf(precheck)))
    assert.doesNotMatch(step.run ?? "", /^\s*bun install\b/m);
}, 1_000);

test("Changes checks merges from main on pull requests before installs and heavy jobs", () => {
  const steps = jobs.changes!.steps;
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.deepEqual(checkout?.with, { "fetch-depth": 0 });
  const mergeCheck = steps.find((step) => step.id === "merge-check");
  assert.deepEqual(
    mergeCheck,
    {
      id: "merge-check",
      name: "Check merges from main",
      if: "github.event_name == 'pull_request' && steps.previous.outputs.reuse != 'true'",
      env: {
        BASE_SHA: "${{ github.event.pull_request.base.sha }}",
        HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
        BASE_REF: "${{ github.base_ref }}",
      },
      run: [
        "set -euo pipefail",
        'base_commit=$(git show-ref --verify --hash "refs/remotes/origin/$BASE_REF")',
        'base_tree="$RUNNER_TEMP/merge-check-base"',
        'git worktree add --detach "$base_tree" "$base_commit"',
        'checker="$base_tree/tools/ci/merge-from-main.ts"',
        'test -f "$checker"',
        'echo "Running base merge checker at $base_commit: $checker"',
        'bun "$checker"',
        "",
      ].join("\n"),
    },
    "Missing pull-request merge check in Changes",
  );
  assert.ok(mergeCheck?.run);
  assert.match(mergeCheck.run, /"refs\/remotes\/origin\/\$BASE_REF"/);
  assert.doesNotMatch(
    mergeCheck.run,
    /^\s*bun\s+(?:\.\/)?tools\/ci\/merge-from-main\.ts(?:\s|$)/m,
  );
  const cacheIndex = steps.findIndex((step) => step.id === "manifest-cache");
  assert.ok(steps.indexOf(mergeCheck) < cacheIndex);
  for (const step of steps.slice(0, steps.indexOf(mergeCheck)))
    assert.doesNotMatch(step.run ?? "", /^\s*bun install\b/m);
  for (const step of jobs.structure!.steps)
    assert.doesNotMatch(step.run ?? "", /merge-from-main\.ts/);
  const quick = jobs.structure!.steps.findIndex(
    (step) => step.name === "Quick lint, format and typecheck",
  );
  assert.equal(jobs.structure!.steps[quick + 1]?.if, "always()");
}, 1_000);

test("CI_HEAD uses the queued commit and Speed compares its base", () => {
  assert.equal(
    workflow.env.CI_HEAD,
    "${{ github.event.pull_request.head.sha || github.sha }}",
  );
  const steps = jobs.speed!.steps;
  assert.deepEqual(jobs["speed-windows"]?.steps, steps);
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.deepEqual(checkout?.with, {
    "fetch-depth": "${{ github.event_name == 'workflow_dispatch' && 2 || 1 }}",
  });
  const base = steps.find((step) => step.id === "speed-base-checkout");
  const parent = steps[steps.indexOf(base!) - 1];
  assert.equal(parent?.id, "speed-parent");
  assert.equal(parent?.if, "github.event_name == 'workflow_dispatch'");
  assert.equal(
    parent?.run?.trim(),
    [
      "base=$(git rev-parse --verify HEAD^1)",
      'echo "sha=$base" >> "$GITHUB_OUTPUT"',
    ].join("\n"),
  );
  assert.equal(
    base?.with?.ref,
    "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before || steps.speed-parent.outputs.sha }}",
  );
}, 1_000);

test("only a first push skips the Speed comparison", () => {
  const steps = jobs.speed!.steps;
  const zero = "0".repeat(40);
  for (const id of ["speed-base-checkout", "speed-base-build"]) {
    const condition = steps.find((step) => step.id === id)!.if!;
    assert.ok(!selects(condition, { EVENT: "push", BEFORE: zero }));
    assert.ok(selects(condition, { EVENT: "push", BEFORE: "1".repeat(40) }));
    assert.ok(selects(condition, { EVENT: "pull_request", BEFORE: zero }));
  }
  const cli = steps.find((step) => step.name === "CLI speed")!;
  assert.equal(cli.if, undefined);
  assert.equal(
    cli.run,
    "node tools/bench/cli-speed.ts --gate ${{ github.event_name == 'push' && github.event.before == '" +
      zero +
      "' && '--first-push' || '--base base/dist' }}",
  );
}, 1000);

test("packed CI builds and tests share the event commit", () => {
  assert.equal(workflow.env.CI_BUILD_SHA, "${{ github.sha }}");
  assert.equal(
    workflow.env.CI_HEAD,
    "${{ github.event.pull_request.head.sha || github.sha }}",
  );
  const checkout = (id: string) =>
    jobs[id]?.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout("pack")?.with?.ref, "${{ env.CI_BUILD_SHA }}");
  for (const id of [
    "verify",
    "verify-windows",
    "verify-main",
    "verify-macos",
    "verify-packed",
    "verify-packed-macos",
    "verify-packed-pr",
    "verify-node26",
  ]) {
    const step = checkout(id);
    assert.ok(step, `${id} checkout must exist`);
    assert.equal(step.with?.ref ?? "${{ github.sha }}", "${{ github.sha }}");
  }
}, 1_000);

test("pack builds before adding the manifest and checks before hashing", () => {
  const step = jobs.pack?.steps.find((row) => row.id === "pack");
  const run = step?.run ?? "";
  const positions = [
    "bun run build",
    "bun tools/release/packed-manifest.ts add package.json",
    "tarball=$(npm pack --ignore-scripts",
    'bun tools/release/packed-manifest.ts check "$RUNNER_TEMP/southbrick-forge.tgz"',
    "digest=$(sha256sum southbrick-forge.tgz",
  ].map((token) => run.indexOf(token));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(
    positions,
    [...positions].sort((left, right) => left - right),
  );
}, 1_000);

test("CI restores Bun's package cache before each job's first install", () => {
  for (const [id, job] of Object.entries(jobs)) {
    const install = job.steps.findIndex((step) =>
      /^\s*bun install\b/m.test(step.run ?? ""),
    );
    if (install < 0) continue;
    const cache = job.steps
      .slice(0, install)
      .find(
        (step) =>
          step.uses?.startsWith("actions/cache@") ||
          step.uses === "./.github/actions/bun-cache" ||
          step.uses === "./.workflow-actions/.github/actions/bun-cache",
      );
    assert.ok(cache, `${id} must restore the Bun cache before installing`);
    if (cache.if !== undefined)
      assert.equal(
        cache.if,
        job.steps[install]?.if,
        `${id} cache and install conditions`,
      );
  }
}, 1_000);

test("Changes selects Windows coverage for PRs and merge groups", () => {
  const diff = jobs.changes?.steps.find((step) => step.id === "diff");
  assert.equal(diff?.env?.EVENT, "${{ github.event_name }}");
  assert.equal(diff?.env?.SCHEDULED_RUN, "${{ inputs.run }}");
  assert.equal(
    diff?.env?.BASE_SHA,
    "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}",
  );
  assert.equal(
    diff?.env?.HEAD_SHA,
    "${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}",
  );
  for (const [output, input] of Object.entries({
    windows: "WINDOWS_CHANGED",
    comment_guard: "GUARD_CHANGED",
    cloud: "CLOUD_CHANGED",
    team: "TEAM_CHANGED",
    native: "NATIVE_CHANGED",
    packed: "PACKED_CHANGED",
  })) {
    assert.equal(
      jobs.changes?.outputs?.[output],
      `\${{ steps.diff.outputs.${output} }}`,
    );
    assert.equal(
      gateStep.env?.[input],
      `\${{ needs.changes.outputs.${output} }}`,
    );
  }
}, 1_000);

test("CI scopes subsystem installs and builds without skipping core jobs", () => {
  for (const id of ["structure", "static", "verify"]) {
    const job = jobs[id]!;
    const install = job.steps.find(
      (step) => step.name === "Install Cloud dependencies",
    );
    const predicate =
      id === "verify"
        ? "matrix.suite != 'pack' && needs.changes.outputs.cloud == 'true'"
        : "needs.changes.outputs.cloud == 'true'";
    assert.equal(install?.if, predicate);
  }
  assert.equal(
    jobs.speed?.steps.find((step) => step.name === "Build Team")?.if,
    "needs.changes.outputs.team == 'true'",
  );
}, 1_000);

test("Quick runs structure, lint, format and typecheck", () => {
  const structure = jobs.structure!;
  assert.equal(structure.needs, "changes");
  assert.equal(structure.if, sourceScope);
  assert.equal(
    structure.name,
    `\${{ ${quickTier} && 'Quick' || 'Structure guards' }}`,
  );
  const quick = structure.steps.find(
    (step) => step.name === "Quick lint, format and typecheck",
  );
  assert.equal(quick?.if, quickTier);
  const scopeTool = "bun .workflow-actions/tools/ci/subsystem-scope.ts";
  assert.deepEqual(quick?.run?.trim().split("\n"), [
    `${scopeTool} lint`,
    "bun run fmt --check",
    scopeTool,
  ]);
  const staticSteps = jobs.static?.steps.map((step) => step.run);
  assert.deepEqual(staticSteps?.slice(-3), [
    `${scopeTool} lint`,
    "bun run fmt --check",
    scopeTool,
  ]);
  for (const id of ["structure", "static"]) {
    const steps = jobs[id]!.steps;
    const scopeIndex = steps.findIndex((step) => step.run?.includes(scopeTool));
    const checkouts = steps
      .slice(0, scopeIndex)
      .filter((step) => step.uses?.startsWith("actions/checkout@"));
    const checkout = checkouts.find((step) => !step.with?.path);
    assert.equal(checkout?.with?.ref, "${{ env.CI_HEAD }}", id);
    const workflowCheckout = checkouts.find(
      (step) => step.with?.path === ".workflow-actions",
    );
    assert.equal(workflowCheckout?.if, undefined, id);
    assert.equal(workflowCheckout?.with?.ref, "${{ env.CI_BUILD_SHA }}", id);
    assert.ok(
      workflowCheckout?.with?.["sparse-checkout"]?.includes("/tools/ci/"),
      id,
    );
  }
}, 1_000);

const packedPrSelected = `github.event_name == 'pull_request' && ${fullScope} && needs.changes.outputs.packed == 'true' && ${outsideQuick}`;

test("Heavy jobs wait for Changes and skip Quick", () => {
  for (const [id, predicate] of Object.entries({
    static: sourceScope,
    "comment-guard": "needs.changes.outputs.comment_guard == 'true'",
    "verify-pr": `github.event_name == 'pull_request' && ${fullScope}`,
    "verify-windows": `${fullScope} && needs.changes.outputs.windows == 'true'`,
    native: "needs.changes.outputs.native == 'true'",
  })) {
    assert.equal(jobs[id]?.needs, "changes", id);
    assert.equal(jobs[id]?.if, `${predicate} && ${outsideQuick}`, id);
  }
  for (const [id, predicate, needs] of [
    ["pack", `${packagesSelected} || ${packedPrSelected}`, "changes"],
    ["verify-packed-pr", packedPrSelected, ["changes", "pack"]],
    ["serve-conformance", packagesSelected, ["changes", "pack"]],
    ["verify-packed", packagesSelected, ["changes", "pack"]],
    [
      "verify-packed-macos",
      macPackagesPackedSelected,
      ["changes", "pack", "native-macos", "native-packages-macos"],
    ],
    ["native-packages", packagesSelected, "changes"],
    [
      "native-packages-macos",
      macPackagesNativeSelected,
      ["changes", "verify-macos"],
    ],
    ["verify-macos", macSelected, "changes"],
    ["native-macos", macNativeSelected, ["changes", "verify-macos"]],
  ] as const) {
    assert.equal(jobs[id]?.if, predicate, id);
    assert.deepEqual(jobs[id]?.needs, needs, id);
  }
  for (const [id, condition] of Object.entries({
    speed: `${fullScope} && needs.changes.outputs.packed == 'true' && ${outsideQuick} || ${fullScope} && github.base_ref != 'dev' && github.ref != 'refs/heads/dev' && ${outsideQuick}`,
    verify: `github.event_name != 'pull_request' && ${fullScope} && ${outsideQuick} || needs.changes.outputs.tier == 'full'`,
  })) {
    assert.equal(jobs[id]?.needs, "changes");
    assert.equal(jobs[id]?.if, condition);
  }
  const otherJobs = Object.keys(jobs).filter((id) => id !== "ci-gate");
  assert.equal(gate.if, "always()");
  assert.deepEqual([...(gate.needs ?? [])].sort(), otherJobs.sort());
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(gateStep.env ?? {}).filter(([, value]) =>
        value.endsWith(".result }}"),
      ),
    ),
    Object.fromEntries(
      otherJobs.map((id) => [
        id.toUpperCase().replaceAll("-", "_"),
        `\${{ needs.${id}.result }}`,
      ]),
    ),
  );
}, 1_000);

test("Native client CI covers Linux, macOS and Windows with the Rust checks", () => {
  const native = jobs.native!;
  assert.equal(native.needs, "changes");
  assert.equal(
    native.if,
    `needs.changes.outputs.native == 'true' && ${outsideQuick}`,
  );
  assert.deepEqual(native.strategy?.matrix, {
    os: ["ubuntu-latest", "windows-latest"],
  });
  const macos = jobs["native-macos"]!;
  assert.equal(macos["runs-on"], "macos-latest");
  assert.equal(macos["timeout-minutes"], native["timeout-minutes"]);
  assert.deepEqual(macos.steps, native.steps);
  assert.equal(native.steps[0]?.uses?.split("@")[0], "actions/checkout");
  assert.equal(native.steps[0]?.with?.ref, "${{ env.CI_HEAD }}");
  assert.deepEqual(
    native.steps
      .slice(1, 7)
      .map((step) => step.uses?.split("@")[0] ?? step.run),
    [
      "actions/setup-node",
      "oven-sh/setup-bun",
      [
        "exclude=$(git rev-parse --git-path info/exclude)",
        'mkdir -p "$(dirname "$exclude")"',
        "printf '\\n%s\\n' '/.workflow-actions/' >> \"$exclude\"",
        "",
      ].join("\n"),
      "actions/checkout",
      "./.workflow-actions/.github/actions/bun-cache",
      "bun install --frozen-lockfile && bun run build",
    ],
  );
  assert.equal(native.steps[1]?.with?.["node-version"], "24");
  assert.equal(
    native.steps[2]?.with?.["bun-version"],
    "${{ env.BUN_VERSION }}",
  );
  assert.equal(
    native.steps.find((step) => step.name === "Node daemon parity")?.if,
    undefined,
  );
  assert.deepEqual(
    native.steps
      .slice(7)
      .map((step) => [step.name, step["working-directory"], step.run]),
    [
      ["Rust toolchain", "native/client", "rustup toolchain install"],
      ["Format", "native/client", "cargo fmt --check"],
      [
        "Clippy",
        "native/client",
        "cargo clippy --locked --all-targets -- -D warnings",
      ],
      ["Release build", "native/client", "cargo build --locked --release"],
      ["Tests", "native/client", "cargo test --locked --release"],
      ["Node daemon parity", undefined, "node native/client/tests/parity.mjs"],
      [
        "Install Cloud dependencies",
        "cloud",
        "bun install --frozen-lockfile --ignore-scripts --production",
      ],
      [
        "Surface parity",
        undefined,
        'bun test --timeout 30000 test/parity -t "native CLI"',
      ],
    ],
  );
  assert.deepEqual(native.steps.at(-1)?.env, { FORGE_PARITY_NATIVE: "1" });
}, 1_000);

test("Native package CI builds, packs, checks, runs and uploads every table target", () => {
  const job = jobs["native-packages"]!;
  const macJob = jobs["native-packages-macos"]!;
  assert.equal(job.needs, "changes");
  assert.equal(job.if, packagesSelected);
  assert.deepEqual(macJob.needs, ["changes", "verify-macos"]);
  assert.equal(macJob.if, macPackagesNativeSelected);
  assert.deepEqual(macJob.steps, job.steps);
  const { include: nonMacRows = [] } = job.strategy?.matrix as {
    include?: Record<string, string>[];
  };
  const { include: macRows = [] } = macJob.strategy?.matrix as {
    include?: Record<string, string>[];
  };
  assert.deepEqual(
    nonMacRows.map(({ runner }) => runner),
    ["ubuntu-latest", "ubuntu-24.04-arm", "windows-latest"],
  );
  assert.deepEqual(
    macRows.map(({ runner }) => runner),
    ["macos-latest", "macos-latest"],
  );
  const rows = [...nonMacRows.slice(0, 2), ...macRows, ...nonMacRows.slice(2)];
  assert.deepEqual(
    rows.map(({ key, rust }) => [key, rust]),
    Object.entries(nativeTargets).map(([key, [rust]]) => [key, rust]),
  );
  assert.deepEqual(
    rows.map(({ runner }) => runner),
    [
      "ubuntu-latest",
      "ubuntu-24.04-arm",
      "macos-latest",
      "macos-latest",
      "windows-latest",
    ],
  );
  assert.equal(
    job.env?.RUSTFLAGS,
    "${{ matrix.key == 'win32-x64' && '-C target-feature=+crt-static' || '' }}",
  );
  const toolchain = job.steps.find((step) => step.name === "Rust toolchain");
  assert.equal(toolchain?.["working-directory"], "native/client");
  assert.equal(
    toolchain?.run,
    'rustup toolchain install\nrustup target add "${{ matrix.rust }}"\n',
  );
  const build = job.steps.find((step) => step.name === "Release build");
  assert.equal(build?.["working-directory"], "native/client");
  assert.equal(
    build?.run,
    'cargo build --locked --release --target "${{ matrix.rust }}"',
  );
  const pack = job.steps.find((step) => step.name === "Pack");
  assert.match(
    pack?.run ?? "",
    /native-packages\.ts pack "\$\{\{ matrix\.key \}\}"/,
  );
  const check = job.steps.find((step) => step.name === "Check");
  assert.equal(
    check?.run,
    'bun tools/release/native-packages.ts check "${{ matrix.key }}" "$NATIVE_TARBALL"',
  );
  const proof = job.steps.find((step) =>
    step.name?.startsWith("Installed launcher proof"),
  );
  assert.equal(proof?.if, "matrix.key != 'darwin-x64'");
  assert.equal(
    proof?.run,
    'bun test/tools/release/install-native-proof.ts "${{ matrix.key }}" "$NATIVE_TARBALL"',
  );
  assert.match(proof?.name ?? "", /darwin-x64 skipped because/);
  const smoke = job.steps.find((step) => step.name === "Run the packed binary");
  assert.equal(smoke?.if, "matrix.key != 'darwin-x64'");
  assert.match(smoke?.run ?? "", /node dist\/bin\/forge\.js --version/);
  assert.match(smoke?.run ?? "", /tar -xz -C "\$root" < "\$NATIVE_TARBALL"/);
  const upload = job.steps.at(-1);
  assert.match(upload?.uses ?? "", /^actions\/upload-artifact@[a-f0-9]{40}/);
  assert.equal(upload?.with?.name, "native-package-${{ matrix.key }}");
  assert.equal(upload?.with?.["if-no-files-found"], "error");
}, 1_000);

test("native/client/rust-toolchain.toml is the only place that states the Rust version", () => {
  const { toolchain } = Bun.TOML.parse(
    readFileSync(
      new URL("../../native/client/rust-toolchain.toml", import.meta.url),
      "utf8",
    ),
  ) as { toolchain: { channel: string; components: string[] } };
  assert.match(toolchain.channel, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(toolchain.components, ["rustfmt", "clippy"]);
  const secondVersion =
    /\b(?:rust|cargo|clippy)\w*\b.*\b\d+\.\d+|RUST_VERSION|RUSTUP_TOOLCHAIN|rustup (?:default|override|run)|--toolchain|\b(?:cargo|rustc|rustup) \+/i;
  for (const example of [
    'RUST_VERSION: "1.2.3"',
    "RUSTUP_TOOLCHAIN: stable",
    "rustup toolchain install 1.2.3",
    "rustup default stable",
    "cargo +stable build",
  ])
    assert.match(example, secondVersion);
  assert.deepEqual(
    readFileSync(ci, "utf8")
      .split("\n")
      .filter((line) => secondVersion.test(line)),
    [],
  );
}, 1_000);

test("additive PR verification transfers one manifest to all Linux shards without Pack", () => {
  const steps = jobs.changes!.steps;
  const producer = steps.find((step) => step.id === "source-manifest");
  const upload = steps.find((step) => step.id === "upload-source-manifest");
  const condition =
    "github.event_name == 'pull_request' && !github.event.pull_request.draft && steps.diff.outputs.scope == 'full'";
  assert.equal(producer?.if, condition);
  assert.equal(upload?.if, condition);
  assert.equal(
    producer?.env?.BASE_SHA,
    "${{ github.event.pull_request.base.sha }}",
  );
  assert.equal(
    producer?.env?.HEAD_SHA,
    "${{ github.event.pull_request.head.sha }}",
  );
  assert.match(producer?.run ?? "", /testedSha: CI_BUILD_SHA/);
  assert.match(producer?.run ?? "", /selectAffected: true/);
  assert.equal(
    upload?.with?.path,
    "${{ runner.temp }}/pr-source-manifest.json",
  );
  assert.equal(upload?.with?.["if-no-files-found"], "error");

  const preview = jobs["verify-pr"]!;
  assert.equal(preview.needs, "changes");
  assert.deepEqual(preview.strategy?.matrix, {
    os: ["ubuntu-latest"],
    node: ["24"],
    suite: ["tests"],
    shard: `\${{ fromJSON(github.base_ref == 'dev' && '["1/8","2/8","3/8","4/8","5/8","6/8","7/8","8/8"]' || '["1/2","2/2"]') }}`,
  });
  assert.deepEqual(preview.steps, jobs.verify!.steps);
  const shards = Array.from({ length: 8 }, (_, index) => `s${index + 1}`);
  assert.deepEqual(
    preview.outputs,
    Object.fromEntries(
      shards.map((name) => [name, `\${{ steps.completed.outputs.${name} }}`]),
    ),
  );
  assert.deepEqual(preview.steps.at(-1), {
    id: "completed",
    if: "github.job == 'verify-pr' && github.base_ref == 'dev'",
    env: { SHARD: "${{ matrix.shard }}" },
    run: 'echo "s${SHARD%/*}=1" >> "$GITHUB_OUTPUT"',
  });
  assert.equal(
    gateStep.env?.DEV_SHARDS,
    shards.map((name) => `\${{ needs.verify-pr.outputs.${name} }}`).join(""),
  );
  assert.deepEqual(preview.steps[0]?.with, {
    "fetch-depth": "${{ github.job == 'verify-pr' && '0' || '1' }}",
  });
  const download = preview.steps.find(
    (step) => step.name === "Download PR source manifest",
  );
  assert.equal(download?.if, "github.job == 'verify-pr'");
  assert.equal(
    download?.with?.["artifact-ids"],
    "${{ needs.changes.outputs.source_manifest }}",
  );
  assert.equal(download?.with?.path, "${{ runner.temp }}/pr-source-selection");
}, 1_000);

test("the pull request packed job runs only the pack smoke on Linux Node 24 against the Pack artifact", () => {
  const job = jobs["verify-packed-pr"]!;
  assert.deepEqual(job.strategy?.matrix, {
    include: [{ os: "ubuntu-latest", node: "24", suite: "pack" }],
  });
  assert.deepEqual(job.steps, jobs["verify-packed"]!.steps);
}, 1_000);

test("CI pins the exact verification matrices and their event policy", () => {
  assert.deepEqual(workflow.on.push, { branches: ["main", "dev"] });
  assert.deepEqual(jobs.verify?.strategy?.matrix, {
    include: [
      { os: "ubuntu-latest", node: "24", suite: "tests", shard: "1/2" },
      { os: "ubuntu-latest", node: "24", suite: "tests", shard: "2/2" },
    ],
  });
  assert.deepEqual(jobs["verify-windows"]?.strategy?.matrix, {
    include: ["1/4", "2/4", "3/4", "4/4"].map((shard) => ({
      os: "windows-latest",
      node: "24",
      suite: "tests",
      shard,
    })),
  });
  assert.deepEqual(jobs["verify-windows"]?.steps, jobs.verify?.steps);
  assert.deepEqual(jobs["verify-main"]?.strategy?.matrix, {
    include: [
      { os: "ubuntu-latest", node: "26", suite: "tests", shard: "1/2" },
      { os: "ubuntu-latest", node: "26", suite: "tests", shard: "2/2" },
    ],
  });
  assert.deepEqual(jobs["verify-macos"]?.strategy?.matrix, {
    include: ["1/3", "2/3", "3/3"].map((shard) => ({
      os: "macos-latest",
      node: "24",
      suite: "tests",
      shard,
    })),
  });
  assert.deepEqual(jobs["verify-packed"]?.strategy?.matrix, {
    include: [
      { os: "ubuntu-latest", node: "24", suite: "pack" },
      { os: "ubuntu-latest", node: "26", suite: "pack" },
      { os: "windows-latest", node: "24", suite: "pack" },
      { os: "windows-latest", node: "26", suite: "pack" },
    ],
  });
  assert.deepEqual(jobs["verify-packed-macos"]?.strategy?.matrix, {
    include: [
      { os: "macos-latest", node: "24", suite: "pack" },
      { os: "macos-latest", node: "26", suite: "pack" },
    ],
  });
  for (const id of ["verify-macos", "verify-packed", "verify-packed-macos"])
    assert.deepEqual(jobs[id]?.steps, jobs.verify?.steps, id);
  assert.deepEqual(jobs["verify-node26"]?.strategy?.matrix, {
    include: [
      { os: "windows-latest", node: "26", suite: "tests", shard: "1/3" },
      { os: "windows-latest", node: "26", suite: "tests", shard: "2/3" },
      { os: "windows-latest", node: "26", suite: "tests", shard: "3/3" },
    ],
  });
  assert.deepEqual(jobs.speed?.strategy?.matrix, { os: ["ubuntu-latest"] });
  assert.deepEqual(jobs["speed-windows"]?.strategy?.matrix, {
    os: ["windows-latest"],
  });
  for (const id of ["verify-main", "verify-node26", "speed-windows"]) {
    assert.equal(
      jobs[id]?.if,
      id === "verify-node26" ? node26Selected : mainJobsSelected,
      id,
    );
    assert.equal(jobs[id]?.needs, "changes", id);
    const key = id.toUpperCase().replace("-", "_");
    assert.equal(gateStep.env?.[key], `\${{ needs.${id}.result }}`);
  }
  assert.equal(gateStep.env?.REF, "${{ github.ref }}");
}, 1_000);

const draftMessage =
  "Draft PR: the quick tier ran. Mark the PR ready for review to run the merge tier.";
const resultKeys =
  "CHANGES STRUCTURE STATIC PACK SERVE_CONFORMANCE SPEED SPEED_WINDOWS VERIFY VERIFY_PR VERIFY_WINDOWS VERIFY_MAIN VERIFY_MACOS VERIFY_PACKED VERIFY_PACKED_MACOS VERIFY_PACKED_PR VERIFY_NODE26 NATIVE NATIVE_MACOS NATIVE_PACKAGES NATIVE_PACKAGES_MACOS COMMENT_GUARD";
const subsystemFlags = ["CLOUD_CHANGED", "TEAM_CHANGED"] as const;
const skippedSubsystems = {
  CLOUD_CHANGED: "false",
  TEAM_CHANGED: "false",
};
const fixture = {
  EVENT: "pull_request",
  DRAFT: "false",
  TIER: "merge",
  SCOPE: "full",
  DIFF_SCOPE: "full",
  MAIN_JOBS: "false",
  WINDOWS_CHANGED: "false",
  GUARD_CHANGED: "false",
  CLOUD_CHANGED: "true",
  TEAM_CHANGED: "true",
  NATIVE_CHANGED: "false",
  PACKED_CHANGED: "false",
  MAC_ENABLED: "true",
  BASE_SCOPE: "full",
  BASE_HEAVY: "false",
  DEV_SHARDS: "11111111",
  STARTED: "",
};
const docs = "CHANGES STRUCTURE STATIC";
const ready = `${docs} SPEED VERIFY_PR`;
const draft = { DRAFT: "true", TIER: "quick" };
const windows = { WINDOWS_CHANGED: "true" };
const comment = { ...windows, GUARD_CHANGED: "true" };
const allRisks = { ...windows, GUARD_CHANGED: "true" };
const full = {
  ...allRisks,
  EVENT: "workflow_dispatch",
  DRAFT: "",
  TIER: "full",
  MAIN_JOBS: "true",
  NATIVE_CHANGED: "true",
  PACKED_CHANGED: "true",
};
const push = {
  ...full,
  EVENT: "push",
  TIER: "main",
  REF: "refs/heads/main",
};
const nightly = { EVENT: "schedule", DRAFT: "", TIER: "mac", SCOPE: "none" };
const packageRun = { ...nightly, TIER: "packages" };
const mainJobs = "SPEED_WINDOWS VERIFY_MAIN VERIFY_NODE26";
const pushJobs = `CHANGES STRUCTURE STATIC SPEED VERIFY VERIFY_WINDOWS ${mainJobs} NATIVE COMMENT_GUARD`;
const macJobs = "VERIFY_MACOS NATIVE_MACOS";
const nonMacPackageJobs =
  "PACK SERVE_CONFORMANCE VERIFY_PACKED NATIVE_PACKAGES";
const macPackageJobs = "VERIFY_PACKED_MACOS NATIVE_PACKAGES_MACOS";
const packageJobs = `${nonMacPackageJobs} ${macPackageJobs}`;
const fullJobs = `${pushJobs} ${macJobs} ${packageJobs}`;
const mergeGroup = { EVENT: "merge_group", DRAFT: "" };
const mergeJobs = "CHANGES STRUCTURE STATIC SPEED VERIFY";

function evaluateGate(passedJobs: string, overrides: NodeJS.ProcessEnv) {
  const passed = passedJobs.split(" ");
  const results: Record<string, string> = {};
  for (const job of resultKeys.split(" "))
    results[job] = passed.includes(job) ? "success" : "skipped";
  const dir = mkdtempSync(join(tmpdir(), "forge-ci-tier-"));
  const summary = join(dir, "summary");
  try {
    writeFileSync(summary, "");
    assert.ok(gateStep.run, "CI Gate must have an inline Bash step");
    const result = Bun.spawnSync(
      ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", gateStep.run],
      {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FORGE_HOME: dir,
          FORGE_DEVICE_ROOT: dir,
          ...fixture,
          PR_TITLE: overrides.DRAFT === "true" ? "skipped" : "success",
          ...results,
          ...overrides,
          GITHUB_STEP_SUMMARY: summary,
        },
        timeout: 5_000,
      },
    );
    return {
      exit: result.exitCode,
      log: result.stdout.toString() + result.stderr.toString(),
      summary: readFileSync(summary, "utf8").trim(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("dev rejects forged docs and omitted heavy jobs using base policy paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-scope-"));
  const git = (...args: string[]) =>
    execFileSync(
      gitExecutable(),
      ["-c", "user.name=Fixture", "-c", "user.email=test@example.org", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  try {
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "base");
    for (const path of [
      "src/contract/env-value.ts",
      "src/adapters/process/index.ts",
      "native/client.rs",
      "src/adapters/windows/run.ts",
      "docs/guide.md",
    ]) {
      const base = git("rev-parse", "HEAD");
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), 'console.log("scope=docs")');
      git("add", path);
      git("commit", "-qm", "change");
      const policy = prPolicy(base, git("rev-parse", "HEAD"), dir);
      const env = {
        BASE_REF: "dev",
        POLICY: policy.class,
        BASE_SCOPE: policy.scope,
        BASE_HEAVY: String(policy.heavy),
      };
      const forged = evaluateGate(docs, {
        ...env,
        SCOPE: "docs",
        DIFF_SCOPE: "docs",
      });
      assert.equal(
        forged.exit,
        path.startsWith("docs/") ? 0 : 1,
        path + forged.log,
      );
      if (
        path.startsWith("native/") ||
        path.startsWith("src/adapters/windows/")
      ) {
        assert.equal(policy.heavy, true);
        assert.equal(evaluateGate(docs + " VERIFY_PR", env).exit, 1);
      }
    }
    for (const key of ["BASE_SCOPE", "BASE_HEAVY"])
      assert.equal(
        evaluateGate(docs + " VERIFY_PR", {
          BASE_REF: "dev",
          POLICY: "clean",
          [key]: "",
        }).exit,
        1,
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("dev requires all eight completed shards and a successful matrix", () => {
  const run = (VERIFY_PR: string, DEV_SHARDS = "11111111") =>
    evaluateGate(docs + " VERIFY_PR", {
      BASE_REF: "dev",
      POLICY: "clean",
      VERIFY_PR,
      DEV_SHARDS,
    }).exit;
  assert.equal(run("success"), 0);
  for (const result of ["failure", "cancelled", ""])
    assert.equal(run(result), 1);
  assert.equal(run("success", "1111111"), 1);
}, 10000);

const expectedJobs: [string, string, Record<string, string>][] = [
  [
    "draft docs PR",
    "CHANGES STRUCTURE",
    { ...draft, ...skippedSubsystems, SCOPE: "docs" },
  ],
  [
    "draft dev to main",
    "CHANGES STRUCTURE",
    { ...draft, BASE_REF: "main", HEAD_REF: "dev" },
  ],
  ["draft Windows-risk PR", "CHANGES STRUCTURE", { ...draft, ...allRisks }],
  ["ready docs PR", docs, { ...skippedSubsystems, SCOPE: "docs" }],
  ["ready code PR", ready, {}],
  [
    "ready docs PR with main jobs",
    `${docs} ${mainJobs}`,
    { ...skippedSubsystems, SCOPE: "docs", MAIN_JOBS: "true" },
  ],
  [
    "ready code PR with main jobs",
    `${ready} ${mainJobs}`,
    { MAIN_JOBS: "true" },
  ],
  ["native-change PR", `${ready} NATIVE`, { NATIVE_CHANGED: "true" }],
  [
    "installed-package PR",
    `${ready} PACK VERIFY_PACKED_PR`,
    { PACKED_CHANGED: "true" },
  ],
  [
    "installed-package PR with main jobs",
    `${ready} PACK VERIFY_PACKED_PR ${mainJobs}`,
    { PACKED_CHANGED: "true", MAIN_JOBS: "true" },
  ],
  [
    "draft installed-package PR",
    "CHANGES STRUCTURE",
    { ...draft, PACKED_CHANGED: "true" },
  ],
  [
    "installed-package merge group",
    mergeJobs,
    { ...mergeGroup, PACKED_CHANGED: "true" },
  ],
  ["Windows-risk PR", `${ready} VERIFY_WINDOWS`, windows],
  ["comment-risk PR", `${ready} VERIFY_WINDOWS COMMENT_GUARD`, comment],
  ["merge group", mergeJobs, mergeGroup],
  [
    "native merge group",
    `${mergeJobs} NATIVE`,
    { ...mergeGroup, NATIVE_CHANGED: "true" },
  ],
  [
    "Windows-risk merge group",
    `${mergeJobs} VERIFY_WINDOWS`,
    { ...mergeGroup, ...windows },
  ],
  [
    "dev push",
    "CHANGES STRUCTURE STATIC VERIFY COMMENT_GUARD",
    {
      ...push,
      REF: "refs/heads/dev",
      MAIN_JOBS: "false",
      WINDOWS_CHANGED: "false",
      NATIVE_CHANGED: "false",
      PACKED_CHANGED: "false",
      MAC_ENABLED: "false",
    },
  ],
  [
    "draft dev PR",
    "CHANGES STRUCTURE",
    { ...draft, BASE_REF: "dev", POLICY: "clean" },
  ],
  [
    "title edit without reuse",
    docs + " VERIFY_PR",
    { BASE_REF: "dev", POLICY: "clean", ACTION: "edited", REUSE: "false" },
  ],
  ...["clean", "flagged"].map(
    (POLICY): [string, string, Record<string, string>] => [
      POLICY + " dev PR",
      docs + " VERIFY_PR",
      { POLICY, BASE_REF: "dev" },
    ],
  ),
  ...["ci:windows", ".github", "owner"].map(
    (reason): [string, string, Record<string, string>] => [
      reason + " dev PR",
      ready + " VERIFY_WINDOWS PACK VERIFY_PACKED_PR NATIVE",
      {
        POLICY: reason === "ci:windows" ? "clean" : "owner",
        BASE_REF: "dev",
        ...windows,
        PACKED_CHANGED: "true",
        NATIVE_CHANGED: "true",
      },
    ],
  ),
  ["PR onto main", ready, { BASE_REF: "main" }],
  [
    "dev to main",
    fullJobs + " VERIFY_PR VERIFY_PACKED_PR",
    {
      ...full,
      EVENT: "pull_request",
      DRAFT: "false",
      BASE_REF: "main",
      HEAD_REF: "dev",
    },
  ],
  [
    "dev push without guard changes",
    "CHANGES STRUCTURE STATIC VERIFY",
    {
      ...push,
      REF: "refs/heads/dev",
      MAIN_JOBS: "false",
      WINDOWS_CHANGED: "false",
      NATIVE_CHANGED: "false",
      PACKED_CHANGED: "false",
      MAC_ENABLED: "false",
      GUARD_CHANGED: "false",
    },
  ],
  ["main push", pushJobs, push],
  [
    "main without guard changes",
    pushJobs.replace(" COMMENT_GUARD", ""),
    { ...push, GUARD_CHANGED: "false" },
  ],
  ["full run", fullJobs, full],
  [
    "full run on dev",
    `${pushJobs} ${nonMacPackageJobs}`,
    { ...full, REF: "refs/heads/dev", MAC_ENABLED: "false" },
  ],
  ["nightly Mac run", `CHANGES ${macJobs}`, nightly],
  ["package run", `CHANGES ${packageJobs}`, packageRun],
];

const conditionInputs: Record<string, string> = {
  "needs.changes.outputs.policy": "POLICY",
  "needs.changes.outputs.reuse": "REUSE",
  "github.event.pull_request.draft": "DRAFT",
  "needs.changes.result": "CHANGES",
  "needs.pack.result": "PACK",
  "github.event.action": "ACTION",
  "github.event.changes.base": "BASE",
  "github.event.changes.title": "TITLE",
  "github.event.changes.body": "BODY",
  "github.event_name": "EVENT",
  "github.ref": "REF",
  "github.base_ref": "BASE_REF",
  "github.event.before": "BEFORE",
  "steps.diff.outputs.fallback_policy": "FALLBACK",
  "needs.changes.outputs.tier": "TIER",
  "needs.changes.outputs.scope": "SCOPE",
  "needs.changes.outputs.main_jobs": "MAIN_JOBS",
  "needs.changes.outputs.windows": "WINDOWS_CHANGED",
  "needs.changes.outputs.comment_guard": "GUARD_CHANGED",
  "needs.changes.outputs.native": "NATIVE_CHANGED",
  "needs.changes.outputs.packed": "PACKED_CHANGED",
  "needs.changes.outputs.mac": "MAC_ENABLED",
};
function selects(condition: string, env: Record<string, string>) {
  return condition.split(" || ").some((option) =>
    option.split(" && ").every((term) => {
      if (term === "!cancelled()") return true;
      const [, name = "", operator, wanted] =
        /^(\S+) (==|!=) '([^']*)'$/.exec(term) ?? [];
      const input = conditionInputs[name];
      assert.ok(input, `unsupported job condition: ${term}`);
      return (env[input] === wanted) === (operator === "==");
    }),
  );
}

for (const [event, passed, env] of expectedJobs) {
  test(`${event} selects exactly the jobs its CI Gate requires`, () => {
    const selected = Object.entries(jobs).flatMap(([id, job]) =>
      id !== "ci-gate" &&
      (job.if === undefined ||
        selects(job.if, {
          ...fixture,
          ...env,
          CHANGES: "success",
          PACK: "success",
        }))
        ? [id.toUpperCase().replaceAll("-", "_")]
        : [],
    );
    assert.deepEqual(selected.sort(), passed.split(" ").sort());
  }, 30_000);

  test(`${event} CI Gate follows the expected policy`, () => {
    const result = evaluateGate(passed, env);
    if (env.DRAFT === "true") {
      assert.equal(result.log.trim(), `::error::${draftMessage}`);
      assert.equal(result.summary, draftMessage);
      assert.equal(result.exit, 1, result.log);
    } else {
      assert.equal(result.exit, 0, result.log);
    }
  }, 30_000);

  const required = passed.split(" ");
  for (const key of resultKeys.split(" ")) {
    const name = key.toLowerCase().replaceAll("_", "-");
    const expected = required.includes(key) ? "success" : "skipped";
    const outcomes =
      expected === "success"
        ? ["skipped", "", "failure", "cancelled"]
        : ["success"];
    test(`${event} CI Gate requires ${name} to return ${expected}`, () => {
      for (const outcome of outcomes) {
        const result = evaluateGate(passed, { ...env, [key]: outcome });
        const diagnostic = `${name} finished as '${outcome}', expected '${expected}'`;
        assert.ok(result.log.includes(diagnostic), result.log || diagnostic);
        assert.equal(result.exit, 1, result.log);
      }
    }, 30_000);
  }
}

const failures: [Record<string, string>, string][] = [
  [
    { BASE_REF: "dev", POLICY: "owner", NATIVE_CHANGED: "true" },
    "dev selection",
  ],
  [{ BASE_REF: "main", HEAD_REF: "dev" }, "promotion"],
  [{ PR_TITLE: "failure" }, "pr-title"],
  [{ BASE_REF: "dev", POLICY: "flagged", ...windows }, "dev selection"],
  [{ BASE_REF: "dev", POLICY: "owner" }, "owner dev scope"],
  [
    { BASE_REF: "dev", POLICY: "clean", DIFF_SCOPE: "" },
    "Invalid dev diff scope",
  ],
  [
    { BASE_REF: "dev", POLICY: "clean", DIFF_SCOPE: "other" },
    "Invalid dev diff scope",
  ],
  [{ BASE_REF: "dev", POLICY: "" }, "Missing dev policy"],
  [{ TIER: "" }, "unexpected CI tier"],
  [{ TIER: "other" }, "unexpected CI tier"],
  [{ TIER: "quick" }, "unexpected CI tier"],
  [{ DRAFT: "" }, "unexpected CI tier"],
  [{ MAIN_JOBS: "" }, "unexpected main job selection"],
  [{ ...draft, MAIN_JOBS: "true" }, "unexpected main job selection"],
  [{ ...mergeGroup, MAIN_JOBS: "true" }, "unexpected main job selection"],
  [{ ...push, MAIN_JOBS: "false" }, "unexpected main job selection"],
  [{ ...full, MAIN_JOBS: "false" }, "unexpected main job selection"],
  [{ ...nightly, MAIN_JOBS: "true" }, "unexpected main job selection"],
  [{ ...push, TIER: "full" }, "unexpected CI tier"],
  [{ ...full, TIER: "main" }, "unexpected CI tier"],
  [{ ...full, TIER: "packages" }, "unexpected CI tier"],
  [{ ...full, EVENT: "schedule" }, "unexpected CI tier"],
  [{ TIER: "mac" }, "unexpected CI tier"],
  [{ TIER: "packages" }, "unexpected CI tier"],
  [{ ...mergeGroup, TIER: "full" }, "unexpected CI tier"],
  [{ ...mergeGroup, DRAFT: "false" }, "unexpected CI tier"],
  [{ ...mergeGroup, SCOPE: "docs" }, "unexpected scope"],
  [{ SCOPE: "other" }, "unexpected scope"],
  [{ SCOPE: "none" }, "unexpected scope"],
  [{ ...nightly, SCOPE: "docs" }, "unexpected scope"],
  [{ ...packageRun, SCOPE: "full" }, "unexpected scope"],
  [{ ...push, SCOPE: "docs" }, "unexpected scope"],
  [{ ...push, SCOPE: "none" }, "unexpected scope"],
  [{ ...full, SCOPE: "none" }, "unexpected scope"],
  [{ ...full, WINDOWS_CHANGED: "false" }, "full tier selections"],
  [{ ...full, REF: "refs/heads/dev", MAC_ENABLED: "true" }, "mac selection"],
  [{ ...full, REF: "refs/heads/main", MAC_ENABLED: "false" }, "mac selection"],
  [{ ...push, NATIVE_CHANGED: "false" }, "full tier selections"],
  [{ ...nightly, WINDOWS_CHANGED: "true" }, "scheduled run selections"],
  [{ ...nightly, MAC_ENABLED: "false" }, "scheduled mac selection"],
  [{ ...packageRun, NATIVE_CHANGED: "true" }, "scheduled run selections"],
  [{ ...packageRun, MAC_ENABLED: "false" }, "scheduled mac selection"],
];
for (const [overrides, diagnostic] of failures) {
  test(`CI Gate rejects ${JSON.stringify(overrides)}`, () => {
    const result = evaluateGate(ready, overrides);
    assert.ok(result.log.includes(diagnostic), result.log || diagnostic);
    assert.equal(result.exit, 1, result.log);
  }, 10_000);
}

for (const [event, passed, env, label] of [
  ["push", pushJobs, push, "full tier"],
  ["full run", fullJobs, full, "full tier"],
  ["nightly", `CHANGES ${macJobs}`, nightly, "scheduled run"],
  ["package run", `CHANGES ${packageJobs}`, packageRun, "scheduled run"],
] as const) {
  for (const flag of subsystemFlags) {
    test(`${event} CI Gate rejects missing or false ${flag}`, () => {
      for (const value of [undefined, "false"]) {
        const result = evaluateGate(passed, { ...env, [flag]: value });
        assert.ok(
          result.log.includes(`${label} subsystem selections finished as`),
          result.log,
        );
        assert.equal(result.exit, 1, result.log);
      }
    }, 10_000);
  }
}

test("CI Gate accepts skipped subsystems for a packaged documentation PR", () => {
  const result = evaluateGate(ready, skippedSubsystems);
  assert.equal(result.exit, 0, result.log);
}, 10_000);

test("CI Gate accepts only skipped native packaging for native PRs and rejects non-skipped outcomes", () => {
  const parityEnv = { NATIVE_CHANGED: "true" };
  const skipped = evaluateGate(`${ready} NATIVE`, {
    ...parityEnv,
    NATIVE_PACKAGES: "skipped",
  });
  assert.equal(skipped.exit, 0, skipped.log);
  for (const outcome of ["success", "failure", "cancelled"]) {
    const result = evaluateGate(`${ready} NATIVE`, {
      ...parityEnv,
      NATIVE_PACKAGES: outcome,
    });
    assert.ok(
      result.log.includes(
        `native-packages finished as '${outcome}', expected 'skipped'`,
      ),
      result.log,
    );
    assert.equal(result.exit, 1, result.log);
  }
}, 10_000);

for (const flag of [
  "WINDOWS_CHANGED",
  "GUARD_CHANGED",
  "NATIVE_CHANGED",
  "PACKED_CHANGED",
  "MAC_ENABLED",
]) {
  for (const [event, passed, env] of expectedJobs) {
    test(`${event} CI Gate rejects a malformed ${flag}`, () => {
      for (const value of ["", "False", "0"]) {
        const result = evaluateGate(passed, { ...env, [flag]: value });
        assert.match(
          result.log,
          new RegExp(`unexpected selection for ${flag}`),
        );
        assert.equal(result.exit, 1, result.log);
      }
    }, 10_000);
  }
}

test("cloud conformance redacts and uploads worker logs on failure and cancellation", () => {
  const cloudPath = new URL(
    "../../.github/workflows/cloud.yml",
    import.meta.url,
  );
  const cloud = parse(readFileSync(cloudPath, "utf8"), {
    maxAliasCount: 200,
  }) as { jobs: Record<string, Job> };
  const conformance = cloud.jobs.conformance!;
  const logIndex = conformance.steps.findIndex(
    (step) => step.name === "wrangler log",
  );
  const redactIndex = conformance.steps.findIndex(
    (step) => step.name === "Redact worker logs",
  );
  const uploadIndex = conformance.steps.findIndex(
    (step) => step.name === "Upload worker logs",
  );
  assert.ok(redactIndex >= 0);
  assert.ok(logIndex > redactIndex);
  assert.ok(uploadIndex > redactIndex);
  const logStep = conformance.steps[logIndex]!;
  const redactStep = conformance.steps[redactIndex]!;
  const uploadStep = conformance.steps[uploadIndex]!;
  assert.equal(logStep.if, uploadStep.if);
  assert.match(logStep.run ?? "", /"\$RUNNER_TEMP"\/worker-logs\/wrangler-/);
  assert.doesNotMatch(logStep.run ?? "", /"\$RUNNER_TEMP"\/(?!worker-logs\/)/);
  assert.equal(redactStep.id, "redact-worker-logs");
  assert.equal(redactStep.if, "failure() || cancelled()");
  assert.equal(
    redactStep.run,
    'node cloud/scripts/redact-worker-logs.mjs "$RUNNER_TEMP" "$RUNNER_TEMP/worker-logs"',
  );
  assert.equal(
    uploadStep.if,
    "${{ (failure() || cancelled()) && steps.redact-worker-logs.outcome == 'success' }}",
  );
  const costUpload = conformance.steps.find(
    (step) => step.name === "Restore write-cost evidence",
  );
  assert.equal(uploadStep.uses, costUpload?.uses);
  assert.match(
    uploadStep.uses ?? "",
    /^actions\/upload-artifact@[a-f0-9]{40}$/,
  );
  assert.equal(
    uploadStep.with?.name,
    "worker-logs-${{ github.run_id }}-${{ github.run_attempt }}",
  );
  assert.equal(uploadStep.with?.path, "${{ runner.temp }}/worker-logs");
  assert.equal(uploadStep.with?.["retention-days"], 7);
  assert.equal(uploadStep.with?.["if-no-files-found"], "warn");
  for (const jobName of ["capacity", "bundle"]) {
    const names = cloud.jobs[jobName]!.steps.map((step) => step.name);
    assert.ok(!names.includes("Redact worker logs"));
    assert.ok(!names.includes("Upload worker logs"));
  }
}, 1_000);

test("title edits with reuse run the conventional title check in the gate", () => {
  const script = gate.steps[1]?.run;
  assert.ok(script);
  for (const [TITLE, exit] of [
    ["ci: check a title", 0],
    ["bad title", 1],
  ] as const) {
    const result: { exitCode: number | null } = Bun.spawnSync(
      ["bash", "-c", script],
      {
        env: { PATH: process.env.PATH, TITLE },
        timeout: 5000,
      },
    );
    assert.equal(result.exitCode, exit);
  }
  assert.equal(gateStep.env?.PR_TITLE, "${{ needs.changes.outputs.title }}");
  for (const PR_TITLE of ["failure", "skipped", "cancelled", ""])
    assert.equal(
      evaluateGate(docs + " VERIFY_PR", {
        BASE_REF: "dev",
        POLICY: "clean",
        PR_TITLE,
      }).exit,
      1,
    );
}, 30_000);

test("only a ready text edit with successful Changes can reuse CI Gate", () => {
  const previous = jobs.changes!.steps.find((step) => step.id === "previous")!;
  const eligible =
    "github.event_name == 'pull_request' && github.event.action == 'edited' && github.event.changes.base == null && (github.event.changes.title != null || github.event.changes.body != null) && github.event.pull_request.draft == false";
  const reuse =
    eligible +
    " && needs.changes.outputs.reuse == 'true' && needs.changes.result == 'success'";
  assert.equal(
    previous.if,
    eligible + " && !(github.base_ref == 'main' && github.head_ref == 'dev')",
  );
  assert.equal(
    gate.name,
    "CI Gate${{ ((github.event_name == 'pull_request' && github.base_ref == 'dev') || (github.event_name == 'push' && github.ref == 'refs/heads/dev')) && ' (dev)' || '' }}",
  );
  assert.equal(gate.steps[1]?.if, reuse);
  assert.equal(
    gate.steps[1]?.run,
    jobs.changes!.steps.find((step) => step.id === "title")!.run,
  );
  assert.equal(gateStep.if, "${{ !(" + reuse + ") }}");
  const edit = {
    EVENT: "pull_request",
    ACTION: "edited",
    BASE: "",
    TITLE: "changed",
    BODY: "",
    DRAFT: "false",
    REUSE: "true",
    CHANGES: "success",
  };
  const condition = reuse
    .replaceAll("null", "''")
    .replace("== false", "== 'false'");
  const text =
    "(github.event.changes.title != '' || github.event.changes.body != '')";
  const selected = (env: Record<string, string>) =>
    ["title", "body"].some((field) =>
      selects(
        condition.replace(text, "github.event.changes." + field + " != ''"),
        env,
      ),
    );
  assert.ok(selected({ ...edit, TITLE: "", BODY: "changed" }));
  for (const override of [
    {},
    { BASE: "main" },
    { TITLE: "" },
    { ACTION: "synchronize" },
    { ACTION: "labeled" },
    { ACTION: "unlabeled" },
    { DRAFT: "true" },
    { EVENT: "push" },
    { EVENT: "merge_group" },
    { EVENT: "workflow_dispatch" },
    { REUSE: "false" },
    { CHANGES: "failure" },
  ]) {
    assert.equal(
      selected({
        ...edit,
        ...override,
      }),
      Object.keys(override).length === 0,
    );
  }
  for (const [id, job] of Object.entries(jobs)) {
    if (id === "changes" || id === "ci-gate") continue;
    assert.equal(
      selects(job.if!, {
        ...edit,
        SCOPE: "none",
        TIER: "merge",
        MAIN_JOBS: "false",
      }),
      false,
      id,
    );
  }
}, 1000);

test("main and dev compare through cancelled pushes only from a successful ancestor", () => {
  const cwd = mkdtempSync(join(tmpdir(), "green-base-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, {
      cwd,
      encoding: "utf8",
      timeout: 5000,
    }).trim();
  function commit(file: string, value: string) {
    writeFileSync(join(cwd, file), value);
    git("add", file);
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      value,
    );
    return git("rev-parse", "HEAD");
  }
  try {
    git("init", "-q");
    const green = commit("guard.ts", "initial");
    const cancelled = commit("notes.md", "docs");
    const docsTip = commit("notes.md", "updated docs");
    const changed = commit("guard.ts", "changed");
    const head = commit("notes.md", "more docs");
    function check(
      before: string,
      list: () => string,
      expected: string,
      guard: boolean,
      tip = head,
    ) {
      const verified = greenBase(before, cwd, list);
      assert.equal(verified, expected);
      const result = classifyChange(
        {
          EVENT: "push",
          BASE_SHA: verified || before,
          VERIFIED_BEFORE: verified,
          HEAD_SHA: tip,
          COMMENT_GUARD_PATHS: "guard.ts",
        },
        (base, end) => changedPaths(base, end, cwd),
      );
      assert.equal(result.comment_guard, guard);
    }
    check(changed, () => changed, changed, false);
    check(cancelled, () => green, green, false, docsTip);
    check(changed, () => green, green, true);
    check(
      changed,
      () => [head, "invalid", "f".repeat(40), changed].join("\n"),
      changed,
      false,
    );
    check(changed, () => head, "", true);
    check(
      changed,
      () => {
        throw new Error("API unavailable");
      },
      "",
      true,
    );
    for (const before of ["", "invalid", "0".repeat(40)])
      check(before, () => green, "", true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10_000);

test("text edits use only the base reuse script and dev requires policy key support", () => {
  const script = jobs.changes!.steps.find(
    (step) => step.id === "previous",
  )?.run;
  assert.ok(script);
  const cwd = mkdtempSync(join(tmpdir(), "forge-reuse-"));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  try {
    git("init", "-q");
    mkdirSync(join(cwd, "tools/ci"), { recursive: true });
    const path = join(cwd, "tools/ci/reuse-gate.ts");
    for (const [ref, source, expected] of [
      ["dev", "", ""],
      ["dev", 'console.log("reuse=true")', ""],
      ["dev", 'console.log("reuse=" + !process.env.POLICY_KEY)', "reuse=false"],
      ["main", 'console.log("reuse=false")', "reuse=false"],
    ] as const) {
      if (source) {
        writeFileSync(path, source);
        git("add", path);
      }
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.org",
        "commit",
        "--allow-empty",
        "-qm",
        "base",
      );
      const base = git("rev-parse", "HEAD");
      writeFileSync(path, 'console.log("reuse=true")');
      const temp = mkdtempSync(join(cwd, "run-"));
      const output = join(temp, "out");
      writeFileSync(output, "");
      if (ref === "dev")
        git("worktree", "add", "--detach", join(temp, "policy-base"), base);
      execFileSync("bash", ["-eo", "pipefail", "-c", script], {
        cwd,
        stdio: "pipe",
        env: {
          ...process.env,
          RUNNER_TEMP: temp,
          BASE_SHA: base,
          POLICY_KEY: "a".repeat(64),
          GITHUB_BASE_REF: ref,
          GITHUB_OUTPUT: output,
        },
      });
      assert.equal(readFileSync(output, "utf8").trim(), expected);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);

test("dev policy executes only the base revision and defaults to owner on errors or unknown results", () => {
  const step = jobs.changes!.steps.find((step) => step.id === "policy");
  assert.equal(
    step?.if,
    "github.event_name == 'pull_request' && github.base_ref == 'dev'",
  );
  assert.deepEqual(step.env, {
    DEV_WINDOWS:
      "${{ contains(github.event.pull_request.labels.*.name, 'ci:windows') }}",
    LABELS: "${{ toJSON(github.event.pull_request.labels.*.name) }}",
    BASE_SHA: "${{ github.event.pull_request.base.sha }}",
    HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
  });
  const script = step.run;
  assert.ok(script);
  const dir = mkdtempSync(join(tmpdir(), "forge-dev-"));
  const env = {
    ...process.env,
    HOME: dir,
    FORGE_HOME: dir,
    FORGE_DEVICE_ROOT: dir,
  };
  const git = (...args: string[]) =>
    execFileSync(gitExecutable(), args, {
      cwd: dir,
      env,
      encoding: "utf8",
    }).trim();
  try {
    git("init", "-q");
    mkdirSync(join(dir, "tools/ci"), { recursive: true });
    const path = join(dir, "tools/ci/pr-policy.ts");
    for (const [i, value] of [
      "clean",
      "flagged",
      "owner",
      "unknown",
      "failure",
      "legacy",
    ].entries()) {
      writeFileSync(
        path,
        value === "failure"
          ? "throw Error()"
          : value === "legacy"
            ? 'console.log(JSON.stringify({class:"clean"}))'
            : `console.log(JSON.stringify({class:process.env.FIXTURE_CLASS ?? "${value}",scope:"full",heavy:false}))`,
      );
      git("add", "tools/ci/pr-policy.ts");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.org",
        "commit",
        "-qm",
        value,
      );
      const base = git("rev-parse", "HEAD");
      writeFileSync(
        path,
        'console.log(JSON.stringify({class:"clean",edited:true}))',
      );
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.org",
        "commit",
        "-qam",
        "replace policy",
      );
      const labels = JSON.stringify(["ci:windows"]);
      const runPolicy = (sha: string, names: string, decision: string) => {
        const temp = mkdtempSync(join(dir, "run-"));
        const output = join(temp, "out");
        execFileSync("bash", ["-eo", "pipefail", "-c", script], {
          cwd: dir,
          env: {
            ...env,
            FIXTURE_CLASS: decision,
            LABELS: names,
            BASE_SHA: sha,
            HEAD_SHA: git("rev-parse", "HEAD"),
            RUNNER_TEMP: temp,
            GITHUB_OUTPUT: output,
          },
          stdio: "pipe",
        });
        const actual = readFileSync(output, "utf8").trim();
        const key = createHash("sha256")
          .update([sha, decision, names, ""].join("\n"))
          .digest("hex");
        assert.equal(
          actual,
          i < 3
            ? `key=${key}\npolicy=${decision}\nscope=full\nheavy=${decision === "owner"}`
            : "policy=owner\nscope=full\nheavy=true",
        );
        return actual.split("\n")[0];
      };
      const key = runPolicy(base, labels, value);
      if (value === "clean") {
        assert.equal(runPolicy(base, labels, value), key);
        assert.notEqual(runPolicy(base, "[]", value), key);
        assert.notEqual(runPolicy(base, labels, "flagged"), key);
        const other = git(
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=test@example.org",
          "commit-tree",
          base + "^{tree}",
          "-p",
          base,
          "-m",
          "alternate base",
        );
        assert.notEqual(runPolicy(other, labels, value), key);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

for (const [name, policy, paths, heavy, scope] of [
  ["docs", "clean", ["docs/a.md"], false, "docs"],
  ["mixed", "clean", ["docs/a.md", "src/version.ts"], false, "full"],
  ["ci:windows", "clean", ["docs/a.md"], true, "full"],
  ["flagged docs", "flagged", ["docs/a.md"], false, "full"],
  ["native", "flagged", ["native/client.rs"], true, "full"],
  ["windows adapter", "clean", ["src/adapters/windows/run.ts"], true, "full"],
  ["owner docs", "owner", ["docs/a.md"], true, "full"],
  ["unreadable", "clean", null, true, "full"],
] as const) {
  test(
    "dev change scope and gate: " + name,
    () => {
      const result = classifyChange(
        {
          EVENT: "pull_request",
          BASE_SHA: "a".repeat(40),
          HEAD_SHA: "b".repeat(40),
          COMMENT_GUARD_PATHS: "src/registration.ts",
          DEV_POLICY: policy,
          DEV_WINDOWS: String(name === "ci:windows"),
        },
        () => paths,
      );
      assert.equal(result.scope, scope);
      assert.deepEqual(
        [result.windows, result.native, result.packed],
        [heavy, heavy, heavy],
      );
      assert.ok("diff_scope" in result);
      const env = {
        BASE_REF: "dev",
        POLICY:
          "fallback_policy" in result
            ? (result.fallback_policy ?? policy)
            : policy,
        BASE_SCOPE: result.diff_scope,
        BASE_HEAVY: String(heavy),
        SCOPE: result.scope,
        DIFF_SCOPE: result.diff_scope,
        WINDOWS_CHANGED: String(result.windows),
        NATIVE_CHANGED: String(result.native),
        PACKED_CHANGED: String(result.packed),
        GUARD_CHANGED: String(result.comment_guard),
        CLOUD_CHANGED: String(result.cloud),
        TEAM_CHANGED: String(result.team),
      };
      const passed = heavy
        ? ready + " VERIFY_WINDOWS PACK VERIFY_PACKED_PR NATIVE"
        : scope === "docs"
          ? docs
          : docs + " VERIFY_PR";
      const guard = result.comment_guard ? " COMMENT_GUARD" : "";
      const gateResult = evaluateGate(passed + guard, env);
      assert.equal(gateResult.exit, 0, gateResult.log);
      if (scope === "full") {
        const invalid = evaluateGate(docs + guard, { ...env, SCOPE: "docs" });
        assert.equal(invalid.exit, 1);
        assert.match(invalid.log, /dev scope/);
      }
    },
    30_000,
  );
}

test("dev changes override Windows and pack selection without changing main", () => {
  const event = {
    EVENT: "pull_request",
    BASE_SHA: "a".repeat(40),
    HEAD_SHA: "b".repeat(40),
    COMMENT_GUARD_PATHS: "src/registration.ts",
  };
  const classify = (DEV_POLICY: string, path: string) =>
    classifyChange({ ...event, DEV_POLICY }, () => [path]);
  for (const policy of ["clean", "owner", "flagged"]) {
    for (const path of [
      "docs/guide.md",
      "src/registration.ts",
      ".github/actions/a.yml",
      "tools/release/a.ts",
      "tools/publish.ts",
      "native/client.rs",
      "src/adapters/windows/run.ts",
    ]) {
      const result = classify(policy, path);
      const heavy =
        policy === "owner" ||
        path.startsWith("native/") ||
        path.startsWith("src/adapters/windows/");
      assert.equal(
        result.scope,
        policy === "clean" && path === "docs/guide.md" ? "docs" : "full",
      );
      assert.deepEqual(
        [result.windows, result.packed, result.native],
        [heavy, heavy, heavy],
      );
    }
    const labeled = classifyChange(
      { ...event, DEV_POLICY: policy, DEV_WINDOWS: "true" },
      () => ["docs/a.md"],
    );
    assert.ok(labeled.windows && labeled.native && labeled.packed);
  }
  const devPush = classifyChange(
    {
      ...event,
      EVENT: "push",
      GITHUB_REF: "refs/heads/dev",
      VERIFIED_BEFORE: event.BASE_SHA,
    },
    () => ["src/registration.ts"],
  );
  assert.deepEqual(
    [devPush.windows, devPush.native, devPush.packed, devPush.comment_guard],
    [false, false, false, true],
  );
  const clean = classify("clean", "src/registration.ts");
  assert.deepEqual(
    classifyChange({ ...event, PROMOTION: "true" }, () => ["docs/a.md"]),
    classifyChange({ EVENT: "workflow_dispatch" }, () => null),
  );
  assert.deepEqual(
    classifyChange({ ...event, DEV_POLICY: "clean" }, () => null),
    {
      ...classifyChange(event, () => null),
      diff_scope: "full",
      fallback_policy: "owner",
    },
  );
  assert.equal(clean.comment_guard, true);
  assert.equal(classify("", "docs/guide.md").scope, "docs");
  assert.equal(classify("", "src/registration.ts").windows, true);
  assert.ok(
    workflow.env.COMMENT_GUARD_PATHS?.split(/\s+/).includes(
      "src/registration.ts",
    ),
  );
}, 1000);

test("full dispatch binds all required jobs and installer smoke to the dispatched commit", () => {
  assert.equal(workflow.env.CI_BUILD_SHA, "${{ github.sha }}");
  assert.equal(
    workflow.env.CI_HEAD,
    "${{ github.event.pull_request.head.sha || github.sha }}",
  );
  assert.deepEqual(
    [...gate.needs!].sort(),
    Object.keys(jobs)
      .filter((id) => id !== "ci-gate")
      .sort(),
  );
  const packed = jobs["verify-packed"]!.steps.find(
    (step) => step.name === "Pack smoke",
  );
  assert.equal(packed?.if, "matrix.suite != 'tests'");
  assert.match(packed?.run ?? "", /^bun run test:pack /);
  assert.equal(
    packageJson.scripts["test:pack"],
    "node tools/pack-smoke/run.ts",
  );
  assert.match(
    readFileSync(
      new URL("../../tools/pack-smoke/run.ts", import.meta.url),
      "utf8",
    ),
    /installPacked\(/,
  );
  assert.ok(
    jobs["native-packages"]!.steps.some(
      (step) =>
        step.run?.includes("install-native-proof.ts") &&
        step.if === "matrix.key != 'darwin-x64'",
    ),
  );
  const devResult = evaluateGate(`${pushJobs} ${nonMacPackageJobs}`, {
    ...full,
    REF: "refs/heads/dev",
    MAC_ENABLED: "false",
  });
  assert.equal(devResult.exit, 0, devResult.log);
  assert.match(devResult.log, /darwin-arm64/);
  assert.match(devResult.log, /darwin-x64/);
}, 1000);

test("at most three macOS jobs can run at the same time in any CI run", () => {
  const macEntries = Object.entries(jobs).flatMap(([id, job]) => {
    const matrix = job.strategy?.matrix as
      { include?: Record<string, string>[]; os?: string[] } | undefined;
    const rows = matrix?.include ?? matrix?.os?.map((os) => ({ os })) ?? [{}];
    const macCount = rows.filter((row) => {
      const runner =
        job["runs-on"] === "${{ matrix.os }}"
          ? row.os
          : job["runs-on"] === "${{ matrix.runner }}"
            ? row.runner
            : job["runs-on"];
      return runner === "macos-latest";
    }).length;
    return macCount > 0 ? [{ id, job, macCount }] : [];
  });
  const macIds = new Set(macEntries.map((entry) => entry.id));
  for (const [label, env, expectedPeak] of [
    ["nightly Mac run", nightly, 3],
    ["package run", packageRun, 2],
    ["main full run", { ...full, REF: "refs/heads/main" }, 3],
    [
      "dev full run",
      { ...full, REF: "refs/heads/dev", MAC_ENABLED: "false" },
      0,
    ],
  ] as const) {
    const active = macEntries.filter((entry) =>
      selects(entry.job.if ?? "", {
        ...fixture,
        ...env,
        CHANGES: "success",
        PACK: "success",
      }),
    );
    const wave = new Map<string, number>();
    const waveOf = (id: string): number => {
      const cached = wave.get(id);
      if (cached !== undefined) return cached;
      const entry = macEntries.find((item) => item.id === id)!;
      const deps = [entry.job.needs ?? []]
        .flat()
        .filter((dep) => macIds.has(dep));
      const level = deps.length === 0 ? 0 : Math.max(...deps.map(waveOf)) + 1;
      wave.set(id, level);
      return level;
    };
    const byWave = new Map<number, number>();
    for (const entry of active) {
      const level = waveOf(entry.id);
      byWave.set(level, (byWave.get(level) ?? 0) + entry.macCount);
    }
    const peak = Math.max(0, ...byWave.values());
    assert.equal(peak, expectedPeak, label);
    assert.ok(peak <= 3, `${label}: peak ${peak} exceeds 3`);
  }
  for (const id of [
    "native-macos",
    "native-packages-macos",
    "verify-packed-macos",
  ]) {
    assert.match(jobs[id]?.if ?? "", /^!cancelled\(\) && /);
  }
}, 1_000);
