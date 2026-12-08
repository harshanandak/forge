import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { resolveOutside } from "../../src/assembly/providers.ts";
import { laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";
import { gitFixtureDirectory } from "../fixtures/git-resolution.ts";
import {
  evidenceConsumerFixture,
  pr,
  refused,
  writes,
} from "./lane-evidence-consumer-driver.ts";

setDefaultTimeout(60_000);
const { setup, cleanTests, cleanTemplates } = evidenceConsumerFixture();
afterEach(cleanTests);
afterAll(cleanTemplates);

test.each([
  ["pass", "ready"],
  ["pending", "waiting"],
  ["", "waiting"],
  ["fail", "blocked"],
])(
  "ci-observe settles one native observation with checks %j",
  async (bucket, observation) => {
    const f = await setup();
    const out = await f.run("close-before-brief", bucket);
    expect(out.result).toEqual({
      status: "ci-observed",
      pr,
      head: f.context.head,
      observation,
      reservation: 1,
      revision: 2,
    });
    expect(out.exit).toBe(0);
    expect(out.stderr).toContain("ci-observe runtime cleanup failed");
    expect(out.data("pr.state")).toEqual([
      { input: { url: pr, head: f.context.head, branch: f.context.branch } },
    ]);
    expect(out.data("github").length).toBeGreaterThan(0);
    for (const binding of out.data("github"))
      expect(binding).toEqual({ host: "github.com", repo: "example/project" });
    expect(out.data("injected")).toEqual(["brief"]);
    expect(out.data("brief")).toHaveLength(1);
    expect(out.data("launch")).toEqual([]);
    expect(out.data("identity")).toHaveLength(6);
    expect(writes(out)).toMatchObject([
      { transition: "reserve", expectRevision: 0, generation: f.generation() },
      {
        transition: "settle",
        expectRevision: 1,
        reservation: 1,
        result: "observed",
      },
    ]);
    expect(f.show().evidence).toMatchObject({
      revision: 2,
      value: {
        phase: "settled",
        actions: 1,
        reviewRounds: 0,
        ciFixRounds: 0,
        result: "observed",
      },
    });
  },
);

test("closed action refuses before discovery with an armed launch observer", async () => {
  const f = await setup();
  const { context } = f;
  const valid = { kind: "ci-observe", pr, generation: f.cli.generation };
  const probe = await f.run("probe", "", {
    context,
    step: { ...valid, argv: ["invalid"] },
  });
  expect(probe.data("launch")).toEqual([undefined]);
  for (const extra of [
    { result: "PASS" },
    { env: { GH_REPO: "otro" } },
    { action: {} },
    { argv: [] },
  ]) {
    const out = await f.run("", "", { context, step: { ...valid, ...extra } });
    expect(out.result).toMatchObject({
      status: "refused",
      code: "INPUT_INVALID",
    });
    expect(out.exit).toBe(2);
    for (const event of ["git", "issue.show", "identity", "launch", "brief"])
      expect(out.data(event)).toEqual([]);
  }
  const missing = await f.run("", "", {
    context,
    step: { kind: valid.kind, pr },
  });
  expect(missing.result).toMatchObject({
    status: "refused",
    code: "INPUT_INVALID",
  });
  expect(missing.data("git")).toEqual([]);
});

test("ci-observe refuses PR identity mismatches before reserve", async () => {
  const f = await setup();
  const faults = [
    ["url", "pr"],
    ["number", "pr"],
    ["base", "pr"],
    ["fork", "pr"],
    ["branch", "pr"],
    ["draft", "pr"],
    ["closed", "pr"],
    ["origin", "pr.origin"],
    ["push-origin", "pr.origin"],
  ] as const;
  const workspace = f.context.workspace;
  const remote = laneGit(["remote", "get-url", "origin"], workspace);
  for (const [fault, field] of faults) {
    if (fault === "origin" || fault === "push-origin")
      laneGit(
        [
          "remote",
          "set-url",
          ...(fault === "push-origin" ? ["--push"] : []),
          "origin",
          "https://github.com/foreign/project.git",
        ],
        workspace,
      );
    const out = await f.run(fault);
    refused(out, "pr-preflight", "PR_IDENTITY_MISMATCH");
    expect(out.result.field).toBe(field);
    expect(out.data("identity")).toHaveLength(field === "pr.origin" ? 0 : 1);
    expect(writes(out)).toEqual([]);
    expect(out.data("pr.state")).toEqual([]);
    expect(f.show().evidence).toBeUndefined();
    if (fault === "origin" || fault === "push-origin") {
      laneGit(["remote", "set-url", "origin", remote], workspace);
      laneGit(["remote", "set-url", "--push", "origin", remote], workspace);
      expect(laneGit(["remote", "get-url", "origin"], workspace)).toBe(remote);
      expect(
        laneGit(["remote", "get-url", "--push", "origin"], workspace),
      ).toBe(remote);
    }
  }
});

test.each([
  ["head", "CONTEXT_MISMATCH", "head"],
  ["branch", "CONTEXT_MISMATCH", "branch"],
  ["dirty", "WORKTREE_DIRTY", "workspace"],
  ["workspace", "CONTEXT_MISMATCH", "workspace"],
  ["stop", "LANE_STOPPED", "control"],
  ["release", "LEASE_NOT_HELD", "lease"],
  ["holder", "LEASE_NOT_HELD", "lease"],
  ["expired", "LEASE_EXPIRED", "lease"],
])(
  "ci-observe rechecks %s immediately before reserve",
  async (fault, code, field) => {
    const f = await setup();
    const out = await f.run("before-" + fault);
    refused(out, "reserve", code);
    expect(out.result.field).toBe(field);
    expect(out.data("injected")).toEqual([fault]);
    expect(writes(out)).toEqual([]);
    expect(out.data("pr.state")).toEqual([]);
    expect(f.show().evidence).toBeUndefined();
  },
);

test("ci-observe refuses a stale pinned generation", async () => {
  const f = await setup();
  const out = await f.run("", "", {
    context: f.context,
    step: { kind: "ci-observe", pr, generation: f.cli.generation + 1 },
  });
  refused(out, "authority", "LEASE_STALE");
  expect(out.data("lane.show")).toHaveLength(1);
  expect(writes(out)).toEqual([]);
  expect(f.show().evidence).toBeUndefined();
});

test.each([
  ["calls", "ci-observe", "observed"],
  ["reviewRounds", "gate", "PASS"],
  ["ciFixRounds", "reserve-fix", "reserved"],
  ["activeHours", "ci-observe", "observed"],
])(
  "ci-observe pauses at an exhausted %s budget",
  async (budget, kind, result) => {
    const f = await setup({ [budget]: budget === "activeHours" ? 0.00001 : 1 });
    await f.seed(kind, result);
    const before = f.show().evidence;
    const out = await f.run();
    refused(out, "reserve", "INPUT_CONFLICT", "paused");
    expect(writes(out)).toMatchObject([
      { transition: "reserve", expectRevision: 2 },
    ]);
    expect(out.data("pr.state")).toEqual([]);
    expect(f.show().evidence).toEqual(before);
  },
);

test("ci-observe settles its last allowed call", async () => {
  const f = await setup({ calls: 1 });
  const out = await f.run();
  expect(out.result.status).toBe("ci-observed");
  expect(out.data("committed")).toEqual([1, 2]);
  expect(f.show().evidence).toMatchObject({
    revision: 2,
    value: { actions: 1, phase: "settled" },
  });
});

test.each(["owning checkout", "separate checkout", "separate linked worktree"])(
  "ci-observe skips the GitHub CLI in the %s in favor of the installed one",
  async (kind) => {
    const f = await setup(undefined, gitFixtureDirectory("forge-ci-observe-"));
    const foreign = kind !== "owning checkout";
    const checkout = foreign ? join(f.cli.repo, "..", "foreign") : f.cli.repo;
    const checkoutBin = join(checkout, foreign ? "bin" : ".git");
    if (foreign) {
      const linked = kind === "separate linked worktree";
      if (linked) {
        const owner = join(checkout, "..", "foreign-owner");
        laneGit(["clone", "--quiet", f.cli.repo, owner], f.cli.repo);
        laneGit(["worktree", "add", "--detach", checkout], owner);
      } else laneGit(["init", "--initial-branch=main", checkout], f.cli.repo);
      mkdirSync(checkoutBin);
    }
    const candidate = join(
      checkoutBin,
      process.platform === "win32" ? "gh.exe" : "gh",
    );
    writeFileSync(candidate, "fixture executable; run is mocked", {
      mode: 0o755,
    });
    const port = createProcessPort();
    const candidateEnv = { PATH: checkoutBin, PATHEXT: ".EXE" };
    expect(resolveOutside(port, "gh", candidateEnv, [])).toEqual({
      kind: "resolved",
      path: realpathSync(candidate),
    });
    expect(resolveOutside(port, "gh", candidateEnv, [checkout]).kind).toBe(
      "unavailable",
    );
    const pathKey =
      Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ??
      "PATH";
    const path = [
      checkoutBin,
      dirname(process.execPath),
      process.env[pathKey],
    ].join(delimiter);
    const out = await f.run(
      foreign ? "other-gh" : "repo-gh",
      "pass",
      undefined,
      {
        [pathKey]: path,
        GH_TOKEN: "fixture-auth",
      },
    );
    expect(out.result.status).toBe("ci-observed");
    expect(out.data("identity")).toHaveLength(6);
    expect(out.data("checkout-gh")).toEqual([]);
  },
);

test("ci-observe keeps a configured auth directory on GitHub calls only", async () => {
  const f = await setup();
  const config = join(f.cli.repo, "..", "gh-config");
  mkdirSync(config);
  const out = await f.run("", "pass", undefined, { GH_CONFIG_DIR: config });
  expect(out.result.status).toBe("ci-observed");
  expect(out.data("identity")).toHaveLength(6);
  expect(out.data("github-config")).toHaveLength(6 + out.data("github").length);
  expect(new Set(out.data("github-config"))).toEqual(new Set([config]));
  expect(out.data("git-config")).toEqual([]);
});

test.each(["project/", "project.git/"])(
  "ci-observe accepts a matching origin ending in %s",
  async (suffix) => {
    const f = await setup();
    laneGit(
      ["remote", "set-url", "origin", `https://github.com/example/${suffix}`],
      f.context.workspace,
    );
    const out = await f.run();
    expect(out.result.status).toBe("ci-observed");
    expect(writes(out)).toHaveLength(2);
  },
);
