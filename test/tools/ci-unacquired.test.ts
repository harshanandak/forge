import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ciUnacquired from "../../tools/ci-unacquired.ts";
import {
  decideRerun,
  decisionOutput,
  neededJobNames,
  readHeadWorkflow,
  type CiJob,
  type CiRun,
  type CurrentRun,
} from "../../tools/ci-unacquired.ts";

setDefaultTimeout(1000);

// Selected API fields from run 41675649854, attempt 2; steps retain API objects.
const unacquired: CiJob = {
  name: "Verify (macos-latest, Node 26, pack)",
  conclusion: "cancelled",
  runner_name: "",
  steps: [],
};
const gate: CiJob = {
  name: "CI Gate",
  conclusion: "failure",
  runner_name: "GitHub Actions 1000127470",
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: 'Run if [ -n "$STARTED" ]; then', conclusion: "failure" },
    { name: "Complete job", conclusion: "success" },
  ],
};
const success: CiJob = {
  name: "PR title",
  conclusion: "success",
  runner_name: "GitHub Actions 1000127344",
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: "Check title", conclusion: "success" },
    { name: "Complete job", conclusion: "success" },
  ],
};
const realFailure = {
  ...unacquired,
  conclusion: "failure",
  runner_name: "GitHub Actions runner",
  steps: [{ name: "Unit tests", conclusion: "failure" }],
} satisfies CiJob;
const run: CiRun = {
  conclusion: "failure",
  run_attempt: 2,
  jobs: [success, unacquired, gate],
};
const current: CurrentRun = {
  run_attempt: 2,
  status: "completed",
  conclusion: "failure",
};
const queued = {
  ...unacquired,
  status: "queued",
  conclusion: null,
};
const queuedNullRunner = { ...queued, runner_name: null };

test("reruns a queued never-acquired job without a steps field", () => {
  const queuedWithoutSteps = JSON.parse(
    '{"name":"Verify","status":"queued","conclusion":null,"runner_name":null}',
  ) as CiJob;
  for (const run_attempt of [1, 2]) {
    expect(
      decideRerun(
        { ...run, run_attempt, jobs: [success, queuedWithoutSteps, gate] },
        { ...current, run_attempt },
      ).rerun,
    ).toBe(true);
  }
});

test("reruns a queued never-acquired job with a null runner name", () => {
  for (const run_attempt of [1, 2]) {
    expect(
      decideRerun(
        { ...run, run_attempt, jobs: [success, queuedNullRunner, gate] },
        { ...current, run_attempt },
      ).rerun,
    ).toBe(true);
  }
});

test("reruns a queued never-acquired job and failed gate on a completed run", () => {
  for (const run_attempt of [1, 2]) {
    expect(
      decideRerun(
        { ...run, run_attempt, jobs: [success, queued, gate] },
        { ...current, run_attempt },
      ).rerun,
    ).toBe(true);
  }
});

for (const [name, input] of [
  ["real test failure", { ...run, jobs: [queued, realFailure, gate] }],
  [
    "null runner name and real test failure",
    { ...run, jobs: [queuedNullRunner, realFailure, gate] },
  ],
  [
    "assigned runner",
    { ...run, jobs: [{ ...queued, runner_name: "assigned runner" }, gate] },
  ],
  [
    "recorded steps",
    { ...run, jobs: [{ ...queued, steps: realFailure.steps }, gate] },
  ],
  ["third attempt", { ...run, run_attempt: 3, jobs: [queued, gate] }],
] satisfies [string, CiRun][]) {
  test(`does not rerun a queued job with ${name}`, () => {
    expect(
      decideRerun(input, { ...current, run_attempt: input.run_attempt }).rerun,
    ).toBe(false);
  });
}

test("reruns a never-acquired macOS job and failed gate on attempts 1 and 2", () => {
  for (const run_attempt of [1, 2]) {
    const decision = decideRerun(
      { ...run, run_attempt },
      { ...current, run_attempt },
    );
    expect(decision.rerun).toBe(true);
    expect(decision.reason).toContain("never-acquired");
  }
});

const skipped: CiJob = {
  name: "PR title",
  conclusion: "skipped",
  runner_name: "",
  steps: [],
};
for (const [name, jobs] of [
  [
    "push to main with PR title skipped",
    [
      skipped,
      { ...success, name: "Changes" },
      { ...success, name: "Structure guards" },
      { ...success, name: "Pack artifact" },
      unacquired,
      gate,
    ],
  ],
  [
    "docs-only PR with pack and verify skipped",
    [
      success,
      { ...success, name: "Changes" },
      { ...success, name: "Structure guards" },
      { ...skipped, name: "Pack artifact" },
      { ...skipped, name: unacquired.name },
      { ...unacquired, name: "Lint and format" },
      gate,
    ],
  ],
] satisfies [string, CiJob[]][]) {
  test(`reruns a never-acquired job: ${name}`, () => {
    expect(decideRerun({ ...run, jobs }, current).rerun).toBe(true);
  });

  test(`does not rerun a real failure: ${name}`, () => {
    expect(
      decideRerun(
        { ...run, jobs: [...jobs, { ...realFailure, name: "Unit tests" }] },
        current,
      ).rerun,
    ).toBe(false);
  });
}

for (const [name, input] of [
  ["real test failure", { ...run, jobs: [success, realFailure, gate] }],
  [
    "cancellation after starting, even without a recorded runner",
    { ...run, jobs: [{ ...unacquired, steps: realFailure.steps }, gate] },
  ],
  [
    "assigned runner even with zero steps",
    { ...run, jobs: [{ ...unacquired, runner_name: "assigned runner" }, gate] },
  ],
  [
    "mixed allocation and real failures",
    { ...run, jobs: [...run.jobs, realFailure] },
  ],
  ["third attempt", { ...run, run_attempt: 3 }],
  ["later attempt", { ...run, run_attempt: 4 }],
  ["cancelled run", { ...run, conclusion: "cancelled" }],
  ["successful run", { ...run, conclusion: "success" }],
  ["gate failure alone", { ...run, jobs: [success, gate] }],
  ["no jobs", { ...run, jobs: [] }],
  [
    "only skipped non-success jobs without a never-acquired job",
    {
      ...run,
      jobs: [success, skipped, { ...skipped, name: "Pack artifact" }],
    },
  ],
  [
    "timed-out job alongside allocation failure",
    {
      ...run,
      jobs: [...run.jobs, { ...realFailure, conclusion: "timed_out" }],
    },
  ],
  [
    "failure with no runner or steps",
    { ...run, jobs: [{ ...unacquired, conclusion: "failure" }, gate] },
  ],
  ["unfinished conclusion", { ...run, conclusion: null }],
] satisfies [string, CiRun][]) {
  test(`does not rerun: ${name}`, () => {
    const decision = decideRerun(input, {
      ...current,
      run_attempt: input.run_attempt,
    });
    expect(decision.rerun).toBe(false);
    expect(decision.reason.length).toBeGreaterThan(0);
  });
}

for (const [name, latest] of [
  [
    "stale eligible attempt does not rerun a newer real failure",
    { ...current, run_attempt: 2 },
  ],
  [
    "stale eligible attempt does not rerun current attempt 3",
    { ...current, run_attempt: 3 },
  ],
  [
    "current in-progress attempt does not rerun",
    { ...current, run_attempt: 1, status: "in_progress", conclusion: null },
  ],
  [
    "current cancelled attempt does not rerun",
    { ...current, run_attempt: 1, conclusion: "cancelled" },
  ],
] satisfies [string, CurrentRun][]) {
  test(name, () => {
    const decision = decideRerun({ ...run, run_attempt: 1 }, latest);
    expect(decision.rerun).toBe(false);
    expect(decision.reason.length).toBeGreaterThan(0);
  });
}

// Jobs GitHub never created: absent from the attempt's job list, not skipped.
// The CI Gate reports them as 'abandoned'. Names mirror ci.yml's `needs`.
const node26Name = "Verify Node 26 (windows-latest, tests) ${{ matrix.shard }}";
const verifyMacosName =
  "Verify main (macos-latest, Node 24, tests, shard ${{ matrix.shard }})";
const verifyPackedName =
  "Verify packed (${{ matrix.os }}, Node ${{ matrix.node }})";
const nativeMacosName = "Native client on macOS";
const speedMainName = "Speed main (${{ matrix.os }}, Node 24)";
const nativeName = "Native client (${{ matrix.os }})";
const nativePackagesName = "Native packages (${{ matrix.key }})";
const verifyPackedMacosName =
  "Verify packed on macOS (Node ${{ matrix.node }})";
const nativePackagesMacosName = "Native packages on macOS (${{ matrix.key }})";
const mainOnlyNames = [
  speedMainName,
  "Verify main (ubuntu-latest, Node 26, tests, shard ${{ matrix.shard }})",
];
const scheduledOnlyNames = [
  verifyMacosName,
  verifyPackedName,
  verifyPackedMacosName,
  nativeMacosName,
  nativePackagesName,
  nativePackagesMacosName,
];
const needed = [
  "Changes",
  "PR title",
  "Structure guards",
  "Lint and format",
  "Pack artifact",
  "Serve conformance (packed)",
  "Comment guard (windows-latest, Node 24)",
  "Speed (${{ matrix.os }}, Node 24)",
  "Verify (${{ matrix.os }}, Node ${{ matrix.node }})",
  node26Name,
  nativeName,
  nativePackagesName,
];
const named = (name: string): CiJob => ({ ...success, name });
const created = [
  named("Changes"),
  named("PR title"),
  named("Structure guards"),
  named("Lint and format"),
];
const decide = (
  jobs: CiJob[],
  run_attempt = 1,
  conclusion: string | null = "failure",
) =>
  decideRerun(
    { conclusion, run_attempt, jobs },
    { ...current, run_attempt },
    needed,
  );

test("reruns everything when needed jobs were never created", () => {
  for (const run_attempt of [1, 2]) {
    const decision = decide([...created, gate], run_attempt);
    expect(decision.rerun).toBe(true);
    expect(decision.scope).toBe("all");
    expect(decision.reason).toContain("never created");
  }
}, 1000);

test("reruns everything when a docs-only run lost its verify job", () => {
  const jobs = [
    ...created,
    { ...skipped, name: "Pack artifact" },
    { ...skipped, name: "Comment guard (windows-latest, Node 24)" },
    { ...skipped, name: "Speed (${{ matrix.os }}, Node 24)" },
    { ...skipped, name: node26Name },
    gate,
  ];
  const decision = decide(jobs);
  expect(decision.rerun).toBe(true);
  expect(decision.scope).toBe("all");
}, 1000);

test("does not rerun a real failure alongside missing jobs", () => {
  const jobs = [...created, { ...realFailure, name: "Unit tests" }, gate];
  expect(decide(jobs).rerun).toBe(false);
}, 1000);

test("does not rerun missing jobs on the third attempt or later", () => {
  for (const run_attempt of [3, 4]) {
    expect(decide([...created, gate], run_attempt).rerun).toBe(false);
  }
}, 1000);

test("does not rerun missing jobs when the CI Gate job is absent", () => {
  expect(decide(created).rerun).toBe(false);
  const jobs = [...created, { ...gate, name: "CI Gate (dev)" }];
  expect(decide(jobs).rerun).toBe(false);
  expect(
    decideRerun(
      { conclusion: "failure", run_attempt: 1, jobs },
      {
        ...current,
        run_attempt: 1,
        event: "pull_request",
        pull_requests: [{ base: { ref: "dev" } }],
      },
      needed,
    ).rerun,
  ).toBe(true);
}, 1000);

test("does not rerun missing jobs when the run did not fail", () => {
  for (const conclusion of ["success", "cancelled", null]) {
    expect(decide([...created, gate], 1, conclusion).rerun).toBe(false);
  }
}, 1000);

test("does not treat missing jobs as a problem without a needed list", () => {
  const decision = decideRerun(
    { ...run, run_attempt: 1, jobs: [...created, gate] },
    { ...current, run_attempt: 1 },
  );
  expect(decision.rerun).toBe(false);
}, 1000);

const ciWorkflow = readFileSync(
  join(import.meta.dir, "../../.github/workflows/ci.yml"),
  "utf8",
);
const ciJobs = (
  Bun.YAML.parse(ciWorkflow) as {
    jobs: {
      "ci-gate": { needs: string[] };
      "verify-windows": { name: string };
      "verify-pr": { name: string };
      "verify-main": {
        strategy: {
          matrix: {
            include: {
              os: string;
              node: string;
              suite: string;
              shard: string;
            }[];
          };
        };
      };
    };
  }
).jobs;
const verifyMainNames = ciJobs["verify-main"].strategy.matrix.include.map(
  ({ os, node, suite, shard }) =>
    `Verify main (${os}, Node ${node}, ${suite}, shard ${shard})`,
);
const verifyPrNames = [
  "1/8",
  "2/8",
  "3/8",
  "4/8",
  "5/8",
  "6/8",
  "7/8",
  "8/8",
].map((shard) => `Verify affected (ubuntu-latest, Node 24, shard ${shard})`);
const verifyPackedPrName = "Verify packed affected (ubuntu-latest, Node 24)";
const complete = [
  ...created,
  named("Pack artifact"),
  named("Serve conformance (packed)"),
  named("Comment guard (windows-latest, Node 24)"),
  named("Speed (ubuntu-latest, Node 24)"),
  ...[
    "ubuntu-latest, Node 24, tests, shard 1/2",
    "ubuntu-latest, Node 24, tests, shard 2/2",
    "windows-latest, Node 24, tests, shard 1/4",
    "windows-latest, Node 24, tests, shard 2/4",
    "windows-latest, Node 24, tests, shard 3/4",
    "windows-latest, Node 24, tests, shard 4/4",
  ].map((leg) => named(`Verify (${leg})`)),
  ...verifyPrNames.map(named),
  named(verifyPackedPrName),
  ...verifyMainNames.map(named),
  ...[node26Name, speedMainName, nativeName, ...scheduledOnlyNames].map(
    (name) => ({
      ...skipped,
      name,
    }),
  ),
];

test("does not rerun when every needed job exists and only the gate failed", () => {
  expect(decide([...complete, gate]).rerun).toBe(false);
}, 1000);

test("keeps rerun-failed-jobs for a never-acquired job when no job is missing", () => {
  const rest = complete.filter((job) => job.name !== "Pack artifact");
  const jobs = [...rest, { ...unacquired, name: "Pack artifact" }, gate];
  const decision = decide(jobs);
  expect(decision.rerun).toBe(true);
  expect(decision.scope).toBe("failed");
}, 1000);

test("reruns everything when a never-acquired job and a missing job mix", () => {
  const jobs = [...created, { ...unacquired, name: "Pack artifact" }, gate];
  const decision = decide(jobs);
  expect(decision.rerun).toBe(true);
  expect(decision.scope).toBe("all");
}, 1000);

// Drift guard: the needed jobs come from ci.yml's CI Gate, never a second list.
test("reads the needed jobs from the CI Gate in ci.yml", () => {
  const detected = neededJobNames(ciWorkflow);
  expect(detected).toHaveLength(ciJobs["ci-gate"].needs.length);
  const jobs = [...complete, gate];
  expect(
    decideRerun(
      { ...run, run_attempt: 1, jobs },
      { ...current, run_attempt: 1 },
      detected,
    ).rerun,
  ).toBe(false);
  for (const prefix of [
    "Changes",
    "Structure guards",
    "Lint and format",
    "Pack artifact",
    "Serve conformance (packed)",
    "Comment guard (",
    "Speed (",
    "Speed main (",
    "Verify (ubuntu-latest",
    "Verify (windows-latest",
    "Verify affected (",
    "Verify main (ubuntu-latest",
    "Verify main (macos-latest",
    "Verify packed (",
    "Verify packed on macOS (",
    "Verify packed affected (",
    "Verify Node 26 (",
    "Native client (",
    "Native client on macOS",
    "Native packages (",
    "Native packages on macOS (",
  ]) {
    const withoutJob = jobs.filter((job) => !job.name.startsWith(prefix));
    const decision = decideRerun(
      { ...run, run_attempt: 1, jobs: withoutJob },
      { ...current, run_attempt: 1 },
      detected,
    );
    expect(decision.scope).toBe("all");
    expect(decision.rerun).toBe(true);
  }
}, 1000);

test("a failed ready PR with optional and main-only jobs skipped has no missing legs", () => {
  const detected = neededJobNames(ciWorkflow, true);
  expect(
    detected.filter((name) => name.startsWith("Speed main (")),
  ).toHaveLength(1);
  expect(detected.filter((name) => name === mainOnlyNames[1])).toHaveLength(
    verifyMainNames.length,
  );
  expect(detected.filter((name) => name === verifyMacosName)).toHaveLength(3);
  expect(detected.filter((name) => name === verifyPackedName)).toHaveLength(4);
  expect(
    detected.filter((name) => name === verifyPackedMacosName),
  ).toHaveLength(2);
  const skippedJobs = [
    ciJobs["verify-windows"].name,
    mainOnlyNames[1]!,
    "Comment guard (windows-latest, Node 24)",
  ];
  const active = complete.filter(
    (job) =>
      !skippedJobs.some((name) =>
        job.name.startsWith(name.split("${{", 1)[0]!),
      ),
  );
  const decision = decideRerun(
    {
      ...run,
      jobs: [
        ...active,
        ...skippedJobs.map((name) => ({ ...skipped, name })),
        gate,
      ],
    },
    current,
    detected,
  );
  expect(decision).toEqual({
    rerun: false,
    scope: "failed",
    reason: "Real failure or no never-acquired job; keep CI failed",
  });
}, 1000);

test("derives needed job names from a workflow's gate", () => {
  const workflow = [
    "jobs:",
    "  alpha:",
    "    name: Alpha job",
    "  beta:",
    "    name: Beta (${{ matrix.os }})",
    "  gamma: {}",
    "  ci-gate:",
    "    needs: [alpha, beta, gamma]",
  ].join("\n");
  expect(neededJobNames(workflow)).toEqual([
    "Alpha job",
    "Beta (${{ matrix.os }})",
    "gamma",
  ]);
  expect(() => neededJobNames("jobs:\n  alpha: {}\n")).toThrow();
}, 1000);

// The entry point's output is what the workflow greps, built from the real ci.yml.
// Every Verify leg is dropped: one leg missing while its siblings exist is forge-1085.
const noVerify = complete.filter((job) => !job.name.startsWith("Verify ("));
const output = (jobs: CiJob[], run_attempt = 1) =>
  decisionOutput(
    [{ jobs: jobs.slice(0, 3) }, { jobs: jobs.slice(3) }],
    { ...current, run_attempt },
    { RUN_CONCLUSION: "failure", RUN_ATTEMPT: String(run_attempt) },
    ciWorkflow,
  ).split("\n");
const workflowNeeded = neededJobNames(ciWorkflow, true);
test("counts eight affected shards and reruns when any is absent", () => {
  const size = 8;
  const legs = Array.from({ length: size }, (_, index) =>
    named(
      `Verify affected (ubuntu-latest, Node 24, shard ${index + 1}/${size})`,
    ),
  );
  const jobs = [
    ...complete.filter((job) => !verifyPrNames.includes(job.name)),
    ...legs,
    gate,
  ];
  const detected = neededJobNames(ciWorkflow, true, jobs);
  expect(
    detected.filter((name) => name === ciJobs["verify-pr"].name),
  ).toHaveLength(size);
  expect(output(jobs)).toContain("rerun=false");
  expect(output(jobs.filter((job) => job !== legs[0]))).toContain("scope=all");
  for (const leg of legs)
    expect(
      decideRerun(
        { ...run, jobs: jobs.filter((job) => job !== leg) },
        current,
        detected,
      ),
    ).toMatchObject({ rerun: true, scope: "all" });
}, 30_000);

test("rejects a dynamic verify-pr shard axis", () => {
  const workflow = ciWorkflow.replace(
    `shard: \${{ fromJSON(github.base_ref == 'dev' && '["1/8","2/8","3/8","4/8","5/8","6/8","7/8","8/8"]' || '["1/2","2/2"]') }}`,
    "shard: ${{ unknown }}",
  );
  expect(workflow).not.toBe(ciWorkflow);
  expect(() => neededJobNames(workflow, true)).toThrow(
    "Unsupported matrix axis",
  );
}, 30_000);
const decideOutput = (jobs: CiJob[], run_attempt = 1) =>
  decideRerun(
    { conclusion: "failure", run_attempt, jobs },
    { ...current, run_attempt },
    workflowNeeded,
  );

const ciJobTemplates = Object.values(
  (
    Bun.YAML.parse(ciWorkflow) as {
      jobs: Record<string, { name: string }>;
    }
  ).jobs,
).map((job) => job.name);
const reusedGateJobs: CiJob[] = [
  named("Changes"),
  ...ciJobTemplates
    .filter((name) => name !== "Changes" && !name.startsWith("CI Gate"))
    .map((name) => ({ ...skipped, name })),
  gate,
];

test("does not rerun a reused CI gate when the edited title is wrong", () => {
  const lines = output(reusedGateJobs);
  expect(lines).toContain("rerun=false");
}, 1000);

test("still reruns a run with a job that never got a runner", () => {
  const rest = complete.filter((job) => job.name !== "Pack artifact");
  const lines = output([
    ...rest,
    { ...unacquired, name: "Pack artifact" },
    gate,
  ]);
  expect(lines).toContain("rerun=true");
  expect(lines).toContain("scope=failed");
}, 1000);

test("still reruns a reused gate mixed with a job that never got a runner", () => {
  const jobs = reusedGateJobs.map((job) =>
    job.name === "Pack artifact" ? { ...unacquired, name: job.name } : job,
  );
  const lines = output(jobs);
  expect(lines).toContain("rerun=true");
  expect(lines).toContain("scope=failed");
}, 1000);

test.each([...verifyMainNames, ...verifyPrNames])(
  "reruns everything when verification is missing %s",
  (name) => {
    const jobs = complete.filter((job) => job.name !== name);
    const lines = output([...jobs, gate]);
    expect(lines).toContain("rerun=true");
    expect(lines).toContain("scope=all");
  },
  1000,
);

test.each(["mac", "packages"])(
  "judges a scheduled run by the job names under its %s caller",
  (caller) => {
    const called = (jobs: CiJob[]) => [
      named("Main moved"),
      ...[...jobs, gate].map((job) => ({
        ...job,
        name: `${caller} / ${job.name}`,
      })),
    ];
    const decided = (jobs: CiJob[]) =>
      decideOutput(
        called(jobs).map((job) => ({
          ...job,
          name: job.name.replace(/^(?:mac|packages) \/ /, ""),
        })),
      );
    const unstarted = complete.map((job) =>
      job.name === "Pack artifact" ? { ...unacquired, name: job.name } : job,
    );
    const outputLines = output(called(unstarted));
    expect(outputLines).toContain("rerun=true");
    expect(outputLines).toContain("scope=failed");
    expect(decided(complete).rerun).toBe(false);
    const missingDecision = decided(noVerify);
    expect(missingDecision.rerun).toBe(true);
    expect(missingDecision.scope).toBe("all");
    expect(decided([...unstarted, realFailure]).rerun).toBe(false);
  },
  1000,
);

test("matches GitHub's rewritten name of a skipped matrix by its literal start", () => {
  const template =
    "Verify (ubuntu-latest, Node 24${{ matrix.suite != 'all' && format(', {0}', matrix.suite) || '' }})";
  const rewritten =
    "Verify (ubuntu-latest, Node 24${{ (((matrix.suite != 'all') && format(', {0}', matrix.suite)) || '') }})";
  const decision = decideRerun(
    { ...run, jobs: [{ ...skipped, name: rewritten }, gate] },
    current,
    [template, template],
  );
  expect(decision.rerun).toBe(false);
}, 1000);

test("does not rerun a red draft whose skipped matrices keep their template names", () => {
  const jobs = [
    named("Changes"),
    named("Quick"),
    ...[
      "Speed (${{ matrix.os }}, Node 24)",
      "Lint and format",
      "PR title",
      "Pack artifact",
      "Serve conformance (packed)",
      node26Name,
      "Comment guard (windows-latest, Node 24)",
      "Verify (ubuntu-latest, Node 24, tests, shard ${{ matrix.shard }})",
      ciJobs["verify-windows"].name,
      ciJobs["verify-pr"].name,
      verifyPackedPrName,
      nativeName,
      ...mainOnlyNames,
      ...scheduledOnlyNames,
    ].map((name) => ({ ...skipped, name })),
    gate,
  ];
  expect(output(jobs)).toContain("rerun=false");
}, 1000);

test("recognizes a skipped matrix whose name matches the literal template", () => {
  const decision = decideRerun(
    { ...run, jobs: [{ ...skipped, name: "Verify" }, gate] },
    current,
    ["Verify", "Verify"],
  );
  expect(decision.rerun).toBe(false);
}, 1000);

test("reruns everything when the only created Verify leg was skipped", () => {
  const lines = output([
    ...noVerify,
    { ...skipped, name: "Verify (ubuntu-latest, Node 24, tests, shard 1/2)" },
    gate,
  ]);
  expect(lines).toContain("rerun=true");
  expect(lines).toContain("scope=all");
}, 1000);

test("matches Quick and Structure guards as exact alternatives", () => {
  for (const [index, name] of [
    "Structure guards",
    "Quick",
    "Quick extra",
  ].entries()) {
    const jobs = complete.map((job) =>
      job.name === "Structure guards" ? { ...job, name } : job,
    );
    const rerun =
      index === 0
        ? output([...jobs, gate]).includes("rerun=true")
        : decideOutput([...jobs, gate]).rerun;
    expect(rerun).toBe(name === "Quick extra");
  }
}, 1000);

test("rejects a matrix prefix that overlaps with Quick", () => {
  const workflow = ciWorkflow.replace(
    "    name: Changes",
    "    name: Qu${{ matrix.os }}",
  );
  expect(() => neededJobNames(workflow, true)).toThrow(
    "Head CI workflow has ambiguous job name prefixes",
  );
}, 1000);

test("rejects an unknown conditional job name expression as ambiguous", () => {
  const unknown =
    "${{ github.event.action == 'edited' && github.event.changes.base.ref.from == '' && 'Other title' || 'CI Gate' }}";
  const workflow = ciWorkflow.replace(
    /^ {4}name: CI Gate.*$/m,
    `    name: ${unknown}`,
  );
  expect(workflow).not.toBe(ciWorkflow);
  expect(() => neededJobNames(workflow, true)).toThrow(
    "Head CI workflow has ambiguous job name prefixes",
  );
}, 1000);

test("outputs rerun=true and scope=all for a job missing from the real ci.yml", () => {
  const lines = output([...noVerify, gate]);
  expect(lines).toContain("rerun=true");
  expect(lines).toContain("scope=all");
}, 1000);

test("outputs scope=failed for a never-acquired job with no missing job", () => {
  const rest = complete.filter((job) => job.name !== "Pack artifact");
  const lines = output([
    ...rest,
    { ...unacquired, name: "Pack artifact" },
    gate,
  ]);
  expect(lines).toContain("rerun=true");
  expect(lines).toContain("scope=failed");
}, 1000);

test("outputs rerun=false for a real failure alongside a missing job", () => {
  const lines = output([
    ...noVerify,
    { ...realFailure, name: "Unit tests" },
    gate,
  ]);
  expect(lines).toContain("rerun=false");
  expect(lines.some((line) => line.startsWith("reason="))).toBe(true);
}, 1000);

const headSha = "e37b923981fa24a17b0cd8f4661950ace48d6b72";
const headRun = { ...current, run_attempt: 1, head_sha: headSha };
const headEnv = {
  GH_REPO: "harshanandak/forge",
  RUN_CONCLUSION: "failure",
  RUN_ATTEMPT: "1",
};
const workflowAtHead = (nodes: string) => `jobs:
  verify:
    name: Verify (\${{ matrix.os }}, Node \${{ matrix.node }})
    strategy:
      matrix:
        os: [ubuntu-latest, windows-latest]
        node: [${nodes}]
  ci-gate:
    name: CI Gate
    needs: [verify]
`;
const matrixLegs = [
  named("Verify (ubuntu-latest, Node 24)"),
  named("Verify (windows-latest, Node 24)"),
  named("Verify (ubuntu-latest, Node 26)"),
  named("Verify (windows-latest, Node 26)"),
];
const judgeMatrix = (jobs: CiJob[]) =>
  decisionOutput([{ jobs }], headRun, headEnv, workflowAtHead("24, 26")).split(
    "\n",
  );
type HeadDecision = (
  pages: readonly { jobs: readonly CiJob[] }[],
  latest: typeof headRun,
  env: typeof headEnv,
  read: (endpoint: string) => Promise<string>,
) => Promise<string>;
const judgeHead = async (
  jobs: CiJob[],
  read: (endpoint: string) => Promise<string>,
) => {
  // Keep the tests-only commit typecheckable before the entry point is added.
  expect(ciUnacquired).toHaveProperty("decisionAtHead");
  const { decisionAtHead } = ciUnacquired as unknown as {
    decisionAtHead: HeadDecision;
  };
  return (
    await decisionAtHead(
      [{ jobs: jobs.slice(0, 2) }, { jobs: jobs.slice(2) }],
      headRun,
      headEnv,
      read,
    )
  ).split("\n");
};

test("recovers two never-created legs out of four needed matrix legs", () => {
  const lines = judgeMatrix([...matrixLegs.slice(0, 2), gate]);
  expect(lines).toContain("rerun=true");
  expect(lines).toContain("scope=all");
}, 1000);

test("keeps a real failure red when all four matrix legs were created", () => {
  const jobs = [
    ...matrixLegs.slice(0, 3),
    { ...realFailure, name: matrixLegs[3]!.name },
    gate,
  ];
  const lines = judgeMatrix(jobs);
  expect(lines).toContain("rerun=false");
}, 1000);

test("keeps a real failure red alongside never-created matrix legs", () => {
  const lines = judgeMatrix([
    matrixLegs[0]!,
    { ...realFailure, name: matrixLegs[1]!.name },
    gate,
  ]);
  expect(lines).toContain("rerun=false");
}, 1000);

test("judges the matrix read through the API at the run head SHA", async () => {
  for (const [nodes, expected] of [
    ["24", "rerun=false"],
    ["24, 26", "rerun=true"],
  ] as const) {
    const endpoints: string[] = [];
    const lines = await judgeHead(
      [...matrixLegs.slice(0, 2), gate],
      (endpoint) => {
        endpoints.push(endpoint);
        return Promise.resolve(workflowAtHead(nodes));
      },
    );
    expect(endpoints).toEqual([
      `repos/harshanandak/forge/contents/.github/workflows/ci.yml?ref=${headSha}`,
    ]);
    expect(lines).toContain(expected);
  }
}, 1000);

test("judges runner allocation at the merge group head with its skipped jobs", async () => {
  const jobs = complete
    .filter((job) => !verifyPrNames.includes(job.name))
    .map((job) => {
      if (job.name === "PR title") return skipped;
      if (job.name === "Pack artifact")
        return { ...unacquired, name: job.name };
      return job;
    });
  jobs.push({ ...skipped, name: ciJobs["verify-pr"].name });
  const decision = await ciUnacquired.decisionAtHead(
    [{ jobs: [...jobs, gate] }],
    { ...headRun, event: "merge_group" },
    headEnv,
    (endpoint) => {
      expect(endpoint).toBe(
        `repos/harshanandak/forge/contents/.github/workflows/ci.yml?ref=${headSha}`,
      );
      return Promise.resolve(ciWorkflow);
    },
  );
  expect(decision.split("\n")).toContain("rerun=true");
  expect(decision.split("\n")).toContain("scope=failed");
}, 1000);

test("fails closed with a clear reason when head workflow cannot be read", async () => {
  const lines = await judgeHead([unacquired, gate], () =>
    Promise.reject(new Error("HTTP 404")),
  );
  expect(lines).toContain("rerun=false");
  expect(lines.some((line) => /^reason=.*head.*workflow/i.test(line))).toBe(
    true,
  );
}, 1000);

test("reads fork workflow YAML as data without executing its steps", async () => {
  const workflow = `${workflowAtHead("24, 26")}    steps:
      - run: throw new Error('workflow data must not execute')
`;
  const lines = await judgeHead([...matrixLegs.slice(0, 2), gate], () =>
    Promise.resolve(workflow),
  );
  expect(lines).toContain("rerun=true");
}, 1000);

test("refuses an empty matrix-name prefix instead of counting unrelated jobs", async () => {
  const workflow = workflowAtHead("24, 26").replace(
    "Verify (${{ matrix.os }}, Node ${{ matrix.node }})",
    "${{ matrix.os }}",
  );
  const lines = await judgeHead(
    [...matrixLegs.slice(0, 2), unacquired, gate],
    () => Promise.resolve(workflow),
  );
  expect(lines).toContain("rerun=false");
  expect(lines.join("\n")).toContain("ambiguous job name prefixes");
}, 1000);

test("refuses matrix prefixes overlapping a known job outside gate needs", async () => {
  const workflow = `${workflowAtHead("24, 26")}  extra:
    name: Verify (extra)
`;
  const lines = await judgeHead(
    [...matrixLegs.slice(0, 2), unacquired, gate],
    () => Promise.resolve(workflow),
  );
  expect(lines).toContain("rerun=false");
  expect(lines.join("\n")).toContain("ambiguous job name prefixes");
}, 1000);

test("refuses head workflow data larger than 256 KB before parsing", async () => {
  const lines = await judgeHead([unacquired, gate], () =>
    Promise.resolve(`${workflowAtHead("24, 26")}#${"x".repeat(256 * 1024)}`),
  );
  expect(lines).toContain("rerun=false");
  expect(lines.join("\n")).toContain("exceeds 256 KB");
}, 1000);

test("accepts anchored steps reused through aliases and counts the matrix", async () => {
  const workflow = workflowAtHead("24, 26")
    .replace(
      "  ci-gate:",
      `    steps: &record-steps
      - name: Start timing record
        run: echo start
      - name: Write timing record
        run: echo finish
  ci-gate:`,
    )
    .concat("    steps: *record-steps\n");
  for (const [legs, rerun] of [
    [2, true],
    [4, false],
  ] as const) {
    const lines = await judgeHead([...matrixLegs.slice(0, legs), gate], () =>
      Promise.resolve(workflow),
    );
    expect(lines).toContain(`rerun=${rerun}`);
    if (rerun) expect(lines).toContain("scope=all");
  }
}, 1000);

test("refuses billion-laughs expansion through the YAML alias limit", async () => {
  const workflow = `${workflowAtHead("24, 26")}
a: &a [lol, lol, lol, lol, lol, lol, lol, lol, lol, lol]
b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]
c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]
`;
  const lines = await judgeHead([unacquired, gate], () =>
    Promise.resolve(workflow),
  );
  expect(lines).toContain("rerun=false");
  expect(lines.join("\n")).toContain("exceeds YAML alias limit");
}, 1000);

test("refuses custom-tag warnings from the YAML parser", async () => {
  const lines = await judgeHead([unacquired, gate], () =>
    Promise.resolve(`${workflowAtHead("24, 26")}value: !custom tagged\n`),
  );
  expect(lines).toContain("rerun=false");
  expect(lines.join("\n")).toContain("YAML errors or warnings");
}, 1000);

test("stops and cancels the contents stream when its byte cap is exceeded", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(new Uint8Array(256 * 1024 + 1));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  await expect(
    readHeadWorkflow("fixture", headEnv, (_url, init) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return Promise.resolve(new Response(stream));
    }),
  ).rejects.toThrow("exceeds 256 KB");
  expect(cancelled).toBe(true);
}, 1000);

test("reports a timed-out head workflow read without rerunning", async () => {
  const lines = await judgeHead([unacquired, gate], () =>
    Promise.reject(new DOMException("Request timed out", "TimeoutError")),
  );
  expect(lines).toContain("rerun=false");
  expect(lines.join("\n")).toContain("read timed out");
}, 1000);

for (const [name, equal, hasBase, rerun] of [
  ["equal workflow blobs proceed", true, true, true],
  ["different workflow blobs refuse", false, true, false],
  ["missing base SHA refuses", true, false, false],
] as const) {
  test(`pull-request workflow revision: ${name}`, async () => {
    const baseSha = "b".repeat(40);
    const endpoints: string[] = [];
    const lines = (
      await ciUnacquired.decisionAtHead(
        [{ jobs: [...matrixLegs.slice(0, 2), gate] }],
        {
          ...headRun,
          event: "pull_request",
          pull_requests: hasBase ? [{ base: { sha: baseSha } }] : [],
        },
        headEnv,
        (endpoint) => {
          endpoints.push(endpoint);
          return Promise.resolve(
            JSON.stringify({
              sha:
                endpoint.endsWith(baseSha) && !equal
                  ? "c".repeat(40)
                  : "a".repeat(40),
              encoding: "base64",
              content: Buffer.from(workflowAtHead("24, 26")).toString("base64"),
            }),
          );
        },
      )
    ).split("\n");
    expect(lines).toContain(`rerun=${rerun}`);
    if (!rerun)
      expect(lines.join("\n")).toContain("workflow revision ambiguous");
    expect(endpoints).toHaveLength(hasBase ? 2 : 0);
  }, 1000);
}

const mainRefEndpoint = "repos/harshanandak/forge/git/ref/heads/main";
const mainRef = (sha: string) => JSON.stringify({ object: { sha } });
const neverAcquiredLeg = [
  ...matrixLegs.slice(0, 3),
  { ...unacquired, name: matrixLegs[3]!.name },
  gate,
];
const neverCreatedLegs = [...matrixLegs.slice(0, 2), gate];
const judgeRun = async (
  jobs: CiJob[],
  latest: CurrentRun,
  readMain: () => Promise<string>,
) => {
  const endpoints: string[] = [];
  const decision = await ciUnacquired.decisionAtHead(
    [{ jobs }],
    latest,
    headEnv,
    (endpoint) => {
      endpoints.push(endpoint);
      if (
        endpoint === mainRefEndpoint ||
        endpoint === mainRefEndpoint.replace(/main$/, "dev")
      )
        return readMain();
      const workflow = workflowAtHead("24, 26");
      return Promise.resolve(
        latest.event === "pull_request"
          ? JSON.stringify({
              sha: "a".repeat(40),
              encoding: "base64",
              content: Buffer.from(workflow).toString("base64"),
            })
          : workflow,
      );
    },
  );
  return { endpoints, lines: decision.split("\n") };
};
test("dev pushes compare against dev and reject an older head", async () => {
  const { endpoints, lines } = await judgeRun(
    [...neverAcquiredLeg.slice(0, -1), { ...gate, name: "CI Gate (dev)" }],
    { ...headRun, event: "push", head_branch: "dev" },
    () => Promise.resolve(mainRef("d".repeat(40))),
  );
  expect(endpoints.at(-1)).toBe(mainRefEndpoint.replace(/main$/, "dev"));
  expect(lines).toContain("rerun=false");
}, 1000);

const mainPush = { ...headRun, event: "push", head_branch: "main" };

test("refuses to rerun an old main commit so the newest main run keeps its place", async () => {
  for (const jobs of [neverAcquiredLeg, neverCreatedLegs]) {
    const { lines } = await judgeRun(jobs, mainPush, () =>
      Promise.resolve(mainRef("d".repeat(40))),
    );
    expect(lines).toContain("rerun=false");
    expect(lines.join("\n")).toContain("newer main commit exists");
  }
}, 1000);

test("reruns a run at main's head after reading that head last", async () => {
  for (const [jobs, scope] of [
    [neverAcquiredLeg, "failed"],
    [neverCreatedLegs, "all"],
  ] as const) {
    const { endpoints, lines } = await judgeRun([...jobs], mainPush, () =>
      Promise.resolve(mainRef(headSha)),
    );
    expect(lines).toContain("rerun=true");
    expect(lines).toContain(`scope=${scope}`);
    expect(endpoints).toHaveLength(2);
    expect(endpoints.at(-1)).toBe(mainRefEndpoint);
  }
}, 1000);

test("refuses to rerun a main run when main's head cannot be read", async () => {
  for (const readMain of [
    () => Promise.reject(new Error("HTTP 503 at /private/path")),
    () => Promise.reject(new DOMException("Timed out", "TimeoutError")),
    () => Promise.resolve("not json"),
    () => Promise.resolve("null"),
    () => Promise.resolve(mainRef("")),
  ]) {
    const { lines } = await judgeRun(neverAcquiredLeg, mainPush, readMain);
    expect(lines).toContain("rerun=false");
    expect(lines).toContain(
      "reason=Main's head commit could not be read; keep CI failed",
    );
  }
}, 1000);

test("a pull request run ignores main's head, even from a branch named main", async () => {
  const { endpoints, lines } = await judgeRun(
    neverAcquiredLeg,
    {
      ...mainPush,
      event: "pull_request",
      pull_requests: [{ base: { sha: "b".repeat(40) } }],
    },
    () => Promise.resolve(mainRef("d".repeat(40))),
  );
  expect(lines).toContain("rerun=true");
  expect(endpoints).not.toContain(mainRefEndpoint);
}, 1000);

test("keeps the real-failure reason for an old main commit", async () => {
  const { lines } = await judgeRun(
    [...neverAcquiredLeg, realFailure],
    mainPush,
    () => Promise.resolve(mainRef("d".repeat(40))),
  );
  expect(lines).toContain("rerun=false");
  expect(lines).toContain(
    "reason=Real failure or no never-acquired job; keep CI failed",
  );
}, 1000);
