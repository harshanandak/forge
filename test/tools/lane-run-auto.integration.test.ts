import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { laneRunFixtures } from "./lane-run-fixture.ts";

setDefaultTimeout(60_000);
const {
  roleFixture,
  autoFixture,
  change,
  confirmProcessExit,
  waitForProcess,
  alive,
  killFixture,
  detachProbe,
  cleanupEach,
  cleanupAll,
} = laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);
test("auto reads the Claude tester verdict through the same parser as Codex", () => {
  const f = autoFixture("auto-pass");
  writeFileSync(
    f.config,
    readFileSync(f.config, "utf8").replace(
      /tester:\s*\n\s*harness: codex\s*\n\s*model: tester/,
      "tester:\n        harness: claude\n        model: claude-sonnet-5-5",
    ),
  );
  const result = f.auto();
  expect(result.code).toBe(0);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "ready",
    head: f.head(),
  });
  expect(result.lines[1]).toMatchObject({
    step: "tester",
    verdict: "PASS",
    round: 1,
  });
  expect(f.attempts()[1]!.args).toContain("--model");
  expect(f.attempts()[1]!.args).toContain("claude-sonnet-5-5");
});

test("detached auto survives parent exit and refuses a second chain", async () => {
  const f = autoFixture("auto-slow");
  const launched = f.launch(detachProbe(f).helper, false, [
    "auto",
    "one",
    "--round-cap",
    "1",
    "--detach",
  ]);
  const first = await launched;
  const { pid, log } = first.output as unknown as { pid: number; log: string };
  const finish = join(f.root, "finish");
  try {
    expect(first.code).toBe(0);
    expect(Object.keys(first.output).sort()).toEqual([
      "log",
      "next",
      "outcome",
      "pid",
      "validated",
    ]);
    expect(first.output).toMatchObject({
      outcome: "detached",
      next: "bun tools/lane.ts list",
    });
    expect(pid).toBeGreaterThan(0);
    expect(log).toStartWith(f.runs);
    expect(alive(-launched.child.pid!)).toBe(false);
    await waitForProcess(
      "detached harness",
      () =>
        f.attempts().length === 1 && existsSync(join(f.root, "harness-pid")),
      [f.root],
    );
    const harnessPid = Number(
      readFileSync(join(f.root, "harness-pid"), "utf8"),
    );
    expect(alive(harnessPid)).toBe(true);
    const folders = readdirSync(f.runs);
    const second = f.auto(["--detach"]);
    expect(second.code).toBe(1);
    expect(second.lines[0]?.next).toContain("already running");
    expect(readdirSync(f.runs)).toEqual(folders);
    const record = join(
      f.runs,
      folders.find((name) => existsSync(join(f.runs, name, "run.json")))!,
      "run.json",
    );
    const before = readFileSync(record, "utf8");
    expect(JSON.parse(before) as unknown).toMatchObject({ verdict: "started" });
    f.run(["list"]);
    expect(readFileSync(record, "utf8")).toBe(before);
    expect(existsSync(finish)).toBe(false);
    writeFileSync(finish, "continue");
    await waitForProcess(
      "detached ready",
      () => readFileSync(log, "utf8").includes('"outcome":"ready"'),
      [f.runs],
      undefined,
      20_000,
    );
    expect(
      JSON.parse(readFileSync(log, "utf8").trim().split(/\r?\n/).at(-1)!),
    ).toMatchObject({ outcome: "ready" });
    expect(f.roles()).toEqual(["builder", "tester"]);
  } finally {
    killFixture(pid, true);
    if (existsSync(join(f.root, "harness-pid")))
      killFixture(Number(readFileSync(join(f.root, "harness-pid"), "utf8")));
    writeFileSync(finish, "continue");
  }
});

for (const detect of ["list", "auto", "run"])
  test(`interrupted tester recovers through ${detect} and resumes its session without consuming the cap`, async () => {
    const f = autoFixture("auto-hold");
    change(f, ["docs/guide.md"]);
    const first = f.launch(detachProbe(f).helper, true, [
      "run",
      "one",
      "--role",
      "tester",
      "--round-cap",
      "1",
    ]);
    let pid = 0;
    try {
      await waitForProcess(
        "held tester",
        () => existsSync(join(f.root, "harness-pid")),
        [f.root],
      );
      pid = Number(readFileSync(join(f.root, "harness-pid"), "utf8"));
      const record = join(f.runs, readdirSync(f.runs)[0]!, "run.json");
      await waitForProcess(
        "session log",
        () =>
          readFileSync(join(record, "..", "log.txt"), "utf8").includes(
            "fake-session",
          ),
        [dirname(record)],
      );
      const lock = join(f.main, ".git", "forge-lane-one.lock");
      const child = Number(readdirSync(lock)[0]!.split("-").at(-1));
      expect(first.child.kill("SIGKILL")).toBe(true);
      await first;
      killFixture(child, true);
      killFixture(pid);
      confirmProcessExit("killed harness", pid);
      confirmProcessExit("killed harness child", child);
      writeFileSync(join(f.root, "mode"), "auto-clean");
      if (detect === "list") {
        const listed = f.run(["list"]);
        expect(JSON.stringify(listed.lines)).toContain("tester interrupted");
      }
      const result =
        detect === "run"
          ? f.run(["run", "one", "--role", "tester", "--round-cap", "1"])
          : f.auto(["--round-cap", "1"]);
      expect(result.code).toBe(0);
      const interrupted = JSON.parse(readFileSync(record, "utf8")) as Record<
        string,
        unknown
      >;
      expect(interrupted).toMatchObject({
        verdict: "interrupted",
        role: "tester",
        round: 1,
        session: "fake-session",
      });
      expect(interrupted.end).toMatch(/^\d{4}-/);
      expect(f.attempts()[1]!.args).toContain("resume");
      expect(f.attempts()[1]!.args).toContain("fake-session");
      const history = readdirSync(f.runs).map(
        (name) =>
          JSON.parse(
            readFileSync(join(f.runs, name, "run.json"), "utf8"),
          ) as Record<string, unknown>,
      );
      expect(
        history.filter((row) => row.role === "tester").map((row) => row.round),
      ).toEqual([1, 1]);
      expect(f.roles()).toEqual(["tester", "tester"]);
    } finally {
      killFixture(first.child.pid!);
      if (pid) killFixture(pid);
      await first;
    }
  });

for (const session of ["fixture-session", null])
  test(`interrupted history starts a fresh folder with session ${session}`, () => {
    const f = autoFixture("auto-clean");
    const record = f.seed("builder", null, "started");
    const file = join(record.reply, "..", "run.json");
    writeFileSync(file, JSON.stringify({ ...record, end: null, session }));
    expect(f.auto().code).toBe(0);
    const args = f.attempts()[0]!.args;
    if (session)
      expect(
        args.slice(args.indexOf("resume"), args.indexOf("resume") + 2),
      ).toEqual(["resume", session]);
    else expect(args).not.toContain("resume");
    expect(JSON.parse(readFileSync(file, "utf8")) as unknown).toMatchObject({
      verdict: "interrupted",
    });
    expect(readdirSync(f.runs)).toHaveLength(3);
  });

for (const [role, cap] of [
  ["fixer", "1"],
  ["fixer", "2"],
  ["reviewer", "2"],
] as const)
  test(`interrupted ${role} reruns before accepting prior tester history at cap ${cap}`, () => {
    const f = autoFixture("auto-clean");
    change(f, ["docs/guide.md"]);
    const prior = f.seed(
      "tester",
      1,
      "completed",
      role === "fixer" ? "Verdict: FAIL" : "Verdict: PASS",
    );
    writeFileSync(
      join(prior.reply, "..", "run.json"),
      JSON.stringify({ ...prior, head: f.head() }),
    );
    const record = f.seed(role, null, "started");
    const file = join(record.reply, "..", "run.json");
    writeFileSync(file, JSON.stringify({ ...record, end: null }));
    const result = f.auto(["--round-cap", cap]);
    expect(result.code).toBe(cap === "1" ? 1 : 0);
    if (cap === "1") {
      expect(f.roles()).toEqual(["fixer"]);
      expect(result.lines.at(-1)).toMatchObject({
        outcome: "blocked",
        reason: "round-cap",
      });
    }
    expect(f.roles()[0]).toBe(role);
    expect(f.attempts()[0]!.args).toContain("fixture-session");
    if (role === "fixer")
      expect(f.attempts()[0]!.prompt).toContain(
        prior.reply.replaceAll("\\", "/"),
      );
    expect(JSON.parse(readFileSync(file, "utf8")) as unknown).toMatchObject({
      verdict: "interrupted",
    });
  });

test("auto chains builder, failed tester, fixer and passing tester to ready", () => {
  const f = autoFixture();
  const result = f.auto();
  expect(result.code).toBe(0);
  expect(f.roles()).toEqual(["builder", "tester", "fixer", "tester"]);
  expect(result.lines.at(-1)).toEqual({
    outcome: "ready",
    head: f.head(),
    next: "push and open the PR",
  });
  expect(result.lines.slice(0, -1).map((row) => row.step)).toEqual(f.roles());
  const firstTest = result.lines[1]!;
  expect(firstTest).toMatchObject({
    step: "tester",
    round: 1,
    verdict: "FAIL",
  });
  expect(typeof firstTest.minutes).toBe("number");
  expect(f.attempts()[2]!.prompt).toContain(
    String(firstTest.reply).replaceAll("\\", "/"),
  );
  expect(f.attempts()[2]!.prompt).toContain("fix every P0 and P1");
  expect(f.attempts()[2]!.prompt).toContain(
    "Re-run the tester's acceptance commands and repros in a temp project, excluding test-suite commands.",
  );
  expect(f.attempts()[2]!.prompt).toContain(
    "run lint, format check, typecheck and build only",
  );
  expect(f.attempts()[2]!.prompt).toContain("CI is the test gate");
  expect(f.attempts()[2]!.prompt).toContain("run no test suites locally");
  const list = f.run(["list"]).lines[0] as {
    lanes: { state: string; since: string; runs: { end: string }[] }[];
  };
  expect(list.lanes[0]!.state).toBe("tester PASS");
  expect(list.lanes[0]!.since).toBe(list.lanes[0]!.runs.at(-1)!.end);
  expect(f.auto().lines.at(-1)?.outcome).toBe("ready");
  expect(f.roles()).toHaveLength(4);
});

test("auto blocks a builder reply without a commit and preserves the block on resume", () => {
  const f = autoFixture("auto-no-commit");
  const first = f.auto();
  expect(first.code).toBe(1);
  expect(first.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "no-commit",
    step: "builder",
  });
  expect(f.roles()).toEqual(["builder"]);
  const second = f.auto();
  expect(second.code).toBe(1);
  expect(second.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "no-commit",
    step: "builder",
  });
  expect(f.roles()).toEqual(["builder"]);
});

test("auto rejects resumed builder and PASS history without a lane commit", () => {
  const f = autoFixture("auto-pass");
  for (const record of [
    f.seed("builder", null),
    f.seed("tester", 1, "completed", "Verdict: PASS"),
  ])
    writeFileSync(
      join(record.reply, "..", "run.json"),
      JSON.stringify({ ...record, head: f.head() }),
    );
  const result = f.auto();
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "no-commit",
  });
  expect(f.roles()).toEqual([]);
});

for (const mode of ["auto-clean", "auto-act"])
  test(`auto requires the security review before ready after ${mode}`, () => {
    const f = autoFixture(mode);
    change(f, ["src/core/trust/access.ts"]);
    const first = f.auto();
    expect(first.code).toBe(1);
    expect(first.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: "security-review",
      next: "run the security review, then push",
    });
    expect(f.roles()).toEqual(
      mode === "auto-clean"
        ? ["tester", "reviewer"]
        : ["tester", "reviewer", "fixer", "tester"],
    );
    const second = f.auto();
    expect(second.code).toBe(1);
    expect(second.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: "security-review",
      next: "run the security review, then push",
    });
    expect(f.roles()).toEqual(
      mode === "auto-clean"
        ? ["tester", "reviewer"]
        : ["tester", "reviewer", "fixer", "tester"],
    );
  });

for (const state of ["tracked", "staged", "untracked"])
  test(`auto blocks ready with ${state} worktree changes after local reviews`, () => {
    const f = autoFixture("auto-clean");
    change(f, ["tools/changed.ts"]);
    const lane = join(f.main, ".worktrees", "one");
    for (const [role, round, reply] of [
      ["tester", 1, "Verdict: PASS"],
      ["reviewer", null, "Verdict: CLEAN"],
    ] as const) {
      const record = f.seed(role, round, "completed", reply);
      writeFileSync(
        join(record.reply, "..", "run.json"),
        JSON.stringify({ ...record, head: f.head() }),
      );
    }
    const file = state === "untracked" ? "untracked.md" : "tools/changed.ts";
    writeFileSync(join(lane, file), "Uncommitted change.\n");
    if (state === "staged") f.git(["add", "--", file], lane);
    const result = f.auto();
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: "dirty-worktree",
    });
    expect(f.roles()).toEqual([]);
  });

test("auto bounds failing tester rounds and resumes the blocked cap", () => {
  const f = autoFixture("auto-fail");
  const result = f.auto(["--round-cap", "2"]);
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
    step: "tester",
  });
  expect(result.lines.at(-1)?.next).toContain("three-line threat model");
  expect(f.roles()).toEqual(["builder", "tester", "fixer", "tester"]);
  expect(f.auto().code).toBe(1);
  expect(f.roles()).toHaveLength(4);
});

for (const verdict of ["FAIL", "PASS"])
  test(`auto resumes a completed builder and tester ${verdict} from history`, () => {
    const f = autoFixture("auto-pass");
    change(f, ["docs/guide.md"]);
    const head = f.head();
    for (const record of [
      f.seed("builder", null),
      f.seed("tester", 1, "completed", `Verdict: ${verdict}\nFinding.`),
    ])
      writeFileSync(
        join(record.reply, "..", "run.json"),
        JSON.stringify({ ...record, head }),
      );
    const result = f.auto();
    expect(result.code).toBe(0);
    expect(f.roles()).toEqual(verdict === "FAIL" ? ["fixer", "tester"] : []);
  });

for (const mode of ["auto-act", "auto-clean", "auto-review-missing"])
  test(`auto code review ${mode} runs at most one review repair`, () => {
    const f = autoFixture(mode);
    change(f, ["tools/changed.ts"]);
    const result = f.auto();
    expect(result.code).toBe(0);
    expect(result.lines.at(-1)?.outcome).toBe("ready");
    expect(f.roles()).toEqual(
      mode === "auto-clean"
        ? ["tester", "reviewer"]
        : ["tester", "reviewer", "fixer", "tester"],
    );
    expect(f.auto().code).toBe(0);
    expect(f.roles()).toHaveLength(mode === "auto-clean" ? 2 : 4);
  });

test("auto routes a P0-only review to a fixer responsible for that severity", () => {
  const f = autoFixture("auto-p0");
  change(f, ["tools/changed.ts"]);
  const result = f.auto();
  expect(f.roles()).toEqual(["tester", "reviewer", "fixer", "tester"]);
  const report = String(result.lines[1]!.reply);
  const path = report.replaceAll("\\", "/");
  const finding = readFileSync(report, "utf8").split("\n")[1]!;
  expect(finding).toStartWith("P0:");
  const prompt = f.attempts()[2]!.prompt;
  const instruction = prompt.split("\n").find((line) => line.includes(path));
  expect(instruction).toContain(finding.split(":")[0]);
  expect(result.lines.at(-1)?.outcome).toBe("ready");
});

test("auto hands reviewer findings to the final tester before accepting PASS", () => {
  const f = autoFixture("auto-handoff");
  change(f, ["tools/changed.ts"]);
  const result = f.auto();
  expect(f.roles()).toEqual(["tester", "reviewer", "fixer", "tester"]);
  const review = String(result.lines[1]!.reply).replaceAll("\\", "/");
  const finalPrompt = f.attempts()[3]!.prompt;
  expect(finalPrompt).toContain(review);
  expect(finalPrompt).toContain("verify every P0/P1 finding");
  expect(finalPrompt).toContain("Only return Verdict: PASS");
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "failed",
  });
});

test("auto resumes review repair with the reviewer report in the tester prompt", () => {
  const f = autoFixture("auto-pass");
  change(f, ["tools/changed.ts"]);
  f.seed("tester", 1, "completed", "Verdict: PASS");
  const review = f.seed(
    "reviewer",
    null,
    "completed",
    "Verdict: ACT\nP1: missed finding.",
  );
  const fix = f.seed("fixer", null, "completed", "Committed.");
  writeFileSync(
    join(fix.reply, "..", "run.json"),
    JSON.stringify({ ...fix, head: f.head() }),
  );
  const result = f.auto();
  expect(result.code).toBe(0);
  expect(f.roles()).toEqual(["tester"]);
  expect(f.prompt()).toContain(review.reply.replaceAll("\\", "/"));
  expect(f.prompt()).toContain("verify every P0/P1 finding");
});

test("auto treats empty tester replies as FAIL, consumes rounds and resumes at the cap", () => {
  const f = autoFixture("auto-empty-tester");
  const result = f.auto();
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
  });
  expect(f.roles()).toEqual(["builder", "tester", "fixer", "tester"]);
  expect(
    result.lines
      .filter((row) => row.step === "tester" && !row.outcome)
      .map((row) => [row.round, row.verdict]),
  ).toEqual([
    [1, "FAIL"],
    [2, "FAIL"],
  ]);
  expect(f.auto().code).toBe(1);
  expect(f.roles()).toHaveLength(4);
});

test("auto treats an empty reviewer reply as ACT and verifies its report after repair", () => {
  const f = autoFixture("auto-empty-reviewer");
  change(f, ["tools/changed.ts"]);
  const result = f.auto();
  expect(result.code).toBe(0);
  expect(f.roles()).toEqual(["tester", "reviewer", "fixer", "tester"]);
  expect(result.lines[1]).toMatchObject({ step: "reviewer", verdict: "ACT" });
  expect(f.attempts()[3]!.prompt).toContain(
    String(result.lines[1]!.reply).replaceAll("\\", "/"),
  );
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toHaveLength(4);
});

for (const role of ["tester", "reviewer"])
  for (const mode of ["empty", "no-reply"])
    test(`manual ${role} with ${mode} reply fails without consuming a round`, async () => {
      const f = roleFixture();
      writeFileSync(join(f.root, "mode"), mode);
      const result = await f.runRole(role);
      expect(result.code).toBe(1);
      expect(result.output.verdict).toBe("failed");
      expect(JSON.stringify(result.output)).toContain("no reply was written");
      const record = JSON.parse(
        readFileSync(join(result.output.folder!, "run.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(record.verdict).toBe("failed");
      if (role === "tester") {
        writeFileSync(join(f.root, "mode"), "ok");
        const retry = await f.runRole(role, ["--round-cap", "1"]);
        expect(retry.code).toBe(0);
        expect(
          JSON.parse(
            readFileSync(join(retry.output.folder!, "run.json"), "utf8"),
          ),
        ).toMatchObject({ round: 1, verdict: "completed" });
        expect(f.attempts()).toHaveLength(2);
      }
    });

test("auto treats a missing tester verdict as failure", () => {
  const f = autoFixture("auto-missing");
  const result = f.auto(["--round-cap", "1"]);
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
  });
  expect(result.lines[1]).toMatchObject({ step: "tester", verdict: "FAIL" });
  expect(f.roles()).toEqual(["builder", "tester"]);
});

test("auto does not trust tester or reviewer reports from another head", () => {
  const f = autoFixture("auto-clean");
  const head = f.head();
  for (const [role, round, text] of [
    ["tester", 1, "Verdict: PASS"],
    ["reviewer", null, "Verdict: CLEAN"],
  ] as const) {
    const record = f.seed(role, round, "completed", text);
    writeFileSync(
      join(record.reply, "..", "run.json"),
      JSON.stringify({ ...record, head }),
    );
  }
  change(f, ["tools/changed.ts"]);
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toEqual(["tester", "reviewer"]);
});

for (const role of ["tester", "reviewer"])
  test(`auto retests when HEAD moves during the ${role} run`, () => {
    const f = autoFixture(`auto-move-${role}`);
    change(f, role === "reviewer" ? ["tools/changed.ts"] : ["docs/guide.md"]);
    const startHead = f.head();
    const result = f.auto();
    const runs = (
      f.run(["list"]).lines[0] as {
        lanes: { runs: { role: string; head: string }[] }[];
      }
    ).lanes[0]!.runs;
    expect(runs.find((run) => run.role === role)!.head).toBe(startHead);
    expect(f.head()).not.toBe(startHead);
    expect(f.roles()).toEqual(
      role === "tester"
        ? ["tester", "tester"]
        : ["tester", "reviewer", "tester", "reviewer"],
    );
    expect(result.code).toBe(0);
    expect(result.lines.at(-1)).toMatchObject({
      outcome: "ready",
      head: f.head(),
    });
  });

test("auto counts stale tester results against the round cap", () => {
  const f = autoFixture("auto-move-always-tester");
  change(f, ["docs/guide.md"]);
  const result = f.auto();
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
    step: "tester",
  });
  expect(f.roles()).toEqual(["tester", "tester"]);
});

test("auto includes a reviewer report starting at the preceding tester end", () => {
  const f = autoFixture("auto-pass");
  change(f, ["tools/changed.ts"]);
  const tester = f.seed("tester", 1, "completed", "Verdict: PASS");
  const review = f.seed(
    "reviewer",
    null,
    "completed",
    "Verdict: ACT\nP1: missed finding.",
  );
  writeFileSync(
    join(review.reply, "..", "run.json"),
    JSON.stringify({ ...review, start: tester.end }),
  );
  const fix = f.seed("fixer", null, "completed", "Committed.");
  writeFileSync(
    join(fix.reply, "..", "run.json"),
    JSON.stringify({ ...fix, head: f.head() }),
  );
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toEqual(["tester"]);
  expect(f.prompt()).toContain(review.reply.replaceAll("\\", "/"));
  expect(f.prompt()).toContain("verify every P0/P1 finding");
});

test("auto requires a passing tester before accepting a standalone clean reviewer", () => {
  const f = autoFixture("auto-clean");
  change(f, ["tools/changed.ts"]);
  const record = f.seed("reviewer", null, "completed", "Verdict: CLEAN");
  writeFileSync(
    join(record.reply, "..", "run.json"),
    JSON.stringify({ ...record, head: f.head() }),
  );
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toEqual(["tester", "reviewer"]);
});

test("auto review repair respects the tester cap", () => {
  const f = autoFixture("auto-act");
  change(f, ["tools/changed.ts"]);
  const result = f.auto(["--round-cap", "1"]);
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
    step: "tester",
  });
  expect(f.roles()).toEqual(["tester", "reviewer", "fixer"]);
});

test("auto re-reviews when new commits follow the review fixer", () => {
  const f = autoFixture("auto-clean");
  for (const role of ["reviewer", "fixer"]) {
    const record = f.seed(role, null, "completed", "Verdict: ACT");
    writeFileSync(
      join(record.reply, "..", "run.json"),
      JSON.stringify({ ...record, head: f.head() }),
    );
  }
  change(f, ["tools/another-change.ts"]);
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toEqual(["tester", "reviewer"]);
});

for (const kind of ["refused", "failed", "timeout"])
  test(`auto stops on ${kind} rather than advancing the chain`, () => {
    const f = autoFixture(
      kind === "failed" ? "fail" : kind === "timeout" ? "timeout" : "auto-pass",
    );
    if (kind === "refused")
      writeFileSync(
        f.config,
        readFileSync(f.config, "utf8").replace(
          "harness: codex",
          "harness: unavailable",
        ),
      );
    const result = f.auto();
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: kind,
      step: "builder",
    });
    expect(f.roles()).toHaveLength(kind === "refused" ? 0 : 1);
  });

for (const flags of [
  ["--round-cap", "0"],
  ["--round-cap"],
  ["--round-cap", "11"],
  ["--bad", "2"],
  ["--round-cap", "2", "--round-cap", "2"],
])
  test(`auto refuses invalid flags ${flags.join(" ")}`, () => {
    const f = autoFixture();
    const result = f.auto(flags);
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: "refused",
    });
    expect(f.roles()).toEqual([]);
  });
