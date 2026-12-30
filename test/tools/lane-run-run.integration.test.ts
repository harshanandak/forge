import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createGitScope } from "../../src/assembly/providers.ts";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { boundDispatch, openBoundRunner } from "../../tools/lane-control.ts";
import {
  boundLaneProgress,
  type BoundCommand,
  type BoundProgressInput,
} from "../../src/blocks/work/bound-lane.ts";
import type { BoundLaneRecord } from "../../src/blocks/work/bound-lane-state.ts";
import type { StateRecord } from "../../src/generated/types.ts";
import { bindingFor } from "../assembly/cloud-fixture.ts";
import {
  laneRunFixtures,
  script,
  sections,
  template,
} from "./lane-run-fixture.ts";

setDefaultTimeout(60_000);
const {
  fixture,
  roleFixture,
  alive,
  confirmProcessExit,
  waitForProcess,
  expectModel,
  signalRun,
  cleanupEach,
  cleanupAll,
} = laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);
test("run uses the caller role table, lane cwd, complete prompt, and typed verdict", () => {
  const f = fixture(),
    lane = f.start();
  const nested = join(f.caller, "nested");
  mkdirSync(nested);
  const result = f.run(["run", "one", "--role", "builder"], nested);
  expect(result.code).toBe(0);
  expect(result.output.verdict).toBe("completed");
  expect(Object.keys(result.output).sort()).toEqual([
    "effort",
    "exit",
    "folder",
    "harness",
    "log",
    "model",
    "next",
    "reply",
    "retries",
    "role",
    "session",
    "stoppedAfterReply",
    "tier",
    "verdict",
  ]);
  expect(result.output).toMatchObject({
    role: "builder",
    harness: "codex",
    model: "gpt-6.1-sol",
    effort: "high",
    session: "fake-session",
    exit: 0,
    retries: 0,
    stoppedAfterReply: false,
  });
  expect(f.attempts()).toHaveLength(1);
  const attempt = f.attempts()[0]!;
  expectModel(attempt, "gpt-6.1-sol");
  expect(attempt.cwd).toBe(lane);
  const replyFlag = attempt.args.findIndex(
    (arg) => arg === "--output-last-message" || arg === "-o",
  );
  expect(attempt.args[replyFlag + 1]).toBe(result.output.reply!);
  expect(readFileSync(result.output.reply!, "utf8")).toBe(
    "Fixture final reply.",
  );
  expect(result.output.reply).toBe(join(result.output.folder!, "reply.md"));
  expect(result.output.log).toBe(join(result.output.folder!, "log.txt"));
  for (const file of ["log.txt", "start.txt", "end.txt"])
    expect(existsSync(join(result.output.folder!, file))).toBe(true);
  const prompt = readFileSync(join(result.output.folder!, "brief.md"), "utf8");
  expect(attempt.prompt).toBe(prompt);
  expect(prompt).toContain("Fixture issue title");
  expect(prompt).toContain("Fixture issue body");
  for (const section of sections) expect(prompt).toContain(`## ${section}`);
  const rules = readFileSync(template, "utf8").trim();
  expect(prompt).toContain(rules);
  const premise = prompt.indexOf("premise holds: <evidence>");
  expect(premise).toBeGreaterThanOrEqual(0);
  expect(premise).toBeLessThan(prompt.indexOf("Tests first:"));
  expect(prompt).toContain("premise does not hold: <evidence>");
  expect(prompt).toContain(
    `forge issue comment --input '{"id":"<slice>","body":"premise holds: <evidence>"}'`,
  );
  expect(prompt).toContain(
    "through the installed `forge`, before any code change",
  );
  for (const text of [rules, readFileSync(f.brief, "utf8")])
    expect(text).not.toMatch(/[A-Z]:[\\/]|\/Users\/|\/home\//);
});

test("concurrent builders are refused until the active lane run finishes", async () => {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "hold");
  const first = f.launch();
  let second: ReturnType<typeof f.launch> | undefined;
  try {
    await waitForProcess(
      "first builder attempt",
      () => f.attempts().length === 1,
      [f.root],
      undefined,
      10_000,
    );
    const runs = join(f.main, ".git", "forge-lane-runs", "one");
    const started = JSON.parse(
      readFileSync(join(runs, readdirSync(runs)[0]!, "run.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(started).toMatchObject({
      role: "builder",
      round: null,
      verdict: "started",
      end: null,
    });
    second = f.launch();
    const refused = await second;
    expect(refused.code).toBe(1);
    expect(refused.output.verdict).toBe("refused");
    expect(refused.output.next).toMatch(/wait|finish/i);
    expect(f.attempts()).toHaveLength(1);
  } finally {
    writeFileSync(join(f.root, "finish"), "finish");
    await Promise.all([first, second]);
  }
  expect((await first).code).toBe(0);
  expect(f.attempts()).toHaveLength(1);
  writeFileSync(join(f.root, "mode"), "ok");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
});

test("hard-killed runner retains the harness lock until the harness exits", async () => {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "hold");
  const first = f.launch(script, true);
  let pid = 0;
  let second: ReturnType<typeof f.run> | undefined;
  try {
    await waitForProcess(
      "harness startup",
      () => existsSync(join(f.root, "harness-pid")),
      [f.root],
    );
    pid = Number(readFileSync(join(f.root, "harness-pid"), "utf8"));
    expect(first.child.kill("SIGKILL")).toBe(true);
    await first;
    expect(alive(pid)).toBe(true);
    const runs = join(f.main, ".git", "forge-lane-runs", "one");
    const record = join(runs, readdirSync(runs)[0]!, "run.json");
    const before = readFileSync(record, "utf8");
    f.run(["list"]);
    expect(readFileSync(record, "utf8")).toBe(before);
    writeFileSync(join(f.root, "mode"), "ok");
    second = f.run(["run", "one", "--role", "builder"]);
  } finally {
    writeFileSync(join(f.root, "finish"), "finish");
    await first;
    if (pid) confirmProcessExit("harness exit", pid);
  }
  const reclaimed = f.run(["run", "one", "--role", "builder"]);
  expect(second?.code).toBe(1);
  expect(second?.output.verdict).toBe("refused");
  expect(second?.output.next).toMatch(/wait|finish/i);
  expect(reclaimed.code).toBe(0);
  expect(existsSync(join(f.main, ".git", "forge-lane-one.lock"))).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "SIGTERM stops the harness and releases the lock",
  () => signalRun(false),
);
test("SIGTERM handler stops the real harness tree and releases the lock", () =>
  signalRun(true));

test("brief restores the wrong-issue stop rule verbatim", () => {
  const rule =
    "If the issue is wrong about the code, or already fixed on main, stop and say so with evidence instead of changing code.";
  expect(readFileSync(template, "utf8").replace(/\s+/g, " ")).toContain(rule);
});

test("empty reply fails with a typed verdict and the log path", () => {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "empty");
  const result = f.run(["run", "one", "--role", "builder"]);
  expect(result.code).toBe(1);
  expect(result.output.verdict).toBe("failed");
  expect(JSON.stringify(result.output)).toMatch(/no reply was written/i);
  expect(existsSync(result.output.log!)).toBe(true);
  expect(readFileSync(result.output.reply!, "utf8")).toBe("");
  const record = JSON.parse(
    readFileSync(join(result.output.folder!, "run.json"), "utf8"),
  ) as Record<string, unknown>;
  expect(record).toMatchObject({
    verdict: "failed",
    role: "builder",
    session: "fake-session",
  });
  expect(record.end).toMatch(/^\d{4}-/);
  writeFileSync(join(f.root, "mode"), "ok");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
});

test("a dead owner run lock is reclaimed and released", () => {
  const f = fixture();
  f.start();
  const dead = 2_147_483_647;
  let probe: NodeJS.ErrnoException | undefined;
  try {
    process.kill(dead, 0);
  } catch (error) {
    probe = error as NodeJS.ErrnoException;
  }
  expect(probe?.code).toBe("ESRCH");
  const lock = join(f.main, ".git", "forge-lane-one.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, `owner-${dead}-${randomUUID()}`), "");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
  expect(existsSync(lock)).toBe(false);
  expect(
    readdirSync(join(f.main, ".git")).filter((name) =>
      name.startsWith("forge-lane-one.lock"),
    ),
  ).toEqual([]);
});

test("reply guard releases the lane run lock after stopping the harness", () => {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "hang");
  const helper = join(f.root, "fast-clock.ts");
  writeFileSync(
    helper,
    `const now=Date.now;Date.now=()=>now()*1000;const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  const result = f.run(["run", "one", "--role", "builder"], f.caller, helper);
  expect(result.code).toBe(0);
  expect(result.output.stoppedAfterReply).toBe(true);
  expect(readFileSync(result.output.reply!, "utf8")).toBe(
    "Fixture final reply.",
  );
  expect(existsSync(join(f.main, ".git", "forge-lane-one.lock"))).toBe(false);
  writeFileSync(join(f.root, "mode"), "ok");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
});

test("a changed caller role model changes the launched Codex model", () => {
  const f = fixture();
  f.start();
  f.roles("fixture-other-model");
  const result = f.run(["run", "one", "--role", "builder"]);
  expect(result.code).toBe(0);
  expect(result.output.model).toBe("fixture-other-model");
  expectModel(f.attempts()[0]!, "fixture-other-model");
});

for (const reason of ["unknown role", "missing table", "unsupported harness"])
  test(`${reason} refuses with a typed verdict before launching Codex`, () => {
    const f = fixture();
    f.start();
    if (reason === "missing table") writeFileSync(f.config, "values: {}\n");
    if (reason === "unsupported harness")
      f.roles("gpt-6.1-sol", "unavailable-harness");
    const result = f.run([
      "run",
      "one",
      "--role",
      reason === "unknown role" ? "reviewer" : "builder",
    ]);
    expect(result.code).not.toBe(0);
    expect(result.output.verdict).toBe("refused");
    for (const key of [
      "role",
      "harness",
      "model",
      "effort",
      "session",
      "reply",
      "log",
      "folder",
      "exit",
      "next",
      "retries",
      "stoppedAfterReply",
    ])
      expect(Object.hasOwn(result.output, key)).toBe(true);
    expect(result.output.next.length).toBeGreaterThan(0);
    expect(f.attempts()).toEqual([]);
  });

test("custom prompt is persisted and passed to an explicit resumed session", () => {
  const f = fixture();
  f.start();
  const custom = join(f.root, "custom.md");
  writeFileSync(custom, "A custom continuation prompt.\n");
  const result = f.run([
    "run",
    "one",
    "--role",
    "builder",
    "--prompt",
    custom,
    "--resume",
    "prior-session",
  ]);
  expect(result.code).toBe(0);
  const attempt = f.attempts()[0]!;
  expect(attempt.args).toContain("resume");
  expect(attempt.args).toContain("prior-session");
  expect(attempt.prompt).toBe("A custom continuation prompt.\n");
  expect(readFileSync(join(result.output.folder!, "brief.md"), "utf8")).toBe(
    attempt.prompt,
  );
});

test("capacity retry resumes the same session at default tier", async () => {
  const f = fixture(),
    lane = f.start();
  const result = await f.direct(lane, "capacity");
  expect(result).toMatchObject({
    session: "fake-session",
    exit: 0,
    retries: 1,
    stoppedAfterReply: false,
  });
  expect(f.attempts()).toHaveLength(2);
  const retry = f.attempts()[1]!;
  expect(retry.args).toContain("resume");
  expect(retry.args).toContain("fake-session");
  expectModel(retry, "gpt-6.1-sol");
  expect(retry.args.join(" ")).toMatch(/service_tier[^ ]*default/);
  expect(readFileSync(result.reply!, "utf8")).toBe("Fixture final reply.");
});

test("capacity retries stop after three retries and retain failure evidence", async () => {
  const f = fixture(),
    lane = f.start();
  const result = await f.direct(lane, "limit");
  expect(result).toMatchObject({
    session: "fake-session",
    exit: 1,
    retries: 3,
    stoppedAfterReply: false,
  });
  expect(f.attempts()).toHaveLength(4);
  for (const attempt of f.attempts().slice(1)) {
    expect(attempt.args).toContain("resume");
    expect(attempt.args).toContain("fake-session");
  }
  expect(readFileSync(result.log!, "utf8")).toContain(
    "Selected model is at capacity",
  );
});

test("reply guard stops a lingering child after a reply and preserves the reply", async () => {
  const f = fixture(),
    lane = f.start(),
    before = Date.now();
  const result = await f.direct(lane, "hang");
  expect(Date.now() - before).toBeLessThan(10_000);
  expect(result.stoppedAfterReply).toBe(true);
  expect(result.retries).toBe(0);
  expect(readFileSync(result.reply!, "utf8")).toBe("Fixture final reply.");
  expect(f.attempts()).toHaveLength(1);
});

test("bound runner refuses run, resume and detached auto before any provider spawn", async () => {
  const { acquireLaneLock } = await import("../../tools/lane.ts");
  for (const site of ["target", "caller"] as const) {
    const f = roleFixture();
    const root =
      site === "caller" ? f.caller : join(f.main, ".worktrees", "one");
    for (const checkout of [f.main, root]) {
      mkdirSync(join(checkout, ".forge"), { recursive: true });
      writeFileSync(
        join(checkout, ".forge", "project.json"),
        JSON.stringify({ schema: 1, id: bindingFor().identity }),
      );
      writeFileSync(
        join(checkout, ".forge", "cloud.json"),
        JSON.stringify(bindingFor()),
      );
    }
    for (const extra of [[], ["--resume", "fixture-session"]]) {
      const result = await f.runRole("builder", extra);
      expect(result.code, site).toBe(1);
      expect(JSON.stringify(result.output)).toContain("Bound lane dispatch");
      expect(f.attempts()).toHaveLength(0);
      expect(existsSync(f.runs)).toBe(false);
    }
    for (const flags of [[], ["--detach"]]) {
      const common = join(f.main, ".git");
      const lock = join(common, "forge-lane-one.lock");
      const owner = `owner-${process.pid}-${randomUUID()}`;
      const unlock = acquireLaneLock(common, "one", owner);
      const prior = readFileSync(join(lock, owner), "utf8");
      try {
        const result = f.run(["auto", "one", ...flags]);
        expect(result.code, site).toBe(1);
        expect(JSON.stringify(result.output)).toContain("Bound lane dispatch");
        expect(f.attempts()).toHaveLength(0);
        expect(existsSync(f.runs)).toBe(false);
        expect(readdirSync(lock)).toEqual([owner]);
        expect(readFileSync(join(lock, owner), "utf8")).toBe(prior);
      } finally {
        unlock();
      }
    }
  }
  for (const harness of ["codex", "claude"]) {
    const f = fixture(),
      worktree = f.start();
    let reads = 0;
    await expect(
      f.direct(worktree, "capacity", undefined, harness, () => {
        reads++;
        return Promise.resolve();
      }),
    ).rejects.toThrow("capacity retry remains unavailable");
    expect(reads).toBe(1);
    expect(f.attempts()).toHaveLength(1);
  }
  const f = fixture(),
    worktree = f.start();
  await expect(
    f.direct(worktree, "ok", undefined, "codex", () =>
      Promise.reject(new Error("control stopped")),
    ),
  ).rejects.toThrow("control stopped");
  expect(f.attempts()).toHaveLength(0);
  const active = fixture(),
    target = active.start();
  let lost = false,
    reads = 0;
  let timer: () => Promise<void> = () => Promise.resolve();
  let renewal = Promise.resolve();
  const boundary = boundDispatch(
    (op) => {
      if (op === "lane.control") {
        reads++;
        return Promise.resolve({
          incarnation: "one",
          epoch: 1,
          stopped: false,
        });
      }
      return lost
        ? Promise.reject(new Error("renewal timeout"))
        : Promise.resolve({
            generation: 7,
            expiresAt: new Date(9000).toISOString(),
          });
    },
    "work-1",
    7,
    {
      now: () => 0,
      schedule: (run) => {
        timer = run;
        return () => {};
      },
    },
  );
  try {
    const result = await active.direct(
      target,
      "ok",
      undefined,
      "codex",
      boundary.beforeSpawn,
      () => {
        lost = true;
        renewal = timer();
      },
    );
    await renewal;
    expect(result.exit).toBe(0);
    expect(readFileSync(result.reply!, "utf8")).toBe("Fixture final reply.");
    await expect(boundary.beforeSpawn()).rejects.toThrow("renewal timeout");
    expect(active.attempts()).toHaveLength(1);
    expect(reads).toBe(1);
  } finally {
    await boundary.close();
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const abort = fixture(),
      checkout = abort.start();
    await expect(
      abort.direct(checkout, "ok", undefined, "codex", async () => {
        await Promise.resolve();
        process.emit(signal);
      }),
    ).rejects.toThrow();
    expect(abort.attempts()).toHaveLength(0);
  }
  const builder = fixture(),
    checkout = builder.start(),
    startingHead = builder.git(["rev-parse", "HEAD"], checkout);
  const actor = { kind: "agent" as const, id: "builder" },
    session = { id: "s1", device: "dev-1" };
  const grant = {
    subject: "issue:work-1",
    generation: 7,
    holder: { actor, session },
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const journal: BoundLaneRecord = {
    version: 1,
    id: "work-1",
    cloudId: "forge-1",
    active: true,
    grant,
    lane: {
      issue: "work-1",
      worktree: checkout,
      branch: "lane/one",
      brief: builder.brief,
      gitScope: createGitScope(builder.main, checkout),
    },
  };
  let row: StateRecord = {
    namespace: "forge/work",
    key: "lane",
    revision: 1,
    value: journal,
    updatedAt: new Date().toISOString(),
    updatedBy: actor,
  };
  const readHead = () =>
    Promise.resolve(builder.git(["rev-parse", "--verify", "HEAD"], checkout));
  const cloud: BoundCommand = () =>
    Promise.resolve({ id: "forge-1", status: "open", lease: grant });
  const command: BoundCommand = (op, input, generation) => {
    if (op === "lane.show") return Promise.resolve(journal.lane);
    if (op === "issue.renew")
      return Promise.resolve({
        id: "forge-1",
        generation: 7,
        expiresAt: grant.expiresAt,
      });
    if (op === "lane.control")
      return Promise.resolve({ incarnation: "one", epoch: 1, stopped: false });
    return boundLaneProgress(
      op,
      input as BoundProgressInput,
      { actor, session, leaseGeneration: generation ?? 7 },
      "dev-1",
      Date.now,
      bindingFor(),
      { get: () => row },
      cloud,
      (value, revision) => {
        expect(revision).toBe(row.revision);
        row = { ...row, value, revision: revision + 1 };
        return Promise.resolve(row);
      },
      { lanes: { autopilot: { budgets: { reviewRounds: 1, calls: 20 } } } },
      readHead,
    );
  };
  const runner = (await openBoundRunner(checkout, "forge-1", startingHead, () =>
    Promise.resolve({ command, readHead, close: () => Promise.resolve() }),
  ))!;
  try {
    const result = await builder.direct(
      checkout,
      "auto-move-always-gpt-6.1-sol",
      undefined,
      "codex",
      runner.beforeSpawn,
    );
    expect(result.exit).toBe(0);
    const actual = await readHead();
    expect(actual).not.toBe(startingHead);
    await expect(
      command(
        "lane.record",
        {
          id: "forge-1",
          action: 1,
          result: JSON.stringify({ head: startingHead, done: true }),
        },
        7,
      ),
    ).rejects.toMatchObject({ error: { code: "INPUT_CONFLICT" } });
    await runner.finish(true, true);
    expect((row.value as BoundLaneRecord).progress).toMatchObject({
      pending: false,
      actions: 1,
      records: 1,
      head: actual,
    });
  } finally {
    await runner.finish(false);
  }
  const afterBuild = structuredClone(row),
    actual = await readHead();
  const connect = () =>
    Promise.resolve({ command, readHead, close: () => Promise.resolve() });
  const doneOnly = (await openBoundRunner(
    checkout,
    "forge-1",
    actual,
    connect,
  ))!;
  await doneOnly.finish(true, true);
  expect(
    await command("lane.next", { id: "forge-1", head: actual }, 7),
  ).toMatchObject({ kind: "harness" });
  row = afterBuild;
  renameSync(
    join(builder.root, "direct-output"),
    join(builder.root, "build-output"),
  );
  const reviewer = (await openBoundRunner(
    checkout,
    "forge-1",
    actual,
    connect,
  ))!;
  try {
    expect(
      (
        await builder.direct(
          checkout,
          "ok",
          undefined,
          "codex",
          reviewer.beforeSpawn,
        )
      ).exit,
    ).toBe(0);
    await reviewer.finish(true, true, "reviewer");
    expect((row.value as BoundLaneRecord).progress?.review).toBe(1);
    expect(
      await command("lane.next", { id: "forge-1", head: actual }, 7),
    ).toMatchObject({ kind: "pause" });
  } finally {
    await reviewer.finish(false);
  }
  const display = roleFixture(),
    attached = join(display.main, ".worktrees/one");
  for (const checkout of [display.main, attached]) {
    mkdirSync(join(checkout, ".forge"), { recursive: true });
    writeFileSync(
      join(checkout, ".forge/project.json"),
      JSON.stringify({ schema: 1, id: bindingFor().identity }),
    );
    writeFileSync(
      join(checkout, ".forge/cloud.json"),
      JSON.stringify(bindingFor()),
    );
  }
  const registry = join(display.main, ".git/forge-lanes.json");
  writeFileSync(
    registry,
    readFileSync(registry, "utf8").replace('"issue":"one"', '"issue":"work-1"'),
  );
  const control = resolve(import.meta.dirname, "../../tools/lane-control.ts"),
    entry = join(display.root, "bound-prefix.ts"),
    state = join(display.root, "state.json"),
    records = join(display.root, "records.json");
  const initial = {
    ...row,
    value: {
      ...journal,
      lane: {
        ...journal.lane,
        worktree: attached,
        brief: display.brief,
        gitScope: createGitScope(display.main, attached),
      },
    },
  };
  const reset = () => {
    writeFileSync(state, JSON.stringify(initial));
    writeFileSync(records, "[]");
  };
  reset();
  writeFileSync(
    entry,
    `import {mock} from 'bun:test';
import {openBoundRunner} from ${JSON.stringify(control)};
import {boundLaneProgress} from ${JSON.stringify(resolve(import.meta.dirname, "../../src/blocks/work/bound-lane.ts"))};
import {readFileSync,writeFileSync} from 'node:fs';import {join} from 'node:path';import {spawnSync} from 'node:child_process';
const original=openBoundRunner;
let row=JSON.parse(readFileSync(${JSON.stringify(state)},'utf8'));
const grant=row.value.grant,root=row.value.lane.worktree;
const readHead=()=>Promise.resolve(spawnSync('git',['rev-parse','--verify','HEAD'],{cwd:root,encoding:'utf8',windowsHide:true}).stdout.trim());
const command=(op,input,generation)=>{
 if(op==='lane.show')return Promise.resolve(row.value.lane);
 if(op==='issue.renew')return Promise.resolve({generation:grant.generation,expiresAt:grant.expiresAt});
 if(op==='lane.control')return Promise.resolve({incarnation:'one',epoch:1,stopped:readFileSync(join(process.env.LANE_FIXTURE,'mode'),'utf8')==='refused'});
 if(op==='lane.record')writeFileSync(${JSON.stringify(records)},JSON.stringify([...JSON.parse(readFileSync(${JSON.stringify(records)},'utf8')),JSON.parse(input.result)]));
 return boundLaneProgress(op,input,{...grant.holder,leaseGeneration:generation??grant.generation},'dev-1',Date.now,${JSON.stringify(bindingFor())},{get:()=>row},
 ()=>Promise.resolve({id:'forge-1',status:'open',lease:grant}), (value,revision)=>{if(revision!==row.revision)throw Error('revision');row={...row,value,revision:revision+1};writeFileSync(${JSON.stringify(state)},JSON.stringify(row));return Promise.resolve(row);},
 {lanes:{autopilot:{budgets:{calls:2,reviewRounds:1}}}},readHead);
};
mock.module(${JSON.stringify(control)},()=>({openBoundRunner:(root,id,head)=>original(root,id,head,()=>Promise.resolve({command,readHead,close:()=>Promise.resolve()}),{now:Date.now,schedule:()=>()=>{}})}));
const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  const issueStub = join(display.root, "fake-forge.mjs"),
    stub = readFileSync(issueStub, "utf8");
  for (const shown of ["forge-1", "forge-2"]) {
    writeFileSync(issueStub, stub.replace("id:input.id", `id:'${shown}'`));
    const result = display.run(
      ["run", "work-1", "--role", "builder"],
      display.caller,
      entry,
    );
    expect(result.code).toBe(shown === "forge-1" ? 0 : 1);
    expect(display.attempts()).toHaveLength(1);
  }
  const outcomes = () => JSON.parse(readFileSync(records, "utf8")) as object[];
  writeFileSync(issueStub, stub.replace("id:input.id", "id:'forge-1'"));
  for (const [mode, role] of [
    ["fail", "reviewer"],
    ["no-reply", "builder"],
    ["limit", "reviewer"],
    ["refused", "builder"],
  ]) {
    reset();
    writeFileSync(join(display.root, "mode"), mode!);
    const before = display.attempts().length;
    const result = display.run(
      ["run", "work-1", "--role", role!],
      display.caller,
      entry,
    );
    expect(result.code).toBe(1);
    expect(display.attempts()).toHaveLength(
      before + Number(mode !== "refused"),
    );
    expect(outcomes()).toEqual(
      mode === "refused"
        ? []
        : [
            {
              head: display.git(["rev-parse", "HEAD"], attached),
              failed: true,
              ...(role === "reviewer" ? { review: true } : {}),
            },
          ],
    );
    expect(JSON.parse(readFileSync(state, "utf8")) as object).toMatchObject({
      value: {
        progress: {
          records: Number(mode !== "refused"),
          review: Number(role === "reviewer"),
        },
      },
    });
  }
  reset();
  writeFileSync(join(display.root, "mode"), "fail");
  const before = display.attempts().length;
  expect(
    display.run(["run", "work-1", "--role", "builder"], display.caller, entry)
      .code,
  ).toBe(1);
  expect(outcomes()).toHaveLength(1);
  expect(display.attempts()).toHaveLength(before + 1);
  expect(
    display.run(["run", "work-1", "--role", "builder"], display.caller, entry)
      .code,
  ).toBe(1);
  expect(outcomes()).toHaveLength(2);
  expect(display.attempts()).toHaveLength(before + 2);
  expect(
    display.run(["run", "work-1", "--role", "builder"], display.caller, entry)
      .code,
  ).toBe(1);
  expect(outcomes()).toHaveLength(2);
  expect(display.attempts()).toHaveLength(before + 2);
});
