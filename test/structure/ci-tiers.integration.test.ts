import assert from "node:assert/strict";
import { setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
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
import { repoRoot } from "./lib/repo.ts";

setDefaultTimeout(1_000);

type Step = {
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  id?: string;
  uses?: string;
  with?: {
    ref?: string;
    name?: string;
    path?: string;
    repository?: string;
    "sparse-checkout"?: string;
    "artifact-ids"?: string;
    "if-no-files-found"?: string;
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

test("Hub Windows ACL proof runs both PowerShell reference files in required steps", () => {
  const proof = jobs["hub-windows-acl"]!;
  assert.equal(proof["runs-on"], "windows-latest");
  assert.equal(proof["timeout-minutes"], 8);
  assert.equal(proof.needs, "changes");
  assert.equal(
    proof.if,
    `needs.changes.outputs.windows_acl == 'true' && ${outsideQuick}`,
  );
  assert.equal(proof["continue-on-error"], undefined);
  assert.equal(
    proof.defaults?.run?.shell ?? workflow.defaults?.run?.shell,
    "bash",
  );
  const native = proof.steps.findIndex(
    (step) => step.name === "Compare the same-handle Windows ACL reader",
  );
  const upload = proof.steps.find(
    (step) =>
      step.uses?.startsWith("actions/upload-artifact@") &&
      step.with?.name === "hub-acl-proof",
  );
  assert.equal(upload?.if, "always()");
  const artifactPaths = upload?.with?.path?.trim().split("\n");
  for (const [name, file, log] of [
    [
      "Compare portable ACL predicates with PowerShell",
      "windows-security.test.ts",
      "reference-predicates.log",
    ],
    [
      "Compare portable ACL byte cases with PowerShell",
      "windows-security-malformed.test.ts",
      "reference-malformed.log",
    ],
  ] as const) {
    const matches = proof.steps.filter((step) => step.run?.includes(file));
    const [step] = matches;
    assert.deepEqual(matches, [
      {
        name,
        run: `bun test hub/test/core/${file} 2>&1 | tee "$RUNNER_TEMP/hub-acl-proof/${log}"`,
      },
    ]);
    assert.ok(step && proof.steps.indexOf(step) < native);
    assert.ok(
      artifactPaths?.includes(`\${{ runner.temp }}/hub-acl-proof/${log}`),
    );
  }
  assert.ok(gate.needs?.includes("hub-windows-acl"));
  assert.equal(
    gateStep.env?.HUB_WINDOWS_ACL,
    "${{ needs.hub-windows-acl.result }}",
  );
}, 1_000);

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
  assert.equal(
    jobs.changes?.outputs?.tier,
    "${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && (github.event.pull_request.draft && 'quick' || 'merge') || 'full' }}",
  );
  assert.equal(gateStep.env?.EVENT, "${{ github.event_name }}");
  assert.equal(gateStep.env?.DRAFT, "${{ github.event.pull_request.draft }}");
  assert.equal(gateStep.env?.TIER, "${{ needs.changes.outputs.tier }}");
}, 1_000);

test("Changes preserves the diff, outputs and setup steps", () => {
  const changes = jobs.changes!;
  assert.deepEqual(changes.outputs, {
    scope: "${{ steps.diff.outputs.scope }}",
    windows: "${{ steps.diff.outputs.windows }}",
    windows_acl: "${{ steps.diff.outputs.windows_acl }}",
    comment_guard: "${{ steps.diff.outputs.comment_guard }}",
    cloud: "${{ steps.diff.outputs.cloud }}",
    hub: "${{ steps.diff.outputs.hub }}",
    team: "${{ steps.diff.outputs.team }}",
    main_jobs:
      "${{ (github.event_name == 'push' || github.event_name == 'schedule' || steps.main-jobs.outputs.selected == 'true') && 'true' || 'false' }}",
    source_manifest: "${{ steps.upload-source-manifest.outputs.artifact-id }}",
    started: "${{ steps.start.outputs.at }}",
    tier: "${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && (github.event.pull_request.draft && 'quick' || 'merge') || 'full' }}",
  });
  assert.deepEqual(
    changes.steps.map((step) => step.id ?? step.uses?.split("@")[0]),
    [
      "start",
      "actions/checkout",
      "oven-sh/setup-bun",
      "diff",
      "main-jobs",
      "manifest-cache",
      "source-manifest",
      "upload-source-manifest",
    ],
  );
  assert.deepEqual(changes.steps[1]?.with, { "fetch-depth": 0 });
  assert.equal(
    changes.steps[3]?.run?.trim(),
    'bun tools/ci/change-scope.ts | tee -a "$GITHUB_OUTPUT"',
  );
}, 1_000);

const select = jobs.changes?.steps.find((step) => step.id === "main-jobs");
function mainJobPathspecs(): string[] {
  const pathspecs = select?.run?.match(
    /paths=\$\(git diff --name-only HEAD\^1 HEAD -- ([\s\S]*?)\)\n/,
  );
  assert.ok(pathspecs);
  return pathspecs[1]!.replace(/['\\]/g, "").trim().split(/\s+/);
}

test("main jobs can be selected on a ready PR by label or tested paths", () => {
  assert.equal(
    select?.if,
    "github.event_name == 'pull_request' && !github.event.pull_request.draft",
  );
  assert.equal(
    select?.env?.LABELED,
    "${{ contains(github.event.pull_request.labels.*.name, 'ci:main-jobs') }}",
  );
  assert.deepEqual(mainJobPathspecs(), [
    ".github/workflows/ci.yml",
    ".github/actions",
    "tools",
    "test/node-fixtures",
    "test/tools/pack-smoke",
    ":(glob)**/packed.integration.test.ts",
    ":(glob)test/**/*.integration.test.ts",
    ":(glob)hub/test/**/*.integration.test.ts",
    "package.json",
    "bun.lock",
    "bunfig.toml",
    ":(glob)tsconfig*.json",
    "hub/tsconfig.json",
  ]);
  assert.equal(
    gateStep.env?.MAIN_JOBS,
    "${{ needs.changes.outputs.main_jobs }}",
  );
}, 1_000);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
}

function assertScriptPathsSelected(
  scripts: Record<string, string>,
  tracked: ReadonlySet<string>,
  selected: ReadonlySet<string>,
): void {
  const pathPattern =
    /(?<![\w./@*?{}\\-])(?:\.\/)?(?:[\w.-]+\/)*[\w.][\w.-]*\.(?:m?ts|[cm]?js|json|toml)(?![\w./@*?{}\\-])/g;
  const uncovered: string[] = [];
  for (const [name, command] of Object.entries(scripts)) {
    for (const [reference] of command.matchAll(pathPattern)) {
      const path = posix.normalize(reference);
      if (!tracked.has(path))
        uncovered.push(`scripts.${name}: ${path} is untracked`);
      else if (!selected.has(path))
        uncovered.push(`scripts.${name}: ${path} is outside the selector`);
    }
  }
  assert.equal(uncovered.length, 0, uncovered.join("\n"));
}

test("main job paths cover tracked files referenced by all root scripts", () => {
  const tracked = new Set(git(repoRoot, "ls-files", "-z").split("\0"));
  const selected = new Set(
    git(repoRoot, "ls-files", "-z", "--", ...mainJobPathspecs()).split("\0"),
  );
  assertScriptPathsSelected(packageJson.scripts, tracked, selected);
}, 10_000);

test("script path coverage rejects an uncovered path and an untracked quoted import", () => {
  const scripts = {
    build: "npm --silent run x",
    x: "bun scripts/new-build.ts",
    inline: `bun -e 'await import("./tools/missing.mjs")'`,
  };
  const tracked = new Set(["scripts/new-build.ts"]);
  assert.throws(
    () => assertScriptPathsSelected(scripts, tracked, new Set()),
    /scripts\.x: scripts\/new-build\.ts is outside the selector\nscripts\.inline: tools\/missing\.mjs is untracked/,
  );
});

test("an unlabeled PR selects main jobs for a build tool change but skips them for docs", () => {
  const run = select?.run;
  assert.ok(run);
  const cwd = mkdtempSync(join(tmpdir(), "forge-main-jobs-"));
  const output = join(cwd, "output");
  const commit = (...args: string[]) =>
    git(cwd, "commit", "-qm", "fixture", ...args);
  const shellArgs = ["--noprofile", "--norc", "-eo", "pipefail", "-c", run];
  try {
    git(cwd, "init", "-q");
    git(cwd, "config", "user.name", "Fixture");
    git(cwd, "config", "user.email", "fixture@example.com");
    commit("--allow-empty");
    mkdirSync(join(cwd, "docs"));
    mkdirSync(join(cwd, "tools"));
    for (const [path, expected] of [
      ["docs/guide.md", ""],
      ["tools/bundle-yaml.ts", "selected=true\n"],
      ["tools/git-executable.ts", "selected=true\n"],
    ] as const) {
      writeFileSync(join(cwd, path), "fixture\n");
      git(cwd, "add", "--", path);
      commit();
      writeFileSync(output, "");
      execFileSync("bash", shellArgs, {
        cwd,
        env: { ...process.env, LABELED: "false", GITHUB_OUTPUT: output },
        timeout: 5_000,
        windowsHide: true,
      });
      assert.equal(readFileSync(output, "utf8"), expected, path);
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

test("Structure checks merges from main on pull requests after the Quick checks", () => {
  const steps = jobs.structure!.steps;
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  assert.deepEqual(checkout?.with, {
    ref: "${{ env.CI_HEAD }}",
    "fetch-depth": 0,
  });
  const quick = steps.findIndex(
    (step) => step.name === "Quick lint, format and typecheck",
  );
  assert.ok(quick >= 0, "Quick checks must precede the merge check");
  const mergeCheck = steps[quick + 1];
  assert.deepEqual(
    mergeCheck,
    {
      name: "Check merges from main",
      if: "${{ !cancelled() && github.event_name == 'pull_request' }}",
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
    "Missing pull-request merge check after Quick",
  );
  assert.ok(mergeCheck?.run);
  assert.match(mergeCheck.run, /"refs\/remotes\/origin\/\$BASE_REF"/);
  assert.doesNotMatch(
    mergeCheck.run,
    /^\s*bun\s+(?:\.\/)?tools\/ci\/merge-from-main\.ts(?:\s|$)/m,
  );
  assert.equal(steps[quick + 2]?.if, "always()");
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
    "fetch-depth": "${{ github.event_name == 'schedule' && 2 || 1 }}",
  });
  const base = steps.find((step) => step.id === "speed-base-checkout");
  const scheduledBase = steps[steps.indexOf(base!) - 1];
  assert.equal(scheduledBase?.id, "speed-schedule-base");
  assert.equal(scheduledBase?.if, "github.event_name == 'schedule'");
  assert.equal(
    scheduledBase?.run?.trim(),
    [
      "base=$(git rev-parse --verify HEAD^1)",
      'echo "sha=$base" >> "$GITHUB_OUTPUT"',
    ].join("\n"),
  );
  assert.equal(
    base?.with?.ref,
    "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before || steps.speed-schedule-base.outputs.sha }}",
  );
}, 1_000);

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
    "verify-node26",
  ]) {
    const step = checkout(id);
    assert.ok(step, `${id} checkout must exist`);
    assert.equal(step.with?.ref ?? "${{ github.sha }}", "${{ github.sha }}");
  }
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
    windows_acl: "ACL_CHANGED",
    comment_guard: "GUARD_CHANGED",
    cloud: "CLOUD_CHANGED",
    hub: "HUB_CHANGED",
    team: "TEAM_CHANGED",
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
    for (const subsystem of ["Cloud", "Hub"]) {
      const install = job.steps.find(
        (step) => step.name === `Install ${subsystem} dependencies`,
      );
      const predicate =
        id === "verify"
          ? `matrix.suite != 'pack' && needs.changes.outputs.${subsystem.toLowerCase()} == 'true'`
          : `needs.changes.outputs.${subsystem.toLowerCase()} == 'true'`;
      assert.equal(install?.if, predicate);
    }
  }
  assert.equal(
    jobs.verify?.steps.find((step) => step.name === "Build hub")?.if,
    "matrix.suite != 'pack' && needs.changes.outputs.hub == 'true'",
  );
  assert.equal(
    jobs.speed?.steps.find((step) => step.name === "Build Team")?.if,
    "needs.changes.outputs.team == 'true'",
  );
}, 1_000);

test("Quick runs structure, lint, format and typecheck", () => {
  const structure = jobs.structure!;
  assert.equal(structure.needs, "changes");
  assert.equal(structure.if, undefined);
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

test("Heavy jobs wait for Changes and skip Quick", () => {
  for (const [id, predicate] of Object.entries({
    "pr-title": "github.event_name == 'pull_request'",
    static: undefined,
    pack: `(${fullScope} || ${mainJobsSelected})`,
    speed: fullScope,
    "comment-guard": "needs.changes.outputs.comment_guard == 'true'",
    "hub-windows-acl": "needs.changes.outputs.windows_acl == 'true'",
    verify: fullScope,
    "verify-pr": `github.event_name == 'pull_request' && ${fullScope}`,
    "verify-windows": `${fullScope} && needs.changes.outputs.windows == 'true'`,
  })) {
    assert.deepEqual(
      jobs[id]?.needs,
      id === "verify" ? ["changes", "pack"] : "changes",
      id,
    );
    assert.equal(
      jobs[id]?.if,
      [predicate, outsideQuick].filter(Boolean).join(" && "),
      id,
    );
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

test("additive PR verification transfers one manifest to both Linux shards without Pack", () => {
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
  assert.deepEqual(
    preview.strategy?.matrix.include,
    ["1/2", "2/2"].map((shard) => ({
      os: "ubuntu-latest",
      node: "24",
      suite: "tests",
      shard,
    })),
  );
  assert.deepEqual(preview.steps, jobs.verify!.steps);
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

test("CI pins the exact verification matrices and their event policy", () => {
  assert.deepEqual(workflow.on.push, { branches: ["main"] });
  assert.deepEqual(jobs.verify?.strategy?.matrix, {
    include: [
      { os: "ubuntu-latest", node: "24", suite: "all", shard: "1/2" },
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
      { os: "ubuntu-latest", node: "26", suite: "all", shard: "1/2" },
      { os: "ubuntu-latest", node: "26", suite: "tests", shard: "2/2" },
      { os: "macos-latest", node: "24", suite: "all", shard: "1/3" },
      { os: "macos-latest", node: "24", suite: "tests", shard: "2/3" },
      { os: "macos-latest", node: "24", suite: "tests", shard: "3/3" },
      { os: "windows-latest", node: "24", suite: "pack" },
    ],
  });
  assert.deepEqual(jobs["verify-node26"]?.strategy?.matrix, {
    include: [
      { os: "windows-latest", node: "26", suite: "tests", shard: "1/3" },
      { os: "windows-latest", node: "26", suite: "tests", shard: "2/3" },
      { os: "windows-latest", node: "26", suite: "tests", shard: "3/3" },
      { os: "windows-latest", node: "26", suite: "pack" },
      { os: "macos-latest", node: "26", suite: "pack" },
    ],
  });
  assert.deepEqual(jobs.speed?.strategy?.matrix, { os: ["ubuntu-latest"] });
  assert.deepEqual(jobs["speed-windows"]?.strategy?.matrix, {
    os: ["windows-latest"],
  });
  for (const [id, needs] of [
    ["verify-main", ["changes", "pack"]],
    ["verify-node26", ["changes", "pack"]],
    ["speed-windows", "changes"],
  ] as const) {
    assert.equal(jobs[id]?.if, mainJobsSelected, id);
    assert.deepEqual(jobs[id]?.needs, needs, id);
    const key = id.toUpperCase().replace("-", "_");
    assert.equal(gateStep.env?.[key], `\${{ needs.${id}.result }}`);
  }
}, 1_000);

const draftMessage =
  "Draft PR: the quick tier ran. Mark the PR ready for review to run the merge tier.";
const resultKeys =
  "CHANGES PR_TITLE STRUCTURE STATIC PACK SPEED SPEED_WINDOWS VERIFY VERIFY_PR VERIFY_WINDOWS VERIFY_MAIN VERIFY_NODE26 COMMENT_GUARD HUB_WINDOWS_ACL";
const subsystemFlags = [
  "CLOUD_CHANGED",
  "HUB_CHANGED",
  "TEAM_CHANGED",
] as const;
const skippedSubsystems = {
  CLOUD_CHANGED: "false",
  HUB_CHANGED: "false",
  TEAM_CHANGED: "false",
};
const fixture = {
  EVENT: "pull_request",
  DRAFT: "false",
  TIER: "merge",
  SCOPE: "full",
  MAIN_JOBS: "false",
  WINDOWS_CHANGED: "false",
  ACL_CHANGED: "false",
  GUARD_CHANGED: "false",
  CLOUD_CHANGED: "true",
  HUB_CHANGED: "true",
  TEAM_CHANGED: "true",
  STARTED: "",
};
const docs = "CHANGES PR_TITLE STRUCTURE STATIC";
const ready = `${docs} PACK SPEED VERIFY VERIFY_PR`;
const draft = { DRAFT: "true", TIER: "quick" };
const windows = { WINDOWS_CHANGED: "true" };
const acl = { ...windows, ACL_CHANGED: "true" };
const comment = { ...windows, GUARD_CHANGED: "true" };
const allRisks = { ...acl, GUARD_CHANGED: "true" };
const full = { ...allRisks, DRAFT: "", TIER: "full", MAIN_JOBS: "true" };
const mainJobs = "SPEED_WINDOWS VERIFY_MAIN VERIFY_NODE26";
const fullJobs =
  "CHANGES STRUCTURE STATIC PACK SPEED SPEED_WINDOWS VERIFY VERIFY_WINDOWS VERIFY_MAIN VERIFY_NODE26 COMMENT_GUARD HUB_WINDOWS_ACL";
const mergeGroup = { EVENT: "merge_group", DRAFT: "" };
const mergeJobs = "CHANGES STRUCTURE STATIC PACK SPEED VERIFY";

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
          ...fixture,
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

const expectedJobs: [string, string, Record<string, string>][] = [
  [
    "draft docs PR",
    "CHANGES STRUCTURE",
    { ...draft, ...skippedSubsystems, SCOPE: "docs" },
  ],
  ["draft Windows-risk PR", "CHANGES STRUCTURE", { ...draft, ...allRisks }],
  ["ready docs PR", docs, { ...skippedSubsystems, SCOPE: "docs" }],
  ["ready code PR", ready, {}],
  [
    "ready docs PR with main jobs",
    `${docs} PACK ${mainJobs}`,
    { ...skippedSubsystems, SCOPE: "docs", MAIN_JOBS: "true" },
  ],
  [
    "ready code PR with main jobs",
    `${ready} ${mainJobs}`,
    { MAIN_JOBS: "true" },
  ],
  ["Windows-risk PR", `${ready} VERIFY_WINDOWS`, windows],
  ["ACL-risk PR", `${ready} VERIFY_WINDOWS HUB_WINDOWS_ACL`, acl],
  ["comment-risk PR", `${ready} VERIFY_WINDOWS COMMENT_GUARD`, comment],
  [
    "PR with both Windows proofs",
    `${ready} VERIFY_WINDOWS HUB_WINDOWS_ACL COMMENT_GUARD`,
    allRisks,
  ],
  ["merge group", mergeJobs, mergeGroup],
  [
    "Windows-risk merge group",
    `${mergeJobs} VERIFY_WINDOWS`,
    { ...mergeGroup, ...windows },
  ],
  [
    "merge group with both Windows proofs",
    `${mergeJobs} VERIFY_WINDOWS HUB_WINDOWS_ACL COMMENT_GUARD`,
    { ...mergeGroup, ...allRisks },
  ],
  ["main push", fullJobs, { ...full, EVENT: "push" }],
  ["nightly", fullJobs, { ...full, EVENT: "schedule" }],
];
for (const [event, passed, env] of expectedJobs) {
  test(`${event} CI Gate follows the expected policy`, () => {
    const result = evaluateGate(passed, env);
    if (env.DRAFT === "true") {
      assert.equal(result.log.trim(), `::error::${draftMessage}`);
      assert.equal(result.summary, draftMessage);
      assert.equal(result.exit, 1, result.log);
    } else {
      assert.equal(result.exit, 0, result.log);
    }
  }, 10_000);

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
    }, 10_000);
  }
}

const failures: [Record<string, string>, string][] = [
  [{ TIER: "" }, "unexpected CI tier"],
  [{ TIER: "other" }, "unexpected CI tier"],
  [{ TIER: "quick" }, "unexpected CI tier"],
  [{ DRAFT: "" }, "unexpected CI tier"],
  [{ MAIN_JOBS: "" }, "unexpected main job selection"],
  [{ ...draft, MAIN_JOBS: "true" }, "unexpected main job selection"],
  [{ ...mergeGroup, MAIN_JOBS: "true" }, "unexpected main job selection"],
  [
    { ...full, EVENT: "push", MAIN_JOBS: "false" },
    "unexpected main job selection",
  ],
  [{ ...full, EVENT: "workflow_dispatch" }, "unexpected CI tier"],
  [{ ...mergeGroup, TIER: "full" }, "unexpected CI tier"],
  [{ ...mergeGroup, DRAFT: "false" }, "unexpected CI tier"],
  [{ ...mergeGroup, SCOPE: "docs" }, "unexpected scope"],
  [{ SCOPE: "other" }, "unexpected scope"],
  [{ ...full, EVENT: "schedule", SCOPE: "docs" }, "unexpected scope"],
  [{ ...full, EVENT: "push", SCOPE: "docs" }, "unexpected scope"],
  [
    { ...full, EVENT: "schedule", WINDOWS_CHANGED: "false" },
    "full tier selections",
  ],
];
for (const [overrides, diagnostic] of failures) {
  test(`CI Gate rejects ${JSON.stringify(overrides)}`, () => {
    const result = evaluateGate(ready, overrides);
    assert.ok(result.log.includes(diagnostic), result.log || diagnostic);
    assert.equal(result.exit, 1, result.log);
  }, 10_000);
}

for (const event of ["push", "schedule"]) {
  for (const flag of subsystemFlags) {
    test(`${event} CI Gate rejects missing or false ${flag}`, () => {
      for (const value of [undefined, "false"]) {
        const result = evaluateGate(fullJobs, {
          ...full,
          EVENT: event,
          [flag]: value,
        });
        assert.match(result.log, /full tier subsystem selections finished as/);
        assert.equal(result.exit, 1, result.log);
      }
    }, 10_000);
  }
}

test("CI Gate accepts skipped subsystems for a packaged documentation PR", () => {
  const result = evaluateGate(ready, skippedSubsystems);
  assert.equal(result.exit, 0, result.log);
}, 10_000);

for (const flag of ["WINDOWS_CHANGED", "ACL_CHANGED", "GUARD_CHANGED"]) {
  test(`CI Gate rejects a malformed ${flag}`, () => {
    for (const [, passed, env] of expectedJobs) {
      for (const value of ["", "False", "0"]) {
        const result = evaluateGate(passed, { ...env, [flag]: value });
        assert.match(
          result.log,
          new RegExp(`unexpected selection for ${flag}`),
        );
        assert.equal(result.exit, 1, result.log);
      }
    }
  }, 10_000);
}
