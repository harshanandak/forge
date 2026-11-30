import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessPort } from "../../src/adapters/process/index.ts";
import { resolveOutside } from "../../src/assembly/providers.ts";
import type { LeaseRecord } from "../../src/generated/types.ts";
import { laneCli, laneGit } from "../blocks/l7-work/lane-repository-fixture.ts";
import { gitFixtureDirectory } from "../fixtures/git-resolution.ts";
import {
  cliFixture,
  expectedContext,
  prepareLaneStepRepository,
} from "./lane-step-fixture.ts";

setDefaultTimeout(60_000);
const pr = "https://github.com/example/project/pull/7";
const preload = new URL("./lane-evidence-consumer-fixture.ts", import.meta.url);
const roots: string[] = [];
const repositoryTemplates = new Map<string, string>();
let templatesRoot: string | undefined;
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
afterAll(() => {
  if (templatesRoot) rmSync(templatesRoot, { recursive: true, force: true });
});

function copyPreparedRepository(key: string): typeof prepareLaneStepRepository {
  return (root, brief, configure) => {
    let template = repositoryTemplates.get(key);
    if (!template) {
      templatesRoot ??= mkdtempSync(
        join(tmpdir(), "forge-evidence-templates-"),
      );
      template = mkdtempSync(join(templatesRoot, "repo-"));
      prepareLaneStepRepository(template, brief, configure);
      repositoryTemplates.set(key, template);
    }
    for (const name of ["project", "origin.git", "bin"])
      cpSync(join(template, name), join(root, name), { recursive: true });
    const repo = join(root, "project");
    const origin = join(root, "origin.git");
    laneGit(["remote", "set-url", "origin", origin], repo);
    return { repo, origin };
  };
}

function setup(
  budgets?: object,
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-ci-observe-"))),
  gate = false,
) {
  roots.push(root);
  const config = gate
    ? {
        commands: {
          probe: { argv: ["git", "--version"], report: "exit-code" },
        },
        environment: ["PATH", "PATHEXT", "SystemRoot"],
        gate: {
          requiredChecks: ["build"],
          receiptChecks: ["probe"],
          requiredReviews: [{ kind: "merge-gate", reviewer: "review-agent" }],
        },
      }
    : { commands: {}, environment: ["GH_REPO", "GH_CONFIG_DIR"] };
  const check = `  check:\n    source: { builtin: forge/check }\n    bind: { state: core }\n    config: ${JSON.stringify(config)}\n`;
  const cli = cliFixture(
    root,
    (config) =>
      config.replace(
        "lanes: {",
        `lanes: {"autopilot": ${JSON.stringify({ budgets })}, `,
      ) + check,
    copyPreparedRepository(JSON.stringify({ gate, budgets })),
  );
  const { issue, workspace } = cli.request;
  laneGit(
    ["remote", "set-url", "origin", "https://github.com/example/project.git"],
    workspace,
  );
  const context = expectedContext(cli.request);
  let pinnedGeneration = cli.generation;
  const show = () => {
    const lane = cli.forge(["lane", "show", issue]);
    const lease = lane.lease as LeaseRecord | undefined;
    if (lease) pinnedGeneration = lease.generation;
    return lane;
  };
  const generation = () => (show().lease as LeaseRecord).generation;
  const { issue: id, ...binding } = context;
  const evidence = (changes: object) =>
    cli.forge([
      "lane",
      "evidence",
      "--input",
      JSON.stringify({
        ...binding,
        id,
        pr,
        generation: pinnedGeneration,
        ...changes,
      }),
    ]);
  const seed = (kind: string, result?: string, head = context.head) => {
    const reserve = evidence({
      kind,
      head,
      transition: "reserve",
      expectRevision: 0,
    });
    if (result)
      evidence({
        kind,
        head,
        result,
        transition: "settle",
        reservation: 1,
        expectRevision: reserve.revision,
      });
  };
  async function run(
    fault = "",
    bucket = "pass",
    input?: unknown,
    env?: Record<string, string>,
  ) {
    const step = {
      kind: gate ? "gate" : "ci-observe",
      pr,
      generation: pinnedGeneration,
    };
    const log = join(root, "consumer.log");
    writeFileSync(log, "");
    writeFileSync(
      join(root, "consumer.json"),
      JSON.stringify({
        fault,
        context,
        pr,
        generation: step.generation,
        bucket,
        gate,
      }),
    );
    const output = await cli.run(
      input ?? { context, step },
      fault === "race" ? [] : ["--preload", fileURLToPath(preload)],
      ["consume"],
      cli.repo,
      {
        GH_REPO: "foreign/project",
        GH_HOST: "foreign.example",
        ...env,
      },
      fault === "race" ? fileURLToPath(preload) : undefined,
    );
    expect(output.timedOut).toBe(false);
    const result = JSON.parse(output.stdout) as Record<string, unknown>;
    const events = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((row) => JSON.parse(row) as { event: string; data?: unknown });
    const data = (name: string) =>
      events.filter((e) => e.event === name).map((e) => e.data);
    return { result, exit: output.exitCode, stderr: output.stderr, data };
  }
  function receipt() {
    const reply = laneCli(
      root,
      workspace,
      ["check", "run"],
      "lane-step-builder",
      {
        FORGE_DEVICE_ID: "lane-step-fixture",
      },
    );
    expect(reply.result).toMatchObject({
      status: "PASS",
      subject: context.head,
    });
    expect(reply.ok).toBe(true);
    return reply.result.id;
  }
  return { cli, context, show, generation, seed, run, receipt };
}

type Run = Awaited<ReturnType<ReturnType<typeof setup>["run"]>>;
function refused(out: Run, stage: string, code: string, next = "stop") {
  expect(out.result).toMatchObject({ status: "refused", stage, code, next });
  expect(out.exit).toBe(2);
  expect(out.data("launch")).toEqual([]);
}

function writes(out: Run) {
  return out.data("lane.evidence").map((row) => {
    const { input, generation } = row as {
      input: Record<string, unknown>;
      generation: number;
    };
    expect(input.generation).toBe(generation);
    return input;
  });
}

test.each([
  ["pass", "ready"],
  ["pending", "waiting"],
  ["", "waiting"],
  ["fail", "blocked"],
])(
  "ci-observe settles one native observation with checks %j",
  async (bucket, observation) => {
    const f = setup();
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
  const f = setup();
  const { context } = f;
  const valid = { kind: "ci-observe", pr, generation: f.generation() };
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

test.each([
  ["url", "pr"],
  ["number", "pr"],
  ["base", "pr"],
  ["fork", "pr"],
  ["branch", "pr"],
  ["draft", "pr"],
  ["closed", "pr"],
  ["origin", "pr.origin"],
  ["push-origin", "pr.origin"],
])("ci-observe refuses %s PR identity before reserve", async (fault, field) => {
  const f = setup();
  const workspace = f.context.workspace;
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
    const f = setup();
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
  const f = setup();
  const out = await f.run("", "", {
    context: f.context,
    step: { kind: "ci-observe", pr, generation: f.generation() + 1 },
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
    const f = setup({ [budget]: budget === "activeHours" ? 0.00001 : 1 });
    f.seed(kind, result);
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
  const f = setup({ calls: 1 });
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
    const f = setup(undefined, gitFixtureDirectory("forge-ci-observe-"));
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
  const f = setup();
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
    const f = setup();
    laneGit(
      ["remote", "set-url", "origin", `https://github.com/example/${suffix}`],
      f.context.workspace,
    );
    const out = await f.run();
    expect(out.result.status).toBe("ci-observed");
    expect(writes(out)).toHaveLength(2);
  },
);

test("ci-observe reconciles an INTERNAL response after reserve committed", async () => {
  const f = setup();
  const out = await f.run("internal-reserve");
  refused(out, "reserve", "INTERNAL", "reconcile-pending");
  expect(out.data("committed")).toEqual([1]);
  expect(out.data("pr.state")).toEqual([]);
  expect(f.show().evidence).toMatchObject({
    revision: 1,
    value: { phase: "reserved", actions: 1 },
  });
});

test("ci-observe settles a lease claimed by the same MCP session", async () => {
  const f = setup();
  const { holder } = f.show().lease as LeaseRecord;
  f.cli.forge(["issue", "release", f.context.issue]);
  const { createAssembly, localContext } = await import("#built-assembly");
  const { dispatch } = await import("#built-dispatch");
  const assembly = await createAssembly({
    root: f.cli.repo,
    deviceRoot: join(f.cli.repo, "..", "device"),
    oneShot: true,
  });
  const actor = { kind: "agent", id: "mcp" } as const;
  try {
    const context = localContext(assembly, actor, holder.session.id);
    const claimed = await dispatch(
      assembly.catalog,
      "issue.claim",
      { id: f.context.issue },
      {
        caller: "agent",
        context: { ...context, session: holder.session },
      },
    );
    expect(claimed.ok).toBe(true);
  } finally {
    await assembly.close();
  }
  expect(f.show().lease).toMatchObject({
    holder: { actor, session: holder.session },
  });
  const out = await f.run();
  expect(out.result.status).toBe("ci-observed");
  expect(f.show().evidence).toMatchObject({
    revision: 2,
    updatedBy: holder.actor,
    value: { phase: "settled", holder },
  });
});

test.each(["same", "head", "kind", "generation"])(
  "ci-observe refuses pending evidence with %s binding",
  async (fault) => {
    const f = setup();
    f.seed(
      fault === "kind" ? "gate" : "ci-observe",
      undefined,
      fault === "head" ? "a".repeat(40) : f.context.head,
    );
    const before = f.show().evidence;
    if (fault === "generation") {
      const generation = f.generation();
      f.cli.forge(["issue", "release", f.context.issue]);
      f.cli.forge(["issue", "claim", f.context.issue]);
      expect(f.generation()).toBe(generation + 1);
    }
    const out = await f.run();
    refused(out, "authority", "INPUT_CONFLICT", "reconcile-pending");
    expect(writes(out)).toEqual([]);
    expect(out.data("pr.state")).toEqual([]);
    expect(f.show().evidence).toEqual(before);
  },
);

test.each([
  ["pre-effect-head", "pre-effect", "CONTEXT_MISMATCH", 0, 1],
  ["pre-effect-pr", "pre-effect", "PR_IDENTITY_MISMATCH", 0, 1],
  ["pre-effect-release", "pre-effect", "LEASE_NOT_HELD", 0, 1],
  ["pre-effect-stop", "pre-effect", "LANE_STOPPED", 0, 1],
  ["post-observe-head", "settle", "CONTEXT_MISMATCH", 1, 1],
  ["post-observe-release", "settle", "LEASE_NOT_HELD", 1, 1],
  ["post-observe-stop", "settle", "LANE_STOPPED", 1, 1],
  ["post-settle-head", "readback", "CONTEXT_MISMATCH", 1, 2],
  ["post-settle-release", "readback", "LEASE_NOT_HELD", 1, 2],
])(
  "ci-observe withholds handback after %s",
  async (fault, stage, code, operations, revision) => {
    const f = setup();
    const out = await f.run(fault);
    refused(out, stage, code, "reconcile-pending");
    expect(out.data("injected")).toEqual([fault.split("-").at(-1)]);
    expect(out.data("pr.state")).toHaveLength(operations);
    expect(writes(out)).toHaveLength(revision);
    expect(f.show().evidence).toMatchObject({
      revision,
      value: { phase: revision === 1 ? "reserved" : "settled", reservation: 1 },
    });
  },
);

test.each([
  ["lost-reserve", "reserve", 1],
  ["missing-reserve", "pre-effect", 1],
  ["altered-reserve", "pre-effect", 1],
  ["lost-settle", "settle", 2],
  ["altered-settle", "readback", 2],
  ["missing-settle", "readback", 2],
])(
  "ci-observe preserves committed state on %s",
  async (fault, stage, revision) => {
    const f = setup();
    const out = await f.run(fault);
    refused(out, stage, "EVIDENCE_UNCERTAIN", "reconcile-pending");
    expect(out.data("pr.state")).toHaveLength(revision - 1);
    expect(writes(out)).toHaveLength(revision);
    expect(out.data("committed").at(-1)).toBe(revision);
    expect(f.show().evidence).toMatchObject({
      revision,
      value: { reservation: 1, actions: 1 },
    });
  },
);

test.each(["close-null", "malformed", "result-head"])(
  "ci-observe leaves a pending record for %s observation",
  async (fault) => {
    const f = setup();
    const out = await f.run(fault);
    refused(out, "observe", "OBSERVATION_INVALID", "reconcile-pending");
    expect(out.result.reservation).toBe(1);
    if (fault === "close-null")
      expect(out.stderr).toContain("ci-observe runtime cleanup failed");
    expect(out.data("pr.state")).toHaveLength(1);
    expect(writes(out)).toHaveLength(1);
    expect(f.show().evidence).toMatchObject({
      revision: 1,
      value: { phase: "reserved" },
    });
  },
);

test("ci-observe does not retry a lost CAS race on a positive revision", async () => {
  const f = setup();
  f.seed("ci-observe", "observed");
  const out = await f.run("race");
  refused(out, "reserve", "REVISION_CONFLICT");
  expect(out.data("opponent")).toMatchObject([
    { status: "ci-observed", revision: 4 },
  ]);
  expect(writes(out).map((input) => input.expectRevision)).toEqual([2, 2, 3]);
  expect(out.data("pr.state")).toHaveLength(1);
  expect(f.show().evidence).toMatchObject({
    revision: 4,
    value: { actions: 2, reservation: 2, phase: "settled" },
  });
});

function setupFix(budgets?: object) {
  const f = setup(budgets);
  const run = (fault = "", step: object = {}) =>
    f.run(fault, "pass", {
      context: f.context,
      step: { kind: "reserve-fix", pr, generation: f.cli.generation, ...step },
    });
  return { ...f, run };
}

function expectFixIntentOnly(out: Run) {
  for (const event of [
    "pr.state",
    "check.gate",
    "lane.dispatch",
    "lane.next",
    "github",
    "launch",
    "forbidden",
  ])
    expect(out.data(event)).toEqual([]);
}

const fixUsage = (round: number) => ({
  kind: "reserve-fix",
  reservation: round,
  actions: round,
  ciFixRounds: round,
  reviewRounds: 0,
});

const fixRecord = (revision: number, reservation = 1) => ({
  revision,
  value: {
    ...fixUsage(reservation),
    ...(revision % 2
      ? { phase: "reserved" }
      : { phase: "settled", result: "reserved" }),
  },
});

test("reserve-fix settles two explicit rounds and charges each one once", async () => {
  const f = setupFix({ calls: 2, ciFixRounds: 2, reviewRounds: 1 });
  const probe = await f.run("probe", { argv: ["invalid"] });
  expect(probe.data("launch")).toEqual([undefined]);
  for (const event of ["git", "issue.show", "identity", "brief"])
    expect(probe.data(event)).toEqual([]);
  expect(probe.result).toMatchObject({
    status: "refused",
    code: "INPUT_INVALID",
  });
  for (const reservation of [1, 2]) {
    const revision = reservation * 2;
    const { head, issue: id, ...binding } = f.context;
    const out = await f.run();
    expect(out.result).toEqual({
      status: "fix-reserved",
      pr,
      head,
      reservation,
      revision,
    });
    expect(out.exit).toBe(0);
    expect(out.data("identity")).toHaveLength(4);
    expect(out.data("brief")).toHaveLength(1);
    expectFixIntentOnly(out);
    expect(writes(out)).toMatchObject([
      {
        ...binding,
        kind: "reserve-fix",
        id,
        pr,
        head,
        generation: f.cli.generation,
        transition: "reserve",
        expectRevision: revision - 2,
      },
      {
        transition: "settle",
        expectRevision: revision - 1,
        result: "reserved",
        reservation,
      },
    ]);
    expect(f.show().evidence).toMatchObject(fixRecord(revision, reservation));
  }
});

test.each([
  ["calls", "ci-observe", "observed"],
  ["reviewRounds", "gate", "PASS"],
  ["ciFixRounds", "reserve-fix", "reserved"],
  ["activeHours", "ci-observe", "observed"],
])(
  "reserve-fix pauses at an exhausted %s budget",
  async (budget, kind, result) => {
    const f = setupFix({ [budget]: budget === "activeHours" ? 0.00001 : 1 });
    f.seed(kind, result);
    const before = f.show().evidence;
    const out = await f.run();
    refused(out, "reserve", "INPUT_CONFLICT", "paused");
    expect(writes(out)).toMatchObject([
      { transition: "reserve", expectRevision: 2 },
    ]);
    expectFixIntentOnly(out);
    expect(f.show().evidence).toEqual(before);
  },
);

test.each(["same", "head", "kind", "generation"])(
  "reserve-fix refuses pending evidence after restart with %s binding",
  async (fault) => {
    const f = setupFix();
    f.seed(
      fault === "kind" ? "ci-observe" : "reserve-fix",
      undefined,
      fault === "head" ? "a".repeat(40) : f.context.head,
    );
    const before = f.show().evidence;
    let { generation } = f.cli;
    if (fault === "generation") {
      f.cli.forge(["issue", "release", f.context.issue]);
      f.cli.forge(["issue", "claim", f.context.issue]);
      generation++;
      expect(f.generation()).toBe(generation);
    }
    const out = await f.run("", { generation });
    refused(out, "authority", "INPUT_CONFLICT", "reconcile-pending");
    expect(writes(out)).toEqual([]);
    expect(out.data("identity")).toEqual([]);
    expectFixIntentOnly(out);
    expect(f.show().evidence).toEqual(before);
  },
);

test("reserve-fix refuses a stale pinned generation before PR identity or writes", async () => {
  const f = setupFix();
  const out = await f.run("", { generation: f.cli.generation + 1 });
  refused(out, "authority", "LEASE_STALE");
  expect(out.data("identity")).toEqual([]);
  expect(writes(out)).toEqual([]);
  expectFixIntentOnly(out);
  expect(f.show().evidence).toBeUndefined();
});

test.each([
  ["before-pr", "pr-preflight", "PR_IDENTITY_MISMATCH", 0],
  ["pre-effect-head", "pre-effect", "CONTEXT_MISMATCH", 1],
  ["pre-effect-pr", "pre-effect", "PR_IDENTITY_MISMATCH", 1],
  ["pre-effect-release", "pre-effect", "LEASE_NOT_HELD", 1],
  ["pre-effect-stop", "pre-effect", "LANE_STOPPED", 1],
  ["fix-settle-head", "settle", "CONTEXT_MISMATCH", 1],
  ["fix-settle-release", "settle", "LEASE_NOT_HELD", 1],
  ["fix-settle-stop", "settle", "LANE_STOPPED", 1],
  ["post-settle-head", "readback", "CONTEXT_MISMATCH", 2],
  ["post-settle-release", "readback", "LEASE_NOT_HELD", 2],
] as const)(
  "reserve-fix withholds fix-reserved after %s",
  async (fault, stage, code, revision) => {
    const f = setupFix();
    const out = await f.run(fault);
    refused(out, stage, code, revision ? "reconcile-pending" : "stop");
    expect(out.data("injected")).toEqual([fault.split("-").at(-1)]);
    expect(writes(out)).toHaveLength(revision);
    expectFixIntentOnly(out);
    if (revision) expect(f.show().evidence).toMatchObject(fixRecord(revision));
    else expect(f.show().evidence).toBeUndefined();
  },
);

test.each([
  ["lost-reserve", "reserve", 1],
  ["missing-reserve", "pre-effect", 1],
  ["altered-reserve", "pre-effect", 1],
  ["lost-settle", "settle", 2],
  ["missing-settle", "readback", 2],
  ["altered-settle", "readback", 2],
])(
  "reserve-fix withholds fix-reserved after %s",
  async (fault, stage, revision) => {
    const f = setupFix();
    const out = await f.run(fault);
    refused(out, stage, "EVIDENCE_UNCERTAIN", "reconcile-pending");
    expect(writes(out)).toHaveLength(revision);
    expect(out.data("committed").at(-1)).toBe(revision);
    expect(out.data("injected")).toEqual([fault]);
    expectFixIntentOnly(out);
    expect(f.show().evidence).toMatchObject(fixRecord(revision));
    if (fault === "lost-reserve") {
      const restarted = await f.run();
      refused(restarted, "authority", "INPUT_CONFLICT", "reconcile-pending");
      expect(writes(restarted)).toEqual([]);
      expectFixIntentOnly(restarted);
      expect(f.show().evidence).toMatchObject(fixRecord(1));
    }
  },
);

const setupGate = (budgets?: object) => setup(budgets, undefined, true);

test("interrupted gate omits the GitHub configuration directory from diagnostics", async () => {
  const f = setupGate();
  const marker = "private-gh-fixture-dir";
  const out = await f.run("interrupted-gate", "pass", undefined, {
    GH_CONFIG_DIR: join(f.cli.repo, "..", marker),
  });
  refused(out, "gate", "INVOCATION_CANCELLED", "reconcile-pending");
  const native = out.data("interrupted-native");
  expect(native).toMatchObject([{ error: { code: "INVOCATION_CANCELLED" } }]);
  expect(JSON.stringify(native)).toContain('"processes"');
  const evidence = f.show().evidence;
  expect(evidence).toMatchObject({ value: { phase: "reserved" } });
  expect(
    JSON.stringify([native, out.result, out.stderr, evidence]),
  ).not.toContain(marker);
});

test("gate does not pass GitHub environment to an executable also resolved as Git", async () => {
  const f = setupGate();
  f.receipt();
  const out = await f.run("shared-git-gh", "pass", undefined, {
    GH_CONFIG_DIR: join(f.cli.repo, "..", "gh-auth"),
  });
  expect(out.data("native-gate")).toMatchObject([{ verdict: "PASS" }]);
  expect(out.data("shared-git-path")).toContain(true);
  expect(out.data("clone-refused")).toEqual(["UNAVAILABLE"]);
});

test("gate preserves GitHub authentication from the configuration directory alone", async () => {
  const f = setupGate();
  f.receipt();
  const config = join(f.cli.repo, "..", "gh-auth");
  mkdirSync(config);
  const out = await f.run("config-dir-auth", "pass", undefined, {
    GH_CONFIG_DIR: config,
  });
  expect(out.data("check.gate")).toHaveLength(1);
  expect(out.result).toMatchObject({
    status: "merge-ready",
    head: f.context.head,
  });
  expect(out.data("identity")).toHaveLength(4);
  expect(out.data("github-config")).toHaveLength(4 + out.data("github").length);
  expect(new Set(out.data("github-config"))).toEqual(new Set([config]));
  expect(out.data("git-config")).toEqual([]);
  expect(f.show().evidence).toMatchObject({
    value: { phase: "settled", result: "PASS" },
  });
});

test("gate returns merge-ready only after native PASS and its last allowed settlement", async () => {
  const f = setupGate({ calls: 1, reviewRounds: 1 });
  const receipt = f.receipt();
  const probe = await f.run("probe", "", {});
  expect(probe.data("launch")).toEqual([undefined]);
  const out = await f.run("actions");
  const { head } = f.context;
  expect(out.result).toEqual({
    status: "merge-ready",
    pr,
    head,
    reservation: 1,
    revision: 2,
  });
  expect(out.exit).toBe(0);
  expect(out.data("native-gate")).toEqual([
    {
      ok: true,
      verdict: "PASS",
      head,
      receipt,
      reviews: [
        {
          kind: "merge-gate",
          reviewer: "review-agent",
          head,
          verdict: "PASS",
          evidence: pr + "#pullrequestreview-1",
        },
      ],
    },
  ]);
  expect(out.data("check.gate")).toEqual([{ input: { pr: 7 } }]);
  expect(out.data("injected")).toEqual(["actions"]);
  expect(out.data("launch")).toEqual([]);
  expect(out.data("forbidden")).toEqual([]);
  expect(out.data("pr.state")).toEqual([]);
  expect(out.data("identity")).toHaveLength(4);
  expect(out.data("github").length).toBeGreaterThan(0);
  for (const binding of out.data("github"))
    expect(binding).toEqual({ host: "github.com", repo: "example/project" });
  expect(writes(out)).toMatchObject([
    { kind: "gate", transition: "reserve", expectRevision: 0 },
    {
      kind: "gate",
      transition: "settle",
      expectRevision: 1,
      reservation: 1,
      result: "PASS",
    },
  ]);
  expect(f.show().evidence).toMatchObject({
    revision: 2,
    value: {
      phase: "settled",
      result: "PASS",
      actions: 1,
      reviewRounds: 1,
      ciFixRounds: 0,
    },
  });
});

test.each([
  ["fail", "", "FAIL", "REQUIRED_CHECK_FAILED"],
  ["stale-review", "", "FAIL", "REQUIRED_REVIEW_NOT_COVERED"],
  ["incomplete", "", "INCOMPLETE", "GITHUB_EVIDENCE_INVALID"],
  ["early-incomplete", "", "INCOMPLETE", "GITHUB_EVIDENCE_INVALID"],
  [
    "early-incomplete",
    "gate-result-INVOCATION_TIMEOUT",
    "INCOMPLETE",
    "INVOCATION_TIMEOUT",
  ],
  [
    "early-incomplete",
    "gate-result-INVOCATION_CANCELLED",
    "INCOMPLETE",
    "INVOCATION_CANCELLED",
  ],
  [
    "fail",
    "gate-result-INVOCATION_TIMEOUT",
    "INCOMPLETE",
    "INVOCATION_TIMEOUT",
  ],
  [
    "fail",
    "gate-result-INVOCATION_CANCELLED",
    "INCOMPLETE",
    "INVOCATION_CANCELLED",
  ],
])(
  "gate settles %s evidence with fault %j as %s",
  async (bucket, fault, verdict, reason) => {
    const f = setupGate();
    f.receipt();
    const out = await f.run(fault, bucket);
    const early = bucket === "early-incomplete";
    expect(out.result).toEqual({
      status: "gate",
      verdict,
      reasons: [reason],
      pr,
      head: f.context.head,
      reservation: 1,
      revision: 2,
    });
    expect(out.exit).toBe(0);
    expect(out.data("native-gate")).toMatchObject([
      { ok: false, verdict: "REFUSED", head: early ? "" : f.context.head },
    ]);
    expect(out.data("injected")).toEqual([
      ...(early ? ["first-native-view"] : []),
      ...(fault ? [reason] : []),
    ]);
    expect(out.data("forbidden")).toEqual([]);
    expect(out.data("launch")).toEqual([]);
    expect(writes(out)).toHaveLength(2);
    expect(f.show().evidence).toMatchObject({
      revision: 2,
      value: { phase: "settled", result: verdict, pr, head: f.context.head },
    });
  },
);

test.each([
  ["head", "pass"],
  ["empty", "fail"],
  ["malformed", "pass"],
  ["missing", "pass"],
  ["headless-pass", "pass"],
  ["headless-empty", "early-incomplete"],
  ["headless-mixed", "early-incomplete"],
  ["foreign-refusal", "fail"],
])(
  "gate leaves a reservation pending on %s native result",
  async (fault, bucket) => {
    const f = setupGate();
    f.receipt();
    const out = await f.run("gate-result-" + fault, bucket);
    const early = bucket === "early-incomplete";
    refused(out, "gate", "GATE_RESULT_INVALID", "reconcile-pending");
    expect(out.result.reservation).toBe(1);
    expect(out.data("injected")).toEqual([
      ...(early ? ["first-native-view"] : []),
      fault,
    ]);
    expect(out.data("native-gate")).toMatchObject([
      {
        verdict: bucket === "pass" ? "PASS" : "REFUSED",
        head: early ? "" : f.context.head,
      },
    ]);
    expect(writes(out)).toHaveLength(1);
    expect(f.show().evidence).toMatchObject({
      revision: 1,
      value: { phase: "reserved" },
    });
  },
);

test.each([
  ["calls", "ci-observe", "observed"],
  ["reviewRounds", "gate", "PASS"],
  ["ciFixRounds", "reserve-fix", "reserved"],
  ["activeHours", "ci-observe", "observed"],
])("gate pauses at an exhausted %s budget", async (budget, kind, result) => {
  const f = setupGate({ [budget]: budget === "activeHours" ? 0.00001 : 1 });
  f.seed(kind, result);
  const before = f.show().evidence;
  const out = await f.run();
  refused(out, "reserve", "INPUT_CONFLICT", "paused");
  expect(writes(out)).toMatchObject([
    { transition: "reserve", expectRevision: 2 },
  ]);
  expect(out.data("check.gate")).toEqual([]);
  expect(f.show().evidence).toEqual(before);
});

test.each(["same", "head", "kind", "generation"])(
  "gate refuses pending evidence with %s binding",
  async (fault) => {
    const f = setupGate();
    f.seed(
      fault === "kind" ? "ci-observe" : "gate",
      undefined,
      fault === "head" ? "a".repeat(40) : f.context.head,
    );
    const before = f.show().evidence;
    if (fault === "generation") {
      const generation = f.generation();
      f.cli.forge(["issue", "release", f.context.issue]);
      f.cli.forge(["issue", "claim", f.context.issue]);
      expect(f.generation()).toBe(generation + 1);
    }
    const out = await f.run();
    refused(out, "authority", "INPUT_CONFLICT", "reconcile-pending");
    expect(writes(out)).toEqual([]);
    expect(out.data("check.gate")).toEqual([]);
    expect(f.show().evidence).toEqual(before);
  },
);

test.each([
  ["pre-effect-head", "pre-effect", "CONTEXT_MISMATCH", 0, 1],
  ["pre-effect-pr", "pre-effect", "PR_IDENTITY_MISMATCH", 0, 1],
  ["pre-effect-release", "pre-effect", "LEASE_NOT_HELD", 0, 1],
  ["pre-effect-stop", "pre-effect", "LANE_STOPPED", 0, 1],
  ["post-gate-head", "settle", "CONTEXT_MISMATCH", 1, 1],
  ["post-gate-release", "settle", "LEASE_NOT_HELD", 1, 1],
  ["post-gate-stop", "settle", "LANE_STOPPED", 1, 1],
  ["post-settle-head", "readback", "CONTEXT_MISMATCH", 1, 2],
  ["post-settle-release", "readback", "LEASE_NOT_HELD", 1, 2],
])(
  "gate withholds merge-ready after %s",
  async (fault, stage, code, operations, revision) => {
    const f = setupGate();
    if (operations) f.receipt();
    const out = await f.run(fault);
    refused(out, stage, code, "reconcile-pending");
    expect(out.data("injected")).toEqual([fault.split("-").at(-1)]);
    expect(out.data("check.gate")).toHaveLength(operations);
    if (operations)
      expect(out.data("native-gate")).toMatchObject([{ verdict: "PASS" }]);
    expect(writes(out)).toHaveLength(revision);
    expect(f.show().evidence).toMatchObject({
      revision,
      value:
        revision === 1
          ? { phase: "reserved" }
          : { phase: "settled", result: "PASS" },
    });
  },
);

test.each([
  ["lost-reserve", "reserve", 1],
  ["missing-reserve", "pre-effect", 1],
  ["altered-reserve", "pre-effect", 1],
  ["lost-settle", "settle", 2],
  ["missing-settle", "readback", 2],
  ["altered-settle", "readback", 2],
])("gate withholds merge-ready after %s", async (fault, stage, revision) => {
  const f = setupGate();
  if (revision === 2) f.receipt();
  const out = await f.run(fault);
  refused(out, stage, "EVIDENCE_UNCERTAIN", "reconcile-pending");
  expect(out.data("check.gate")).toHaveLength(revision - 1);
  expect(writes(out)).toHaveLength(revision);
  expect(out.data("committed").at(-1)).toBe(revision);
  expect(f.show().evidence).toMatchObject({
    revision,
    value: {
      reservation: 1,
      actions: 1,
      phase: revision === 1 ? "reserved" : "settled",
    },
  });
});
