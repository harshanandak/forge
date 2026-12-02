import assert from "node:assert/strict";
import { setDefaultTimeout, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { parse } from "yaml";

setDefaultTimeout(1_000);

type Step = {
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  id?: string;
  uses?: string;
  with?: { ref?: string; name?: string; path?: string; repository?: string };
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
const fullEvent =
  "github.event_name == 'push' || github.event_name == 'schedule'";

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
  assert.equal(proof.if, undefined);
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
    "ready_for_review",
    "converted_to_draft",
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
    comment_guard: "${{ steps.diff.outputs.comment_guard }}",
    started: "${{ steps.start.outputs.at }}",
    tier: "${{ (github.event_name == 'pull_request' || github.event_name == 'merge_group') && (github.event.pull_request.draft && 'quick' || 'merge') || 'full' }}",
  });
  assert.deepEqual(
    changes.steps.map((step) => step.id ?? step.uses?.split("@")[0]),
    ["start", "actions/checkout", "oven-sh/setup-bun", "diff"],
  );
  assert.deepEqual(changes.steps[1]?.with, { "fetch-depth": 0 });
  assert.equal(
    changes.steps[3]?.run?.trim(),
    'bun tools/ci/change-scope.ts | tee -a "$GITHUB_OUTPUT"',
  );
}, 1_000);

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
    jobs[id]!.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout("pack")?.with?.ref, "${{ env.CI_BUILD_SHA }}");
  for (const id of ["verify", "verify-main", "verify-node26"]) {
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
    assert.equal(cache.if, undefined, `${id} must cache on every runner`);
  }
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
  assert.deepEqual(quick?.run?.trim().split("\n"), [
    "bun run lint",
    "bun run fmt --check",
    "bun run check",
  ]);
}, 1_000);

test("Heavy jobs wait for Changes and skip Quick", () => {
  const guard =
    "(github.event_name != 'pull_request' || needs.changes.outputs.comment_guard == 'true')";
  for (const [id, predicate] of Object.entries({
    "pr-title": "github.event_name == 'pull_request'",
    static: undefined,
    pack: fullScope,
    speed: fullScope,
    "comment-guard": guard,
    verify: fullScope,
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

test("CI pins the exact verification matrices and their event policy", () => {
  assert.deepEqual(workflow.on.push, { branches: ["main"] });
  assert.deepEqual(
    jobs.verify?.strategy?.matrix,
    {
      include: [
        { os: "ubuntu-latest", node: "24", suite: "all", shard: "1/2" },
        { os: "ubuntu-latest", node: "24", suite: "tests", shard: "2/2" },
        { os: "windows-latest", node: "24", suite: "tests", shard: "1/4" },
        { os: "windows-latest", node: "24", suite: "tests", shard: "2/4" },
        { os: "windows-latest", node: "24", suite: "tests", shard: "3/4" },
        { os: "windows-latest", node: "24", suite: "tests", shard: "4/4" },
      ],
    },
    "Verify on a ready PR must contain only Ubuntu and Windows Node 24 shards",
  );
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
  assert.equal(jobs["verify-node26"]?.if, fullEvent);
  assert.equal(jobs["verify-node26"]?.needs, "pack");
  for (const [id, needs, predicate] of [
    [
      "verify-main",
      ["changes", "pack"],
      `${fullEvent} || (github.event_name == 'pull_request' && ${fullScope} && ${outsideQuick})`,
    ],
    ["speed-windows", "changes", fullEvent],
  ] as const) {
    assert.equal(jobs[id]?.if, predicate, id);
    assert.deepEqual(jobs[id]?.needs, needs, id);
    const key = id.toUpperCase().replace("-", "_");
    assert.equal(gateStep.env?.[key], `\${{ needs.${id}.result }}`);
  }
}, 1_000);

const draftMessage =
  "Draft PR: the quick tier ran. Mark the PR ready for review to run the merge tier.";
const windowsProof = "HUB_WINDOWS_ACL";
const resultKeys = `CHANGES PR_TITLE STRUCTURE STATIC PACK SPEED SPEED_WINDOWS VERIFY VERIFY_MAIN VERIFY_NODE26 COMMENT_GUARD ${windowsProof}`;
const fixture = {
  EVENT: "pull_request",
  DRAFT: "false",
  TIER: "merge",
  SCOPE: "full",
  GUARD_CHANGED: "true",
  STARTED: "",
};
const readyFull = `CHANGES PR_TITLE STRUCTURE STATIC PACK SPEED VERIFY VERIFY_MAIN ${windowsProof}`;
const readyDocs = `CHANGES PR_TITLE STRUCTURE STATIC ${windowsProof}`;
const ready = `${readyFull} COMMENT_GUARD`;
const draft = { DRAFT: "true", TIER: "quick" };
const full = { DRAFT: "", TIER: "full" };
const push = `CHANGES STRUCTURE STATIC PACK SPEED SPEED_WINDOWS VERIFY VERIFY_MAIN VERIFY_NODE26 COMMENT_GUARD ${windowsProof}`;
const mergeGroup = { EVENT: "merge_group", DRAFT: "", GUARD_CHANGED: "false" };
const mergeGroupFull = `CHANGES STRUCTURE STATIC PACK SPEED VERIFY COMMENT_GUARD ${windowsProof}`;

function evaluateGate(passedJobs: string, overrides: Record<string, string>) {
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

test("merge group CI Gate passes when all required jobs succeed", () => {
  const result = evaluateGate(mergeGroupFull, mergeGroup);
  assert.equal(result.exit, 0, result.log);
}, 10_000);

for (const scope of ["docs", "full"]) {
  test(`draft ${scope} CI Gate gives the ready message`, () => {
    const env = { ...draft, SCOPE: scope };
    const result = evaluateGate(`CHANGES STRUCTURE ${windowsProof}`, env);
    assert.equal(result.log.trim(), `::error::${draftMessage}`);
    assert.equal(result.summary, draftMessage);
    assert.equal(result.exit, 1, result.log);
  }, 10_000);

  for (const guard of ["true", "false"]) {
    test(`ready ${scope} CI Gate passes with guard=${guard}`, () => {
      const required = scope === "docs" ? readyDocs : readyFull;
      const passed = guard === "true" ? `${required} COMMENT_GUARD` : required;
      const env = { SCOPE: scope, GUARD_CHANGED: guard };
      const result = evaluateGate(passed, env);
      assert.equal(result.exit, 0, result.log);
    }, 10_000);
  }
}

for (const [event, passed] of Object.entries({
  push,
  schedule: push,
})) {
  test(`${event} CI Gate passes with the full tier`, () => {
    const result = evaluateGate(passed, { ...full, EVENT: event });
    assert.equal(result.exit, 0, result.log);
  }, 10_000);
}

const expectedJobs: [string, string, Record<string, string>][] = [
  ["draft PR", `CHANGES STRUCTURE ${windowsProof}`, draft],
  ["ready code PR", ready, {}],
  ["ready code PR without admission", readyFull, { GUARD_CHANGED: "false" }],
  [
    "docs-only PR with admission",
    `${readyDocs} COMMENT_GUARD`,
    { SCOPE: "docs" },
  ],
  ["docs-only PR", readyDocs, { SCOPE: "docs", GUARD_CHANGED: "false" }],
  ["push to main", push, { ...full, EVENT: "push" }],
  ["schedule", push, { ...full, EVENT: "schedule" }],
  ["merge group code", mergeGroupFull, mergeGroup],
];
for (const [event, passed, env] of expectedJobs) {
  const required = passed.split(" ");
  for (const key of required) {
    const name = key.toLowerCase().replaceAll("_", "-");
    test(`${event} CI Gate requires success from ${name}`, () => {
      for (const outcome of ["skipped", "", "failure", "cancelled"]) {
        const result = evaluateGate(passed, { ...env, [key]: outcome });
        const diagnostic = `${name} finished as '${outcome}', expected 'success'`;
        assert.ok(result.log.includes(diagnostic), diagnostic);
        assert.equal(result.exit, 1, result.log);
      }
    }, 10_000);
  }
  for (const key of resultKeys
    .split(" ")
    .filter((job) => !required.includes(job))) {
    const name = key.toLowerCase().replaceAll("_", "-");
    test(`${event} CI Gate refuses unexpected success from ${name}`, () => {
      const result = evaluateGate(passed, { ...env, [key]: "success" });
      const diagnostic = `${name} finished as 'success', expected 'skipped'`;
      assert.ok(result.log.includes(diagnostic), diagnostic);
      assert.equal(result.exit, 1, result.log);
    }, 10_000);
  }
}

const tierError = "unexpected CI tier";
const failures: [string, Record<string, string>, string][] = [
  ["draft with merge jobs", draft, draftMessage],
  ["blank tier", { TIER: "" }, tierError],
  ["unknown tier", { TIER: "other" }, tierError],
  ["ready payload selecting Quick", { TIER: "quick" }, tierError],
  ["unknown event", { ...full, EVENT: "workflow_dispatch" }, tierError],
  ["merge group with full tier", { ...mergeGroup, TIER: "full" }, tierError],
  [
    "merge group with false draft flag",
    { ...mergeGroup, DRAFT: "false" },
    tierError,
  ],
  [
    "merge group with docs scope",
    { ...mergeGroup, SCOPE: "docs" },
    "unexpected scope",
  ],
  ["unknown scope", { SCOPE: "other" }, "unexpected scope"],
  [
    "schedule docs",
    { ...full, EVENT: "schedule", SCOPE: "docs" },
    "unexpected scope",
  ],
  ["push docs", { ...full, EVENT: "push", SCOPE: "docs" }, "unexpected scope"],
  [
    "malformed guard selection",
    { GUARD_CHANGED: "False" },
    "unexpected comment guard selection",
  ],
  [
    "skipped Changes",
    { CHANGES: "skipped" },
    "changes finished as 'skipped', expected 'success'",
  ],
];
test("CI Gate fails if Quick skips", () => {
  const result = evaluateGate("CHANGES", draft);
  assert.match(result.log, /structure finished as 'skipped'/);
  assert.equal(result.exit, 1, result.log);
}, 10_000);
for (const job of ["PACK", "SPEED", "VERIFY", "STRUCTURE", "STATIC"]) {
  for (const outcome of ["skipped", "failure", "cancelled"]) {
    const name = job.toLowerCase();
    failures.push([
      `${name} returned ${outcome}`,
      { [job]: outcome },
      `${name} finished as '${outcome}', expected 'success'`,
    ]);
  }
}
for (const [name, overrides, diagnostic] of failures) {
  test(`CI Gate fails for ${name}`, () => {
    const passed = overrides.EVENT === "merge_group" ? mergeGroupFull : ready;
    const result = evaluateGate(passed, overrides);
    assert.ok(result.log.includes(diagnostic), result.log || diagnostic);
    assert.equal(result.exit, 1, result.log);
  }, 10_000);
}
