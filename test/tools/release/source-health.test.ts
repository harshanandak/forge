import { expect, spyOn, test } from "bun:test";
import { macJobNames } from "../../../tools/ci/full-tier.ts";
import { runSource, type SourceFetch } from "../../../tools/release/source.ts";

const main = "b".repeat(40);
const historical = "a".repeat(40);
const repo = "harshanandak/forge";
const env = {
  RUN_ID: "12345",
  READBACK_ONLY: "false",
  GH_TOKEN: "fixture",
  GITHUB_API_URL: "https://api.github.com",
  GITHUB_REPOSITORY: repo,
  GITHUB_SHA: main,
  GITHUB_OUTPUT: "unused",
};
const names = [
  "Verify (ubuntu-latest, Node 24, tests, shard 1/2)",
  "Verify (ubuntu-latest, Node 24, tests, shard 2/2)",
  "Verify (windows-latest, Node 24, tests, shard 1/4)",
  "Verify (windows-latest, Node 24, tests, shard 2/4)",
  "Verify (windows-latest, Node 24, tests, shard 3/4)",
  "Verify (windows-latest, Node 24, tests, shard 4/4)",
  "Verify main (ubuntu-latest, Node 26, tests, shard 1/2)",
  "Verify main (ubuntu-latest, Node 26, tests, shard 2/2)",
  "Verify main (macos-latest, Node 24, tests, shard 1/3)",
  "Verify main (macos-latest, Node 24, tests, shard 2/3)",
  "Verify main (macos-latest, Node 24, tests, shard 3/3)",
  "Verify Node 26 (windows-latest, tests) 1/3",
  "Verify Node 26 (windows-latest, tests) 2/3",
  "Verify Node 26 (windows-latest, tests) 3/3",
  "Verify packed (ubuntu-latest, Node 24)",
  "Verify packed (ubuntu-latest, Node 26)",
  "Verify packed on macOS (Node 24)",
  "Verify packed on macOS (Node 26)",
  "Verify packed (windows-latest, Node 24)",
  "Verify packed (windows-latest, Node 26)",
  "Pack artifact",
  "Serve conformance (packed)",
  "CI Gate",
  "Structure guards",
  "Lint and format",
  "Speed (ubuntu-latest, Node 24)",
  "Speed main (windows-latest, Node 24)",
  "Comment guard (windows-latest, Node 24)",
  "Native client (ubuntu-latest)",
  "Native client (windows-latest)",
  "Native client on macOS",
  "Native packages (linux-x64)",
  "Native packages (linux-arm64)",
  "Native packages on macOS (darwin-arm64)",
  "Native packages on macOS (darwin-x64)",
  "Native packages (win32-x64)",
];

const run = {
  id: 12345,
  run_number: 55,
  run_attempt: 1,
  repository: { full_name: repo },
  head_repository: { full_name: repo },
  path: ".github/workflows/ci.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: main,
  status: "completed",
  conclusion: "success",
};
const jobs = names.map((name) => ({
  name,
  run_id: run.id,
  run_attempt: run.run_attempt,
  head_sha: main,
  status: "completed",
  conclusion: "success",
}));
const leaf = jobs.find(
  (job) => job.name === "Verify packed on macOS (Node 26)",
)!;
const sourcePath = "/actions/runs/12345";
const attemptJobs = (id: number, attempt: number) =>
  `/actions/runs/${id}/attempts/${attempt}/jobs`;
const liveRef = "/git/ref/heads/main";
const listRuns = "/actions/workflows/ci.yml/runs";
const collection = (
  key: string,
  rows: unknown[],
  page: string | null,
  split = 100,
) => ({
  total_count: rows.length,
  [key]: page === "2" ? rows.slice(split) : rows.slice(0, split),
});

function fixture() {
  let live = main;
  let source = run;
  let runs = [run];
  const calls: string[] = [];
  let jobPages = (path: string, page: string | null) => {
    if (path !== attemptJobs(source.id, source.run_attempt)) return undefined;
    return collection("jobs", jobs, page);
  };
  let api = (
    path: string,
    page: string | null,
    query: URLSearchParams,
  ): unknown => {
    if (path === sourcePath) return source;
    if (path === liveRef)
      return { ref: "refs/heads/main", object: { sha: live } };
    if (path === listRuns) {
      expect(query.get("branch")).toBe("main");
      expect(query.get("event")).toBe("workflow_dispatch");
      expect(query.get("head_sha")).toBe(live);
      return collection("workflow_runs", runs, page);
    }
    return jobPages(path, page);
  };
  const fetchRun: SourceFetch = (url, init) => {
    expect(init).toEqual({
      headers: { Authorization: "Bearer fixture" },
      redirect: "manual",
    });
    const { origin, pathname, searchParams } = new URL(url);
    expect(origin).toBe(env.GITHUB_API_URL);
    const prefix = `/repos/${repo}`;
    expect(pathname.startsWith(prefix + "/")).toBe(true);
    const path = pathname.slice(prefix.length);
    const page = searchParams.get("page");
    calls.push(page ? `${path}#${page}` : path);
    const data = api(path, page, searchParams);
    if (data === undefined) throw new Error("unexpected fixture request");
    return Promise.resolve(
      data instanceof Response ? data : Response.json(data),
    );
  };
  return {
    calls,
    live: (sha: string) => {
      live = sha;
    },
    source: (value: typeof run) => {
      source = value;
    },
    runs: (value: (typeof run)[]) => {
      runs = value;
    },
    jobs: (fn: typeof jobPages) => {
      jobPages = fn;
    },
    api: (fn: (next: typeof api) => typeof api) => {
      api = fn(api);
    },
    run: async (overrides: NodeJS.ProcessEnv = {}) => {
      const writes: string[] = [];
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        const code = await runSource(
          { ...env, ...overrides },
          fetchRun,
          (value) => writes.push(value),
        );
        return { code, writes, log: error.mock.calls.flat().join("\n") };
      } finally {
        error.mockRestore();
      }
    },
  };
}

test("release source accepts the exact expanded main jobs across pages", async () => {
  const f = fixture();
  const olderRuns = Array.from({ length: 100 }, (_, index) => ({
    ...run,
    id: index + 1,
    run_number: index + 1,
  }));
  const latest = { ...run, run_number: 101 };
  f.source(latest);
  f.runs([...olderRuns, latest]);
  const unrelated = Array.from({ length: 99 }, (_, index) => ({
    ...leaf,
    name: `Unrequired job ${index}`,
  }));
  f.jobs((path, page) =>
    path === attemptJobs(run.id, 1)
      ? collection("jobs", [...unrelated, ...jobs], page)
      : undefined,
  );
  expect(await f.run()).toEqual({
    code: 0,
    writes: [`source_sha=${main}\nmain_sha=${main}\n`],
    log: "",
  });
  expect(f.calls).toContain(`${listRuns}#2`);
  expect(f.calls).toContain(`${attemptJobs(run.id, 1)}#2`);
}, 1000);

test.each([
  ["missing", jobs.filter((job) => job !== leaf)],
  [
    "aggregate substituted",
    jobs.map((job) =>
      job === leaf ? { ...leaf, name: "Verify packed" } : job,
    ),
  ],
  [
    "skipped",
    jobs.map((job) =>
      job === leaf ? { ...leaf, conclusion: "skipped" } : job,
    ),
  ],
  [
    "cancelled",
    jobs.map((job) =>
      job === leaf ? { ...leaf, conclusion: "cancelled" } : job,
    ),
  ],
  [
    "scheduled",
    jobs.map((job) =>
      job === leaf ? { ...leaf, name: `packages / ${leaf.name}` } : job,
    ),
  ],
  ["duplicate", [...jobs, leaf]],
])(
  "release source refuses a %s platform leaf in otherwise green CI",
  async (_label, rows) => {
    const f = fixture();
    f.jobs((_path, page) => collection("jobs", rows, page));
    expect(await f.run()).toMatchObject({ code: 1, writes: [] });
  },
  1000,
);

test.each(
  macJobNames.flatMap((name) => [
    ["missing", name, jobs.filter((job) => job.name !== name)] as const,
    [
      "skipped",
      name,
      jobs.map((job) =>
        job.name === name ? { ...job, conclusion: "skipped" } : job,
      ),
    ] as const,
  ]),
)(
  "release source refuses %s Mac job %s",
  async (_state, name, rows) => {
    const f = fixture();
    f.jobs((_path, page) => collection("jobs", rows, page));
    const result = await f.run();
    expect(result).toMatchObject({ code: 1, writes: [] });
    expect(result.log).toContain(name);
  },
  1000,
);

test("release source refuses a dev full run even when all jobs look green", async () => {
  const f = fixture();
  const devRun = { ...run, head_branch: "dev" };
  f.source(devRun);
  f.runs([devRun]);
  const result = await f.run();
  expect(result).toMatchObject({ code: 1, writes: [] });
  expect(result.log).toContain("head_branch");
}, 1000);

test("release source refuses a dev gate on the same head", async () => {
  const f = fixture();
  f.jobs((_path, page) =>
    collection(
      "jobs",
      jobs.map((job) =>
        job.name === "CI Gate" ? { ...job, name: "CI Gate (dev)" } : job,
      ),
      page,
    ),
  );
  expect(await f.run()).toMatchObject({ code: 1, writes: [] });
}, 1000);

test("release source requires all jobs from the latest attempt", async () => {
  const f = fixture();
  const rerun = { ...run, run_attempt: 2 };
  f.source(rerun);
  f.runs([rerun]);
  f.jobs((path, page) => {
    if (path === attemptJobs(run.id, 1)) return collection("jobs", jobs, page);
    if (path === attemptJobs(run.id, 2))
      return collection("jobs", [{ ...leaf, run_attempt: 2 }], page);
  });
  expect(await f.run()).toMatchObject({ code: 1, writes: [] });
  expect(f.calls).toContain(`${attemptJobs(run.id, 2)}#1`);
  expect(f.calls).not.toContain(`${attemptJobs(run.id, 1)}#1`);
}, 1000);

test.each([
  ["later failed attempt", [{ ...run, run_attempt: 2, conclusion: "failure" }]],
  [
    "newer failed run",
    [run, { ...run, id: 12346, run_number: 56, conclusion: "failure" }],
  ],
  ["queued run", [{ ...run, status: "queued", conclusion: "" }]],
  ["in-progress run", [{ ...run, status: "in_progress", conclusion: "" }]],
  ["cancelled run", [{ ...run, conclusion: "cancelled" }]],
  ["nightly run", [{ ...run, event: "schedule" }]],
  ["pull request run", [{ ...run, event: "pull_request" }]],
  ["missing run", []],
])(
  "release source refuses a %s even when the supplied run looks green",
  async (_label, rows) => {
    const f = fixture();
    f.runs(rows);
    expect(await f.run()).toMatchObject({ code: 1, writes: [] });
  },
  1000,
);

test.each([
  ["push", { event: "push" }, "event"],
  ["pull request", { event: "pull_request" }, "event"],
  ["scheduled", { event: "schedule" }, "event"],
  ["package", { path: ".github/workflows/ci-packages.yml" }, "path"],
  ["nightly Mac", { path: ".github/workflows/ci-macos-nightly.yml" }, "path"],
  ["other branch", { head_branch: "topic" }, "head_branch"],
  ["other commit", { head_sha: historical }, "head_sha"],
  ["cancelled", { conclusion: "cancelled" }, "conclusion"],
])(
  "release source refuses a supplied %s run and names the mismatch",
  async (_label, patch, field) => {
    const f = fixture();
    f.source({ ...run, ...patch });
    const result = await f.run();
    expect(result).toMatchObject({ code: 1, writes: [] });
    expect(result.log).toContain(field);
  },
  1000,
);

test("release source says which run to start when none exists", async () => {
  const f = fixture();
  f.runs([]);
  expect(await f.run()).toEqual({
    code: 1,
    writes: [],
    log: "release source: missing full CI run started by hand on main",
  });
}, 1000);

test("release source refuses stale dispatch and source SHAs", async () => {
  const f = fixture();
  f.live(historical);
  expect(await f.run()).toMatchObject({ code: 1, writes: [] });
}, 1000);

test("release source fails closed on an API error while reading proof", async () => {
  const f = fixture();
  f.api(
    (next) => (path, page, query) =>
      path === attemptJobs(run.id, 1)
        ? new Response(null, { status: 503 })
        : next(path, page, query),
  );
  expect(await f.run()).toEqual({
    code: 1,
    writes: [],
    log: "release source: GitHub API HTTP 503",
  });
}, 1000);

test("release source refuses main advancing during the approval wait", async () => {
  const f = fixture();
  expect((await f.run()).code).toBe(0);
  f.live(historical);
  expect(await f.run({ APPROVED_MAIN_SHA: main })).toMatchObject({
    code: 1,
    writes: [],
  });
}, 1000);

test("release source refuses a rerun starting during proof collection", async () => {
  const f = fixture();
  f.jobs((_path, page) => {
    f.runs([{ ...run, run_attempt: 2, status: "queued", conclusion: "" }]);
    return collection("jobs", jobs, page);
  });
  expect(await f.run()).toMatchObject({ code: 1, writes: [] });
}, 1000);

test("recovery accepts the archived matrix and requires complete current proof", async () => {
  const f = fixture();
  const archived = { ...run, head_sha: historical };
  const current = { ...run, id: 12346, run_number: 56 };
  f.source(archived);
  f.runs([current]);
  const archivedJobs = [
    "Pack artifact",
    "CI Gate",
    "Verify (windows-latest, Node 24, tests, shard 1/3)",
  ].map((name) => ({ ...leaf, name, head_sha: historical }));
  f.jobs((path, page) =>
    collection(
      "jobs",
      path === attemptJobs(archived.id, 1)
        ? archivedJobs
        : jobs.map((job) => ({ ...job, run_id: current.id })),
      page,
    ),
  );
  const recovery = { READBACK_ONLY: "true" };
  expect(await f.run(recovery)).toEqual({
    code: 0,
    writes: [`source_sha=${historical}\nmain_sha=${main}\n`],
    log: "",
  });
  expect(f.calls).toContain(`${attemptJobs(archived.id, 1)}#1`);
  expect(f.calls).toContain(`${attemptJobs(current.id, 1)}#1`);
  f.runs([{ ...current, conclusion: "failure" }]);
  expect(await f.run(recovery)).toMatchObject({ code: 1, writes: [] });
  f.runs([current]);
  f.jobs((path, page) =>
    collection(
      "jobs",
      path === attemptJobs(archived.id, 1)
        ? archivedJobs.filter((job) => job.name !== "CI Gate")
        : jobs.map((job) => ({ ...job, run_id: current.id })),
      page,
    ),
  );
  expect(await f.run(recovery)).toMatchObject({ code: 1, writes: [] });
  expect(
    await f.run({ ...recovery, APPROVED_MAIN_SHA: historical }),
  ).toMatchObject({ code: 1, writes: [] });
}, 1000);
