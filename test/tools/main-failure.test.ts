import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { parseCommand } from "../../cloud/src/issue-commands.ts";
import { preflight, report } from "../../tools/ci/main-failure.ts";

setDefaultTimeout(1_000);

const repo = { full_name: "harshanandak/forge", default_branch: "main" };
const completed = "2026-12-02T10:00:00Z";
const now = Date.parse("2026-12-02T11:00:00Z");
const run = {
  id: 101,
  run_attempt: 1,
  repository: repo,
  head_repository: repo,
  head_branch: "main",
  head_sha: "b".repeat(40),
  path: ".github/workflows/ci.yml@refs/heads/main",
  event: "push",
  status: "completed",
  conclusion: "failure",
  updated_at: completed,
};
const env = {
  GITHUB_REPOSITORY: repo.full_name,
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_run",
  GH_TOKEN: "fake-github",
  FORGE_CI_DEVICE_TOKEN: "fake-device",
  FORGE_CI_CLOUD_URL: "https://forge.invalid",
  FORGE_CI_CLOUD_PROJECT: "forge",
};
const event = { action: "completed", repository: repo, workflow_run: run };
test("dev push failures are admitted from the trusted main reporter", () => {
  const dev = {
    ...run,
    head_branch: "dev",
    path: ".github/workflows/ci.yml@refs/heads/dev",
  };
  expect(preflight(env, { ...event, workflow_run: dev })).toEqual(dev);
  expect(() =>
    preflight(env, {
      ...event,
      workflow_run: { ...dev, event: "pull_request" },
    }),
  ).toThrow();
}, 1000);
const scheduled = { ...env, GITHUB_EVENT_NAME: "schedule" };
const jobsPath = "/actions/runs/101/attempts/1/jobs";
const marker = "ci-main-run:101:1";
const page = (key: string, rows: unknown[], total = rows.length) => ({
  [key]: rows,
  total_count: total,
});

interface Command {
  op: string;
  requestId: string;
  context: object;
  input: {
    id?: string;
    title?: string;
    body?: string;
    labels?: string[];
    kind?: string;
  };
}

function inRange(
  created: string | null,
  item: { created_at?: string; updated_at: string },
) {
  if (!created) return true;
  const time = Date.parse(item.created_at ?? item.updated_at);
  if (created.startsWith(">=")) return time >= Date.parse(created.slice(2));
  const [start, end] = created.split("..");
  return time >= Date.parse(start ?? "") && time <= Date.parse(end ?? "");
}

function fake(
  github: (url: URL) => unknown = (url) =>
    url.pathname.endsWith(jobsPath) ? page("jobs", []) : run,
) {
  const calls: Command[] = [];
  const paths: string[] = [];
  const store: Command["input"][] = [];
  const state = {
    calls,
    paths,
    store,
    drop: "",
    showWrong: false,
    truncate: false,
    refusal: false,
    fetch: async (href: string, init: RequestInit) => {
      const url = new URL(href);
      if (url.origin === "https://api.github.com") {
        paths.push(url.pathname + url.search);
        return Response.json(github(url));
      }
      expect(href).toBe("https://forge.invalid/p/forge/command");
      const body = await new Request(href, init).text();
      const command = JSON.parse(body) as Command;
      calls.push(command);
      try {
        parseCommand(body, { device: "ci-main-failure", project: "forge" });
      } catch {
        return Response.json({ ok: false }, { status: 400 });
      }
      let result: unknown;
      switch (command.op) {
        case "issue.list": {
          const filters = command.input.labels;
          if (!Array.isArray(filters) || filters.length !== 1)
            return Response.json({ ok: false }, { status: 400 });
          result = {
            items: store.filter(({ labels }) =>
              filters.every((filter) => labels?.includes(filter)),
            ),
            truncated: state.truncate,
          };
          break;
        }
        case "issue.create":
          if (state.refusal)
            return Response.json(
              { ok: false, error: "private server text" },
              { status: 403 },
            );
          if (state.drop === "before") throw new Error("lost before commit");
          result = { ...command.input, id: `forge-${42 + store.length}` };
          store.push(result as Command["input"]);
          if (state.drop === "after") throw new Error("lost after commit");
          break;
        case "issue.show":
          result = state.showWrong
            ? { ...store[0], id: "forge-99" }
            : store.find(({ id }) => id === command.input.id);
          break;
        default:
          throw new Error("unexpected command");
      }
      return Response.json({
        ok: true,
        op: command.op,
        status: "OK",
        result,
        warnings: [],
      });
    },
  };
  return state;
}

const unconfigured = {
  ...env,
  FORGE_CI_DEVICE_TOKEN: "",
  FORGE_CI_CLOUD_URL: "",
  FORGE_CI_CLOUD_PROJECT: "",
};

async function consoleLines(run: () => Promise<unknown>) {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    await run();
  } finally {
    log.mockRestore();
  }
  return lines;
}

test("only the exact repository, default ref, source workflow and source event are admitted", () => {
  preflight(env, event);
  preflight(env, {
    ...event,
    workflow_run: {
      ...run,
      path: ".github/workflows/ci-macos-nightly.yml",
      event: "schedule",
      conclusion: "cancelled",
    },
  });
  preflight(scheduled, {});

  for (const [scope, payload] of [
    [{ ...env, GITHUB_REPOSITORY: "Harshanandak/forge" }, event],
    [{ ...env, GITHUB_REF: "refs/pull/9/merge" }, event],
    [env, { ...event, repository: { ...repo, default_branch: "trunk" } }],
    [{ ...env, GITHUB_EVENT_NAME: "pull_request" }, event],
    [env, { ...event, action: "requested" }],
    ...[
      { head_branch: "Main" },
      { repository: { full_name: "somebody/forge" } },
      { head_repository: { full_name: "somebody/forge" } },
      { event: "pull_request" },
      { path: ".github/workflows/ci.yml@refs/pull/9/merge" },
      { path: ".github/workflows/other.yml" },
      { path: ".github/workflows/ci-macos-nightly.yml" },
      { status: "in_progress" },
      { conclusion: "success" },
    ].map(
      (patch) =>
        [env, { ...event, workflow_run: { ...run, ...patch } }] as const,
    ),
  ] as const) {
    expect(() => preflight(scope, payload)).toThrow(
      /outside the admitted scope/,
    );
  }
});

test("refused scope and missing credential fail before any transport call", async () => {
  const transport = fake();
  await expect(
    report(
      { ...env, GITHUB_REF: "refs/pull/1/merge" },
      event,
      transport.fetch,
      now,
    ),
  ).rejects.toThrow(/scope/);
  await expect(
    report({ ...env, FORGE_CI_DEVICE_TOKEN: "" }, event, transport.fetch, now),
  ).rejects.toThrow(/FORGE_CI_DEVICE_TOKEN is missing/);
  expect(transport.paths).toEqual([]);
  expect(transport.calls).toEqual([]);
});

test("an unconfigured reporter skips with one notice and no transport", async () => {
  const transport = fake();
  const lines = await consoleLines(async () => {
    await report(unconfigured, event, transport.fetch, now);
  });
  expect(lines).toEqual([
    "::notice::Main CI failure reporter is not configured; skipping",
  ]);
  expect(transport.paths).toEqual([]);
  expect(transport.calls).toEqual([]);
});

test("a wrong-scope event is refused before the unconfigured skip", async () => {
  const transport = fake();
  let failure: unknown;
  const lines = await consoleLines(async () => {
    failure = await report(
      { ...unconfigured, GITHUB_REF: "refs/pull/1/merge" },
      event,
      transport.fetch,
      now,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
  });
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toMatch(/outside the admitted scope/);
  expect(lines).toEqual([]);
  expect(transport.paths).toEqual([]);
  expect(transport.calls).toEqual([]);
});

test("ambiguous retries rebuild identical request fields and look up committed issues after token rotation", async () => {
  const transport = fake();
  transport.drop = "before";
  await expect(report(env, event, transport.fetch, now)).rejects.toThrow(
    /issue.create/,
  );
  transport.drop = "after";
  await expect(report(env, event, transport.fetch, now + 1000)).rejects.toThrow(
    /issue.create/,
  );
  const creates = transport.calls.filter(({ op }) => op === "issue.create");
  expect(creates).toHaveLength(2);
  expect(creates[0]).toEqual(creates[1]);
  expect(creates[0]?.requestId).toBe(
    "ci-main-failure:harshanandak.forge:101:1",
  );
  transport.drop = "";
  await report(
    { ...env, FORGE_CI_DEVICE_TOKEN: "rotated-device" },
    event,
    transport.fetch,
    now + 2000,
  );
  await report(env, event, transport.fetch, now + 3000);
  expect(transport.store).toHaveLength(1);
  expect(transport.calls.slice(-4).map(({ op }) => op)).toEqual([
    "issue.list",
    "issue.show",
    "issue.list",
    "issue.show",
  ]);
});

test("a refusal, incomplete marker search, or mismatched readback makes the reporter fail", async () => {
  const transport = fake();
  transport.truncate = true;
  await expect(report(env, event, transport.fetch, now)).rejects.toThrow(
    /marker search/,
  );
  expect(transport.calls.map(({ op }) => op)).toEqual(["issue.list"]);
  transport.truncate = false;
  transport.refusal = true;
  await expect(report(env, event, transport.fetch, now)).rejects.toThrow(
    /issue.create.*403/,
  );
  transport.refusal = false;
  transport.showWrong = true;
  await expect(report(env, event, transport.fetch, now)).rejects.toThrow(
    /readback/,
  );
  expect(transport.store).toHaveLength(1);
});

test("every red job from the exact attempt is reported across pages", async () => {
  const firstJobs = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    name: i === 0 ? "Failed Linux" : "Successful job",
    conclusion: i === 0 ? "failure" : "success",
  }));
  const transport = fake((url) => {
    if (!url.pathname.endsWith(jobsPath)) return run;
    return page(
      "jobs",
      url.searchParams.get("page") === "1"
        ? firstJobs
        : [
            { id: 101, name: "Cancelled macOS", conclusion: "cancelled" },
            { id: 102, name: "Failed Windows", conclusion: "failure" },
          ],
      102,
    );
  });
  await report(env, event, transport.fetch, now);
  const created = transport.store[0];
  expect(created?.kind).toBe("bug");
  expect(created?.labels).toEqual([
    "p1",
    "area:ci",
    "ci-main-breakage",
    marker,
  ]);
  for (const line of [
    "Failed Linux (failure)",
    "Cancelled macOS (cancelled)",
    "Failed Windows (failure)",
    run.head_sha,
    "https://github.com/harshanandak/forge/actions/runs/101/attempts/1",
    "2026-12-03T10:00:00.000Z",
  ])
    expect(created?.body).toContain(line);
  expect(created?.body).not.toContain("Successful job");
});

test("an incomplete jobs page fails before issue creation", async () => {
  const transport = fake((url) =>
    url.pathname.endsWith(jobsPath) ? page("jobs", [], 1) : run,
  );
  await expect(report(env, event, transport.fetch, now)).rejects.toThrow(
    /incomplete.*jobs/i,
  );
  expect(transport.store).toEqual([]);
});

test("reconciliation covers a failed first attempt under a green rerun and the nightly caller", async () => {
  const nightly = {
    ...run,
    id: 202,
    path: ".github/workflows/ci-macos-nightly.yml",
    event: "schedule",
    conclusion: "cancelled",
  };
  const green = { ...run, run_attempt: 2, conclusion: "success" };
  const transport = fake((url) => {
    const path = url.pathname;
    const created = url.searchParams.get("created");
    if (path.endsWith("/ci.yml/runs"))
      return page(
        "workflow_runs",
        [green].filter((item) => inRange(created, item)),
      );
    if (path.endsWith("/ci-macos-nightly.yml/runs"))
      return page(
        "workflow_runs",
        [nightly].filter((item) => inRange(created, item)),
      );
    if (path.endsWith("/jobs")) return page("jobs", []);
    if (path.endsWith("/101/attempts/2")) return green;
    if (path.endsWith("/202/attempts/1")) return nightly;
    return run;
  });
  await report(scheduled, { repository: repo }, transport.fetch, now);
  const sources = transport.paths
    .filter((path) => path.includes("/workflows/"))
    .map((path) => new URL(path, "https://api.github.com").searchParams);
  const expectedTargets = [
    ["main", "push"],
    ["main", "schedule"],
    ["dev", "push"],
    ["dev", "workflow_dispatch"],
  ] as const;
  expect(sources).toHaveLength(expectedTargets.length * 4);
  for (const [index, [branch, event]] of expectedTargets.entries()) {
    const group = sources.slice(index * 4, index * 4 + 4);
    expect(group.map((query) => query.get("branch"))).toEqual([
      branch,
      branch,
      branch,
      branch,
    ]);
    expect(group.map((query) => query.get("event"))).toEqual([
      event,
      event,
      event,
      event,
    ]);
    const ranges = group.map((query) => query.get("created") ?? "");
    expect(ranges.at(-1)?.startsWith(">=")).toBe(true);
    let expectedStart = Date.parse("2026-10-31T11:00:00Z");
    for (const range of ranges.slice(0, -1)) {
      const [start = "", end = ""] = range.split("..");
      expect(Date.parse(start)).toBe(expectedStart);
      expectedStart = Date.parse(end) + 1_000;
    }
    expect(Date.parse(ranges.at(-1)?.slice(2) ?? "")).toBe(expectedStart);
    expect(expectedStart).toBeLessThan(now);
  }
  expect(transport.store.map(({ labels }) => labels?.at(-1))).toEqual([
    marker,
    "ci-main-run:202:1",
  ]);
});

test("reconciliation rejects incomplete run pagination", async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({
    ...run,
    id: i + 1000,
  }));
  const transport = fake((url) =>
    page(
      "workflow_runs",
      url.searchParams.get("page") === "1" ? first : [first[0]],
      101,
    ),
  );
  await expect(
    report(scheduled, { repository: repo }, transport.fetch, now),
  ).rejects.toThrow(/incomplete.*workflow_runs/i);
  expect(transport.store).toEqual([]);
});

test("a cancelled main run superseded by a newer run files no issue", async () => {
  const cancelled = {
    ...run,
    conclusion: "cancelled",
    run_number: 5,
    created_at: "2026-12-02T09:00:00Z",
  };
  const newerRun = {
    ...cancelled,
    id: 102,
    run_number: 6,
    created_at: "2026-12-02T10:30:00Z",
    updated_at: "2026-12-02T10:45:00Z",
    conclusion: "success",
    head_sha: "c".repeat(40),
  };
  const transport = fake((url) => {
    if (url.pathname.endsWith("/workflows/ci.yml/runs"))
      return page("workflow_runs", [cancelled, newerRun]);
    return cancelled;
  });
  await report(
    env,
    { ...event, workflow_run: cancelled },
    transport.fetch,
    now,
  );
  expect(transport.store).toEqual([]);
  expect(transport.calls).toEqual([]);
});

test("the latest cancelled main run still files an issue", async () => {
  const cancelled = {
    ...run,
    conclusion: "cancelled",
    run_number: 5,
    created_at: "2026-12-02T09:00:00Z",
  };
  const older = {
    ...cancelled,
    id: 100,
    run_number: 4,
    created_at: "2026-12-02T08:00:00Z",
    head_sha: "d".repeat(40),
  };
  const transport = fake((url) => {
    if (url.pathname.endsWith("/workflows/ci.yml/runs"))
      return page("workflow_runs", [older, cancelled]);
    if (url.pathname.endsWith(jobsPath)) return page("jobs", []);
    return cancelled;
  });
  await report(
    env,
    { ...event, workflow_run: cancelled },
    transport.fetch,
    now,
  );
  expect(transport.store).toHaveLength(1);
  expect(transport.store[0]?.labels?.at(-1)).toBe(marker);
  expect(transport.store[0]?.title).toContain(
    "Main CI cancelled: run 101, attempt 1",
  );
});

test("a failed main run still files an issue when a newer run exists", async () => {
  const failed = {
    ...run,
    run_number: 5,
    created_at: "2026-12-02T09:00:00Z",
  };
  const newerRun = {
    ...failed,
    id: 102,
    run_number: 6,
    created_at: "2026-12-02T10:30:00Z",
    updated_at: "2026-12-02T10:45:00Z",
    conclusion: "success",
    head_sha: "c".repeat(40),
  };
  const transport = fake((url) => {
    if (url.pathname.endsWith("/workflows/ci.yml/runs"))
      return page("workflow_runs", [failed, newerRun]);
    if (url.pathname.endsWith(jobsPath)) return page("jobs", []);
    return failed;
  });
  await report(env, { ...event, workflow_run: failed }, transport.fetch, now);
  expect(transport.store).toHaveLength(1);
  expect(transport.store[0]?.title).toContain(
    "Main CI failure: run 101, attempt 1",
  );
  expect(transport.paths.some((path) => path.includes("/workflows/"))).toBe(
    false,
  );
});

test("reconciliation skips a superseded cancelled run", async () => {
  const cancelled = {
    ...run,
    conclusion: "cancelled",
    run_number: 5,
    created_at: "2026-12-02T09:00:00Z",
  };
  const newerRun = {
    ...cancelled,
    id: 102,
    run_number: 6,
    created_at: "2026-12-02T10:30:00Z",
    updated_at: "2026-12-02T10:45:00Z",
    conclusion: "success",
    head_sha: "c".repeat(40),
  };
  const transport = fake((url) => {
    const path = url.pathname;
    const created = url.searchParams.get("created");
    if (path.endsWith("/ci.yml/runs"))
      return page(
        "workflow_runs",
        [cancelled, newerRun].filter((item) => inRange(created, item)),
      );
    if (path.endsWith("/ci-macos-nightly.yml/runs"))
      return page("workflow_runs", []);
    if (path.endsWith("/101/attempts/1")) return cancelled;
    if (path.endsWith("/102/attempts/1")) return newerRun;
    return run;
  });
  await report(scheduled, { repository: repo }, transport.fetch, now);
  expect(transport.store).toEqual([]);
  expect(transport.calls.filter(({ op }) => op === "issue.create")).toEqual([]);
});

test("reconciliation files the latest cancelled run", async () => {
  const cancelled = {
    ...run,
    conclusion: "cancelled",
    run_number: 5,
    created_at: "2026-12-02T09:00:00Z",
  };
  const transport = fake((url) => {
    const path = url.pathname;
    const created = url.searchParams.get("created");
    if (path.endsWith("/ci.yml/runs"))
      return page(
        "workflow_runs",
        [cancelled].filter((item) => inRange(created, item)),
      );
    if (path.endsWith("/ci-macos-nightly.yml/runs"))
      return page("workflow_runs", []);
    if (path.endsWith("/jobs")) return page("jobs", []);
    if (path.endsWith("/101/attempts/1")) return cancelled;
    return run;
  });
  await report(scheduled, { repository: repo }, transport.fetch, now);
  expect(transport.store).toHaveLength(1);
  expect(transport.store[0]?.labels?.at(-1)).toBe(marker);
});

const full = {
  ...run,
  head_branch: "dev",
  event: "workflow_dispatch",
  path: ".github/workflows/ci.yml@refs/heads/dev",
};

function sweepRuns(...runs: (typeof run)[]) {
  return fake((url) => {
    if (url.pathname.endsWith("/runs")) {
      const created = url.searchParams.get("created");
      return page(
        "workflow_runs",
        runs.filter((item) => inRange(created, item)),
      );
    }
    if (url.pathname.endsWith("/jobs")) return page("jobs", []);
    return runs.find(({ id }) =>
      url.pathname.endsWith(`/runs/${id}/attempts/1`),
    );
  });
}

test("two sweeps report a failed full dev run once despite a green push at the same commit", async () => {
  const transport = sweepRuns(full, {
    ...full,
    id: 102,
    event: "push",
    conclusion: "success",
  });
  await report(scheduled, {}, transport.fetch, now);
  await report(scheduled, {}, transport.fetch, now);
  expect(transport.store.map(({ title }) => title)).toEqual([
    "Dev full CI failure: run 101, attempt 1",
  ]);
  expect(transport.calls.filter(({ op }) => op === "issue.list")).toHaveLength(
    2,
  );
}, 30_000);

test("an overlong main run list fails the sweep but still files the failed full dev run", async () => {
  const transport = fake((url) => {
    if (url.pathname.endsWith("/jobs")) return page("jobs", []);
    if (!url.pathname.endsWith("/runs")) return full;
    return url.searchParams.get("branch") === "main"
      ? page("workflow_runs", Array(100).fill(run), 1_250)
      : page("workflow_runs", [full]);
  });
  await expect(report(scheduled, {}, transport.fetch, now)).rejects.toThrow(
    /incomplete.*workflow_runs/i,
  );
  expect(transport.store.map(({ title }) => title)).toEqual([
    "Dev full CI failure: run 101, attempt 1",
  ]);
}, 30_000);

test("only a later run of the same event supersedes a dev cancellation", async () => {
  for (const [source, other] of [
    ["workflow_dispatch", "push"],
    ["push", "workflow_dispatch"],
  ] as const) {
    const cancelled = { ...full, event: source, conclusion: "cancelled" };
    const green = { ...full, id: 102, event: other, conclusion: "success" };
    const mixed = sweepRuns(cancelled, green);
    await report(scheduled, {}, mixed.fetch, now);
    expect(mixed.store.map(({ labels }) => labels?.at(-1))).toEqual([marker]);
    const recovered = sweepRuns(cancelled, { ...green, event: source });
    await report(scheduled, {}, recovered.fetch, now);
    expect(recovered.store).toEqual([]);
  }
}, 30_000);

test("the sweep ignores successful full runs and dispatches outside dev CI", async () => {
  const transport = sweepRuns(
    { ...full, conclusion: "success" },
    { ...run, id: 102, event: full.event },
    {
      ...full,
      id: 103,
      head_branch: "feature",
      path: ".github/workflows/ci.yml",
    },
    { ...full, id: 104, path: ".github/workflows/ci-macos-nightly.yml" },
  );
  await report(scheduled, {}, transport.fetch, now);
  expect(transport.calls).toEqual([]);
  expect(
    transport.paths.filter((path) => path.includes("/attempts/")),
  ).toHaveLength(1);
  expect(() => preflight(env, { ...event, workflow_run: full })).toThrow(
    /scope/,
  );
}, 30_000);

test("the immediate dev push reporter rejects a dispatch attempt and ignores a newer full run", async () => {
  const push = { ...full, event: "push", conclusion: "cancelled" };
  const trigger = { ...event, workflow_run: push };
  const mismatch = fake(() => full);
  await expect(report(env, trigger, mismatch.fetch, now)).rejects.toThrow(
    /Unexpected GitHub run identity/,
  );
  expect(mismatch.calls).toEqual([]);
  const transport = sweepRuns(push, {
    ...full,
    id: 102,
    conclusion: "success",
  });
  await report(env, trigger, transport.fetch, now);
  expect(transport.store.map(({ title }) => title)).toEqual([
    "Dev CI cancelled: run 101, attempt 1",
  ]);
}, 30_000);

test("a 1,250-run main window split across slices passes and files an old rerun failure", async () => {
  const rerun = {
    ...run,
    id: 500,
    created_at: "2026-11-01T10:00:00Z",
    updated_at: completed,
    conclusion: "failure",
  };
  const sliceCounts = [
    { created_at: "2026-11-01T10:00:00Z", count: 300 },
    { created_at: "2026-11-10T10:00:00Z", count: 350 },
    { created_at: "2026-11-18T10:00:00Z", count: 300 },
    { created_at: "2026-11-28T10:00:00Z", count: 300 },
  ];
  let nextId = 1_000;
  const allMainRuns = sliceCounts.flatMap(({ created_at, count }, slice) =>
    Array.from({ length: count }, (_, index) =>
      slice === 0 && index === 0
        ? rerun
        : {
            ...run,
            id: nextId++,
            created_at,
            updated_at: "2026-11-20T10:00:00Z",
            conclusion: "success",
          },
    ),
  );
  expect(allMainRuns).toHaveLength(1_250);
  const transport = fake((url) => {
    if (url.pathname.endsWith("/runs/500/attempts/1")) return rerun;
    if (url.pathname.endsWith("/runs/500/attempts/1/jobs"))
      return page("jobs", []);
    if (!url.pathname.endsWith("/runs")) return run;
    if (
      url.searchParams.get("branch") !== "main" ||
      url.searchParams.get("event") !== "push"
    )
      return page("workflow_runs", []);
    const created = url.searchParams.get("created");
    const matching = allMainRuns.filter((item) => inRange(created, item));
    const pageNumber = Number(url.searchParams.get("page") ?? "1");
    const start = (pageNumber - 1) * 100;
    return page(
      "workflow_runs",
      matching.slice(start, start + 100),
      matching.length,
    );
  });
  await report(scheduled, { repository: repo }, transport.fetch, now);
  expect(transport.store.map(({ labels }) => labels?.at(-1))).toEqual([
    "ci-main-run:500:1",
  ]);
}, 30_000);

test("a cancelled run in an older slice is dropped when a newer run sits in a later slice", async () => {
  const cancelled = {
    ...run,
    conclusion: "cancelled",
    run_number: 5,
    created_at: "2026-11-10T10:00:00Z",
    updated_at: completed,
  };
  const newerRun = {
    ...run,
    id: 102,
    conclusion: "success",
    run_number: 6,
    created_at: "2026-11-28T10:00:00Z",
    updated_at: completed,
    head_sha: "c".repeat(40),
  };
  const transport = sweepRuns(cancelled, newerRun);
  await report(scheduled, { repository: repo }, transport.fetch, now);
  expect(transport.store).toEqual([]);
  expect(transport.calls.filter(({ op }) => op === "issue.create")).toEqual([]);
}, 30_000);

test("a cancelled run is compared through a separate query when a range cannot be read", async () => {
  const cancelled = {
    ...run,
    conclusion: "cancelled",
    run_number: 5,
    created_at: "2026-11-10T10:00:00Z",
  };
  const newerRun = {
    ...run,
    id: 102,
    conclusion: "success",
    run_number: 6,
    created_at: "2026-11-28T10:00:00Z",
  };
  for (const newerReadable of [true, false]) {
    const transport = fake((url) => {
      if (url.pathname.endsWith("/jobs")) return page("jobs", []);
      if (!url.pathname.endsWith("/runs")) return cancelled;
      const created = url.searchParams.get("created") ?? "";
      if (
        url.searchParams.get("branch") !== "main" ||
        url.searchParams.get("event") !== "push"
      )
        return page("workflow_runs", []);
      if (created === ">=2026-11-10T10:00:00.000Z" && newerReadable)
        return page("workflow_runs", [cancelled, newerRun]);
      if (created.startsWith(">=")) return page("workflow_runs", [], 1_250);
      return page(
        "workflow_runs",
        [cancelled].filter((item) => inRange(created, item)),
      );
    });
    await expect(report(scheduled, {}, transport.fetch, now)).rejects.toThrow(
      /incomplete.*workflow_runs/i,
    );
    expect(transport.store).toEqual([]);
  }
}, 30_000);

test("a run with a malformed time fails the sweep but the other failed runs are still filed", async () => {
  const malformed = {
    ...full,
    id: 102,
    created_at: completed,
    updated_at: "unknown",
  };
  const transport = sweepRuns(malformed, full);
  await expect(report(scheduled, {}, transport.fetch, now)).rejects.toThrow();
  expect(transport.store.map(({ labels }) => labels?.at(-1))).toEqual([marker]);
}, 30_000);
