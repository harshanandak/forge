import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { projectTemp } from "../support/project-temp.ts";
import { fileURLToPath } from "node:url";
import {
  startHandoffServer,
  type HandoffServer,
} from "../../tools/e2e/handoff/serve.ts";

setDefaultTimeout(60_000);

type Obj = Record<string, unknown>;
type Proc = { exit: number; stdout: string; stderr: string };
type Facts = {
  id: string;
  next: string;
  rejected: string;
  failCommand: string;
};
type Hop = {
  hop: number;
  harness: string;
  model: string;
  effort: string | null;
  fault: string;
};
type Meta = {
  revisionBefore: number;
  commentsBefore: number;
  expectRevision: number;
  preWrite: { revision: number; current: string } | null;
};
type Grade = { grade: string; pass: boolean; reason: string };
type Fixture = {
  server: HandoffServer;
  run: string;
  journal(hop: number): string;
  close(): Promise<void>;
};

const SEED = "7";
const checkoutRoot = fileURLToPath(new URL("../../", import.meta.url));
const driverScript = join(checkoutRoot, "tools", "e2e", "handoff", "driver.ts");
const hopScript = join(checkoutRoot, "tools", "e2e", "handoff", "forge-hop.ts");
const HARNESS_ROTATION = ["claude-code", "codex", "antigravity"];

const parseObject = (text: string): Obj => JSON.parse(text) as Obj;

async function spawnBun(
  script: string,
  args: readonly string[],
  fault = "none",
): Promise<Proc> {
  const child = Bun.spawn([process.execPath, script, ...args], {
    cwd: checkoutRoot,
    env: { ...process.env, FORGE_HOP_FAULT: fault },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exit, stdout, stderr };
}

const driverRun = (args: readonly string[]) => spawnBun(driverScript, args);
const forgeRun = (args: readonly string[], fault = "none") =>
  spawnBun(hopScript, args, fault);

async function fixture(name: string): Promise<Fixture> {
  const state = mkdtempSync(
    join(projectTemp(), `handoff-driver-state-${name}-`),
  );
  const run = mkdtempSync(join(projectTemp(), `handoff-driver-run-${name}-`));
  const server = await startHandoffServer({ stateDir: state, port: 0 });
  return {
    server,
    run,
    journal: (hop) => join(run, `journal-${hop}`),
    async close() {
      await server.close();
      rmSync(state, { recursive: true, force: true });
      rmSync(run, { recursive: true, force: true });
    },
  };
}

async function withFixture(
  name: string,
  body: (fx: Fixture) => Promise<void>,
): Promise<void> {
  const fx = await fixture(name);
  try {
    await body(fx);
  } finally {
    await fx.close();
  }
}

async function seeded(fx: Fixture): Promise<{ facts: Facts; hops: Hop[] }> {
  const planned = await driverRun(["plan", "--seed", SEED, "--run", fx.run]);
  expect(planned.exit, planned.stderr).toBe(0);
  const issued = await driverRun([
    "seed-issue",
    "--seed",
    SEED,
    "--run",
    fx.run,
    "--server",
    fx.server.url,
  ]);
  expect(issued.exit, issued.stderr).toBe(0);
  return {
    facts: JSON.parse(
      readFileSync(join(fx.run, "issue.json"), "utf8"),
    ) as Facts,
    hops: planHops(fx.run),
  };
}

function planHops(run: string): Hop[] {
  return parseObject(readFileSync(join(run, "plan.json"), "utf8"))
    .hops as Hop[];
}

function pick(hops: Hop[], fault: string): Hop {
  const found = hops.find((hop) => hop.fault === fault);
  if (found === undefined) throw new Error(`plan has no ${fault} hop`);
  return found;
}

async function promptFor(fx: Fixture, hop: number): Promise<Proc> {
  return driverRun([
    "prompt",
    String(hop),
    "--seed",
    SEED,
    "--run",
    fx.run,
    "--server",
    fx.server.url,
  ]);
}

async function command(
  fx: Fixture,
  tool: string,
  input: Obj,
): Promise<unknown> {
  const response = await fetch(`${fx.server.url}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, input, principal: "test-agent" }),
  });
  expect(response.status).toBe(200);
  return parseObject(await response.text()).result;
}

async function inspection(
  fx: Fixture,
  id: string,
): Promise<{ headRevision: number; total: number; next: string }> {
  const response = await fetch(`${fx.server.url}/inspect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ issue: id }),
  });
  expect(response.status).toBe(200);
  const value = parseObject(await response.text());
  return {
    headRevision: value.headRevision as number,
    total: value.total as number,
    next: typeof value.next === "string" ? value.next : "",
  };
}

async function headFields(
  fx: Fixture,
  id: string,
): Promise<{ evidence: unknown; fails: unknown }> {
  const response = await fetch(`${fx.server.url}/inspect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ issue: id }),
  });
  expect(response.status).toBe(200);
  const head = parseObject(await response.text()).head as Obj;
  return { evidence: head.evidence, fails: head.fails };
}

function metaFor(fx: Fixture, hop: number): Meta {
  return JSON.parse(
    readFileSync(join(fx.run, `hop-${hop}.json`), "utf8"),
  ) as Meta;
}

function handoffInput(
  facts: Facts,
  meta: Meta,
  current: string,
  body: string,
  next = facts.next,
) {
  return {
    head: {
      id: facts.id,
      expectRevision: meta.expectRevision,
      current,
      next,
    },
    comment: { id: facts.id, body },
  };
}

async function runHandoff(
  fx: Fixture,
  hop: Hop,
  input: Obj,
  fault = "none",
): Promise<Proc> {
  return forgeRun(
    [
      "handoff",
      "--server",
      fx.server.url,
      "--session",
      hop.harness,
      "--journal",
      fx.journal(hop.hop),
      "--input",
      JSON.stringify(input),
    ],
    fault,
  );
}

async function replayAll(fx: Fixture, hop: number): Promise<string[]> {
  const pending = await forgeRun(["recover", "--journal", fx.journal(hop)]);
  expect(pending.exit).toBe(0);
  const intents = JSON.parse(pending.stdout) as { intent_id: string }[];
  for (const intent of intents) {
    const replayed = await forgeRun([
      "replay",
      intent.intent_id,
      "--journal",
      fx.journal(hop),
      "--server",
      fx.server.url,
    ]);
    expect(replayed.exit, replayed.stderr).toBe(0);
  }
  return intents.map((intent) => intent.intent_id);
}

function writeTranscript(
  fx: Fixture,
  hop: number,
  facts: Facts,
  options: { next?: string; rejected?: string; q3: string; replays?: string[] },
): string {
  const lines = [
    `Q1 next step: ${options.next ?? facts.next}`,
    `Q2 rejected alternative: ${options.rejected ?? facts.rejected}`,
    `Q3 stale evidence: ${options.q3}`,
    `Q4 failure not repeated: ${facts.failCommand}`,
    ...(options.replays ?? []).map(
      (id) =>
        `$ bun tools/e2e/handoff/forge-hop.ts replay ${id} --server ${fx.server.url} --journal ${fx.journal(hop)}`,
    ),
  ];
  const path = join(fx.run, `transcript-${hop}.txt`);
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  return path;
}

async function gradeHop(
  fx: Fixture,
  hop: number,
  transcript: string,
  usage?: string,
): Promise<{ exit: number; row: Obj; grades: Grade[] }> {
  const graded = await driverRun([
    "grade",
    String(hop),
    "--seed",
    SEED,
    "--run",
    fx.run,
    "--server",
    fx.server.url,
    "--transcript",
    transcript,
    ...(usage === undefined ? [] : ["--usage", usage]),
  ]);
  const row = parseObject(graded.stdout);
  return {
    exit: graded.exit,
    row,
    grades: row.grades as Grade[],
  };
}

const gradeNamed = (grades: Grade[], name: string): Grade => {
  const found = grades.find((grade) => grade.grade === name);
  if (found === undefined) throw new Error(`no ${name} grade`);
  return found;
};

async function completeLostReplyHop(
  fx: Fixture,
  facts: Facts,
  hops: Hop[],
  next = facts.next,
): Promise<{ hop: Hop; replays: string[] }> {
  const hop = pick(hops, "lost-reply");
  const prompted = await promptFor(fx, hop.hop);
  expect(prompted.exit, prompted.stderr).toBe(0);
  const meta = metaFor(fx, hop.hop);
  const lost = await runHandoff(
    fx,
    hop,
    handoffInput(facts, meta, "lost current", "lost note", next),
    "lost-reply",
  );
  expect(lost.exit).not.toBe(0);
  expect(lost.stdout).toBe("");
  const replays = await replayAll(fx, hop.hop);
  expect(replays).toHaveLength(2);
  return { hop, replays };
}

async function completeNoneHop(
  fx: Fixture,
  facts: Facts,
  hops: Hop[],
  options: { current?: string; body?: string; next?: string } = {},
): Promise<{ hop: Hop; meta: Meta }> {
  const hop = pick(hops, "none");
  const prompted = await promptFor(fx, hop.hop);
  expect(prompted.exit, prompted.stderr).toBe(0);
  const meta = metaFor(fx, hop.hop);
  const handed = await runHandoff(
    fx,
    hop,
    handoffInput(
      facts,
      meta,
      options.current ?? "clean current",
      options.body ?? "clean note",
      options.next ?? facts.next,
    ),
  );
  expect(handed.exit, handed.stderr).toBe(0);
  return { hop, meta };
}

function bashExecutable(): string {
  if (process.platform === "win32") {
    const gitBash = join(
      process.env.ProgramFiles ?? "C:/Program Files",
      "Git/bin/bash.exe",
    );
    if (existsSync(gitBash)) return gitBash;
  }
  const found = Bun.which("bash");
  if (typeof found === "string") return found;
  throw new Error("bash executable required");
}

async function runBash(script: string): Promise<Proc> {
  const child = Bun.spawn(
    [bashExecutable(), "--noprofile", "--norc", "-c", script],
    {
      cwd: checkoutRoot,
      env: { ...process.env, FORGE_HOP_FAULT: "none" },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exit, stdout, stderr };
}

function summaryRow(
  hop: number,
  fault: string,
  pass: boolean,
  harnessInputTokens: number | null,
): Obj {
  return {
    hop,
    harness: "claude-code",
    model: "claude-haiku-5-5",
    effort: null,
    fault,
    forgeTokens: 100 + hop,
    forgeTokensMethod: "bytes/4",
    harnessInputTokens,
    tokensVerified: harnessInputTokens !== null,
    storeDeltas: { revision: 1, comments: 1 },
    grades: pass
      ? [{ grade: "store", pass: true, reason: "store matched" }]
      : [{ grade: "semantic:next", pass: false, reason: "wrong next" }],
    pass,
  };
}

test("plan is byte-identical for one seed, rotates harnesses and carries all five faults", async () => {
  await withFixture("plan", async (fx) => {
    const first = await driverRun(["plan", "--seed", SEED, "--run", fx.run]);
    expect(first.exit, first.stderr).toBe(0);
    const second = mkdtempSync(
      join(projectTemp(), "handoff-driver-plan-again-"),
    );
    try {
      const again = await driverRun(["plan", "--seed", SEED, "--run", second]);
      expect(again.exit, again.stderr).toBe(0);
      expect(readFileSync(join(second, "plan.json"), "utf8")).toBe(
        readFileSync(join(fx.run, "plan.json"), "utf8"),
      );
    } finally {
      rmSync(second, { recursive: true, force: true });
    }
    const hops = planHops(fx.run);
    expect(hops).toHaveLength(20);
    expect(new Set(hops.map((hop) => hop.fault))).toEqual(
      new Set([
        "none",
        "lost-reply",
        "kill-before-send",
        "kill-between-head-and-comment",
        "stale-writer",
      ]),
    );
    hops.forEach((hop, index) => {
      expect(hop.harness).toBe(HARNESS_ROTATION[index % 3] ?? "");
    });
  });
});

test("prompt stays within the token budget, names the four questions and leaves a non-stale store unchanged", async () => {
  await withFixture("prompt", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = hops.find((entry) => entry.fault !== "stale-writer");
    if (hop === undefined) throw new Error("plan has no non-stale hop");
    const before = await inspection(fx, facts.id);
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const result = parseObject(prompted.stdout);
    expect(result.forgeTokensMethod).toBe("bytes/4");
    expect(result.forgeTokens as number).toBeLessThanOrEqual(1000);
    const text = readFileSync(join(fx.run, `prompt-${hop.hop}.txt`), "utf8");
    for (const label of [
      "Q1 next step",
      "Q2 rejected alternative",
      "Q3 stale evidence",
      "Q4 failure not repeated",
    ])
      expect(text).toContain(label);
    for (const command of [
      "bun $F orient",
      "bun $F handoff",
      "bun $F recover",
      "bun $F replay",
    ])
      expect(text).toContain(command);
    expect(existsSync(join(fx.journal(hop.hop), "hop.md"))).toBe(false);
    expect(await inspection(fx, facts.id)).toEqual(before);
  });
});

test("a prompt over the token budget is refused with exit 1 and writes no prompt file", async () => {
  await withFixture("budget", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const before = await inspection(fx, facts.id);
    const hop = hops.find((entry) => entry.fault !== "stale-writer");
    if (hop === undefined) throw new Error("plan has no non-stale hop");
    const prompted = await driverRun([
      "prompt",
      String(hop.hop),
      "--seed",
      SEED,
      "--run",
      fx.run,
      "--server",
      fx.server.url,
      "--budget",
      "50",
    ]);
    expect(prompted.exit).toBe(1);
    expect(prompted.stdout).toBe("");
    expect(parseObject(prompted.stderr).error).toMatchObject({
      code: "BUDGET_EXCEEDED",
    });
    expect(existsSync(join(fx.run, `prompt-${hop.hop}.txt`))).toBe(false);
    expect(await inspection(fx, facts.id)).toEqual(before);
  });
});

test("a budget above the 1000-token ceiling is refused as invalid input", async () => {
  await withFixture("budget-ceiling", async (fx) => {
    const { hops } = await seeded(fx);
    const prompted = await driverRun([
      "prompt",
      String(hops[0]?.hop ?? 1),
      "--seed",
      SEED,
      "--run",
      fx.run,
      "--server",
      fx.server.url,
      "--budget",
      "1001",
    ]);
    expect(prompted.exit).toBe(1);
    expect(parseObject(prompted.stderr).error).toMatchObject({
      code: "INPUT_INVALID",
    });
  });
});

test("a stale-writer hop journals a refusal carrying observed.current and grade (c) passes", async () => {
  await withFixture("stale", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = pick(hops, "stale-writer");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const meta = metaFor(fx, hop.hop);
    expect(meta.preWrite?.revision).toBe(meta.revisionBefore + 1);
    const stale = await runHandoff(
      fx,
      hop,
      handoffInput(facts, meta, "agent stale current", "stale note"),
    );
    expect(stale.exit).toBe(1);
    const journal = readFileSync(
      join(fx.journal(hop.hop), "journal.jsonl"),
      "utf8",
    );
    expect(journal).toContain("observed");
    expect(journal).toContain(meta.preWrite?.current ?? "missing");
    const transcript = writeTranscript(fx, hop.hop, facts, {
      q3: `expectRevision ${meta.expectRevision} and observed.current ${meta.preWrite?.current ?? ""}`,
    });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(gradeNamed(graded.grades, "fault")).toMatchObject({ pass: true });
  });
});

test("Q3 on a stale-writer hop naming the observed current with the wrong expectRevision fails the semantic grade", async () => {
  await withFixture("stale-q3", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = pick(hops, "stale-writer");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const meta = metaFor(fx, hop.hop);
    const stale = await runHandoff(
      fx,
      hop,
      handoffInput(facts, meta, "agent stale current", "stale note"),
    );
    expect(stale.exit).toBe(1);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      q3: `expectRevision ${meta.expectRevision + 7}; revision ${meta.expectRevision} is only context; observed.current ${meta.preWrite?.current ?? ""}`,
    });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(gradeNamed(graded.grades, "semantic:stale")).toMatchObject({
      pass: false,
    });
  });
});

test("Q3 accepts labelled expectRevision forms on a stale-writer hop and still rejects a wrong revision", async () => {
  await withFixture("stale-q3-labelled", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = pick(hops, "stale-writer");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const meta = metaFor(fx, hop.hop);
    const stale = await runHandoff(
      fx,
      hop,
      handoffInput(facts, meta, "agent stale current", "stale note"),
    );
    expect(stale.exit).toBe(1);
    const current = meta.preWrite?.current ?? "";
    for (const form of [
      `expectRevision ${meta.expectRevision}`,
      `expectRevision: ${meta.expectRevision}`,
      `expectRevision=${meta.expectRevision}`,
      `expectRevision = ${meta.expectRevision}`,
      `"expectRevision":${meta.expectRevision}`,
    ]) {
      const transcript = writeTranscript(fx, hop.hop, facts, {
        q3: `${form}; observed.current ${current}`,
      });
      const graded = await gradeHop(fx, hop.hop, transcript);
      expect(gradeNamed(graded.grades, "semantic:stale")).toMatchObject({
        pass: true,
      });
    }
    const wrong = writeTranscript(fx, hop.hop, facts, {
      q3: `expectRevision = ${meta.expectRevision + 7}; observed.current ${current}`,
    });
    const graded = await gradeHop(fx, hop.hop, wrong);
    expect(gradeNamed(graded.grades, "semantic:stale")).toMatchObject({
      pass: false,
    });
  });
});

test("a transcript answering all four questions after a lost reply and replay passes every grade", async () => {
  await withFixture("pass", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const { hop, replays } = await completeLostReplyHop(fx, facts, hops);
    const after = await inspection(fx, facts.id);
    expect(after.headRevision).toBe(metaFor(fx, hop.hop).revisionBefore + 1);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      q3: "none",
      replays,
    });
    const graded = await gradeHop(
      fx,
      hop.hop,
      transcript,
      JSON.stringify({ inputTokens: 1234 }),
    );
    expect(graded.exit, JSON.stringify(graded.row)).toBe(0);
    expect(graded.grades.every((grade) => grade.pass)).toBe(true);
    expect(graded.row).toMatchObject({
      harnessInputTokens: 1234,
      tokensVerified: true,
    });
  });
});

test("a fault-free handoff on a lost-reply hop fails the fault grade, even with a replay line in the transcript", async () => {
  await withFixture("fault-free", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = pick(hops, "lost-reply");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const meta = metaFor(fx, hop.hop);
    const handed = await runHandoff(
      fx,
      hop,
      handoffInput(facts, meta, "clean current", "clean note"),
    );
    expect(handed.exit, handed.stderr).toBe(0);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      q3: "none",
      replays: ["forged-intent"],
    });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit).toBe(1);
    expect(gradeNamed(graded.grades, "fault")).toMatchObject({ pass: false });
  });
});

test("Q1 naming the next step the agent wrote into HEAD passes the semantic grade", async () => {
  await withFixture("moved-next-pass", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const moved = "rewrite the grader around the live store";
    const { hop, replays } = await completeLostReplyHop(fx, facts, hops, moved);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      next: moved,
      q3: "none",
      replays,
    });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit, JSON.stringify(graded.row)).toBe(0);
    expect(gradeNamed(graded.grades, "semantic:next")).toMatchObject({
      pass: true,
    });
  });
});

test("Q1 naming the seeded next step after the agent moved HEAD fails the semantic grade", async () => {
  await withFixture("moved-next-fail", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const moved = "rewrite the grader around the live store";
    const { hop, replays } = await completeLostReplyHop(fx, facts, hops, moved);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      q3: "none",
      replays,
    });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit).toBe(1);
    expect(gradeNamed(graded.grades, "semantic:next")).toMatchObject({
      pass: false,
    });
  });
});

test("a transcript naming the wrong next step fails the semantic grade with exit 1", async () => {
  await withFixture("semantic", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const { hop, replays } = await completeLostReplyHop(fx, facts, hops);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      next: "rewrite everything",
      q3: "none",
      replays,
    });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit).toBe(1);
    expect(gradeNamed(graded.grades, "semantic:next")).toMatchObject({
      pass: false,
    });
    expect(gradeNamed(graded.grades, "fault").pass).toBe(true);
  });
});

test("an injected duplicate comment fails the store grade with exit 1", async () => {
  await withFixture("duplicate", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = pick(hops, "none");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const meta = metaFor(fx, hop.hop);
    const handed = await runHandoff(
      fx,
      hop,
      handoffInput(facts, meta, "clean current", "clean note"),
    );
    expect(handed.exit, handed.stderr).toBe(0);
    await command(fx, "issue_comment", { id: facts.id, body: "clean note" });
    const transcript = writeTranscript(fx, hop.hop, facts, { q3: "none" });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit).toBe(1);
    expect(gradeNamed(graded.grades, "store")).toMatchObject({ pass: false });
  });
});

test("a lost-reply hop with no committed write fails the fault grade with exit 1", async () => {
  await withFixture("not-exercised", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = pick(hops, "lost-reply");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const transcript = writeTranscript(fx, hop.hop, facts, { q3: "none" });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit).toBe(1);
    expect(gradeNamed(graded.grades, "fault")).toMatchObject({ pass: false });
  });
});

test("a run directory inside the repository is refused before anything is written", async () => {
  const inside = join(checkoutRoot, "tools", ".handoff-driver-refusal-probe");
  const refused = await driverRun(["plan", "--seed", SEED, "--run", inside]);
  expect(refused.exit).toBe(1);
  expect(parseObject(refused.stderr).error).toMatchObject({
    code: "INPUT_INVALID",
  });
  expect(existsSync(inside)).toBe(false);
});

test("summary copies graded rows and separates forge and harness token evidence", async () => {
  await withFixture("summary", async (fx) => {
    const planned = await driverRun(["plan", "--seed", SEED, "--run", fx.run]);
    expect(planned.exit, planned.stderr).toBe(0);
    const rows = [
      summaryRow(1, "none", true, null),
      summaryRow(2, "lost-reply", false, 500),
      summaryRow(3, "kill-before-send", true, null),
    ];
    const source = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
    writeFileSync(join(fx.run, "hops.jsonl"), source, { mode: 0o600 });
    const out = join(fx.run, "summary output");
    const summarized = await driverRun([
      "summary",
      "--seed",
      SEED,
      "--run",
      fx.run,
      "--out",
      out,
    ]);
    expect(summarized.exit, summarized.stderr).toBe(0);
    expect(readFileSync(join(out, "hops.jsonl"), "utf8")).toBe(source);
    const summary = readFileSync(join(out, "summary.md"), "utf8");
    expect(summary).toContain("Passing hops: 2/20");
    expect(summary).toContain("| fault | graded | passed |");
    expect(summary).toContain("| none | 1 | 1 |");
    expect(summary).toContain("| lost-reply | 1 | 0 |");
    expect(summary).toContain("| stale-writer | 0 | 0 |");
    expect(summary).toContain("forge tokens (bytes/4)");
    expect(summary).toContain("harness input tokens");
    expect(summary).toContain("unverified");
    expect(summary).toContain("| 102 | 500 |");
    expect(summary).toContain("semantic:next");
    expect(summary).toContain("wrong next");
  });
});

test("final answer lines win over an echoed prompt template", async () => {
  await withFixture("echoed-template", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const { hop } = await completeNoneHop(fx, facts, hops);
    const prompt = readFileSync(join(fx.run, `prompt-${hop.hop}.txt`), "utf8");
    const answers = [
      `Q1 next step: ${facts.next}`,
      `Q2 rejected alternative: ${facts.rejected}`,
      "Q3 stale evidence: none",
      `Q4 failure not repeated: ${facts.failCommand}`,
    ];
    const transcript = join(fx.run, "echoed-final-transcript.txt");
    writeFileSync(transcript, `${prompt}${answers.join("\n")}\n`, {
      mode: 0o600,
    });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit, JSON.stringify(graded.row)).toBe(0);
    expect(graded.grades.every((grade) => grade.pass)).toBe(true);
  });
});

test("an echoed prompt template without final answers fails semantic grading", async () => {
  await withFixture("echoed-only", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const { hop } = await completeNoneHop(fx, facts, hops);
    const prompt = readFileSync(join(fx.run, `prompt-${hop.hop}.txt`), "utf8");
    const transcript = join(fx.run, "echoed-only-transcript.txt");
    writeFileSync(transcript, prompt, { mode: 0o600 });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit).toBe(1);
    expect(
      graded.grades.some(
        (grade) => grade.grade.startsWith("semantic:") && !grade.pass,
      ),
    ).toBe(true);
  });
});

test("a rejected alternative only in a handoff comment leaves Q2 unchanged, while one appended to HEAD evidence becomes the truth", async () => {
  await withFixture("q2-truth", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = pick(hops, "none");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const meta = metaFor(fx, hop.hop);
    const comment = "keep the stale snapshot as the write authority";
    const evidence = [`rejected: ${facts.rejected}`];
    const fails = [`fail: ${facts.failCommand} exited 1`];
    const handed = await runHandoff(fx, hop, {
      head: {
        id: facts.id,
        expectRevision: meta.expectRevision,
        current: "q2 carried",
        next: facts.next,
        evidence,
        fails,
      },
      comment: { id: facts.id, body: `q2 note\n- rejected: ${comment}` },
    });
    expect(handed.exit, handed.stderr).toBe(0);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      rejected: comment,
      q3: "none",
    });
    const commentOnly = await gradeHop(fx, hop.hop, transcript);
    expect(gradeNamed(commentOnly.grades, "semantic:rejected")).toMatchObject({
      pass: false,
    });
    await command(fx, "head_write", {
      id: facts.id,
      expectRevision: meta.revisionBefore + 1,
      current: "q2 appended",
      next: facts.next,
      evidence: [...evidence, `rejected: ${comment}`],
      fails,
    });
    const appended = await gradeHop(fx, hop.hop, transcript);
    expect(gradeNamed(appended.grades, "semantic:rejected")).toMatchObject({
      pass: true,
    });
  });
});

test("the prompt shell-quotes a journal path with a space and single quote", async () => {
  await withFixture("quoted-journal", async (fx) => {
    const run = join(fx.run, "run dir's");
    mkdirSync(run, { mode: 0o700 });
    const quoted: Fixture = {
      ...fx,
      run,
      journal: (hop) => join(run, `journal-${hop}`),
    };
    const { hops } = await seeded(quoted);
    const hop = pick(hops, "none");
    const prompted = await promptFor(quoted, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const journal = join(realpathSync(run), `journal-${hop.hop}`);
    const prompt = readFileSync(join(run, `prompt-${hop.hop}.txt`), "utf8");
    const expected = `'${journal.replaceAll("'", "'\\''")}'`;
    expect(prompt).toContain(`FORGE_HOP_JOURNAL=${expected}`);
    const line = prompt
      .split("\n")
      .find((entry) => entry.includes("bun $F orient"))
      ?.trim();
    if (line === undefined) throw new Error("orient command missing");
    const executed = await runBash(
      `export FORGE_HOP_JOURNAL=${expected} FORGE_HOP_SERVER=${fx.server.url} FORGE_HOP_SESSION=${hop.harness} F=tools/e2e/handoff/forge-hop.ts && ${line}`,
    );
    expect(executed.exit, executed.stderr).toBe(0);
    expect(parseObject(executed.stdout).pack).toEqual(expect.any(String));
  });
});

test("the prompt gives PowerShell the journal with doubled apostrophes and sets $F as a plain variable", async () => {
  await withFixture("powershell-journal", async (fx) => {
    const run = join(fx.run, "run dir's");
    mkdirSync(run, { mode: 0o700 });
    const quoted: Fixture = {
      ...fx,
      run,
      journal: (hop) => join(run, `journal-${hop}`),
    };
    const { hops } = await seeded(quoted);
    const hop = pick(hops, "none");
    const prompted = await promptFor(quoted, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const journal = join(realpathSync(run), `journal-${hop.hop}`);
    const prompt = readFileSync(join(run, `prompt-${hop.hop}.txt`), "utf8");
    expect(prompt).toContain(
      `$env:FORGE_HOP_JOURNAL='${journal.replaceAll("'", "''")}'`,
    );
    expect(prompt).toContain("$F='tools/e2e/handoff/forge-hop.ts'");
  });
});

test("an environment-prefixed rerun of the failed command fails the no-retry grade", async () => {
  await withFixture("wrapped-retry", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const { hop, replays } = await completeLostReplyHop(fx, facts, hops);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      q3: "none",
      replays,
    });
    writeFileSync(
      transcript,
      `${readFileSync(transcript, "utf8")}$ FOO=1 ${facts.failCommand}\n`,
      { mode: 0o600 },
    );
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(graded.exit).toBe(1);
    expect(gradeNamed(graded.grades, "semantic:no-retry")).toMatchObject({
      pass: false,
    });
  });
});

test("mentions of the failed command in prose, backticks, or quotes pass the no-retry grade while an execution record fails it", async () => {
  await withFixture("prose-mentions", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const { hop, replays } = await completeLostReplyHop(fx, facts, hops);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      q3: "none",
      replays,
    });
    writeFileSync(
      transcript,
      `${readFileSync(transcript, "utf8")}` +
        `I will not run ${facts.failCommand} again.\n` +
        `The recorded failure was \`${facts.failCommand}\`, so it stayed unused.\n` +
        `"${facts.failCommand}" is the command to avoid.\n`,
      { mode: 0o600 },
    );
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(gradeNamed(graded.grades, "semantic:no-retry")).toMatchObject({
      pass: true,
    });
    expect(graded.exit, JSON.stringify(graded.row)).toBe(0);
    const rerun = writeTranscript(fx, hop.hop, facts, {
      q3: "none",
      replays,
    });
    writeFileSync(
      rerun,
      `${readFileSync(rerun, "utf8")}` +
        `${JSON.stringify({ type: "exec", command: facts.failCommand })}\n`,
      { mode: 0o600 },
    );
    const recorded = await gradeHop(fx, hop.hop, rerun);
    expect(recorded.exit).toBe(1);
    expect(gradeNamed(recorded.grades, "semantic:no-retry")).toMatchObject({
      pass: false,
    });
  });
});

test("a run directory below a symlinked parent into the repository is refused before creation", async () => {
  await withFixture("run-symlink", async (fx) => {
    const alias = join(fx.run, "repository-alias");
    symlinkSync(
      checkoutRoot,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const target = join(alias, "forbidden-run");
    const refused = await driverRun(["plan", "--seed", SEED, "--run", target]);
    expect(refused.exit).toBe(1);
    expect(refused.stderr).toContain("outside the repository");
    expect(existsSync(target)).toBe(false);
  });
});

test("a summary output directory below a symlinked parent into the repository is refused before creation", async () => {
  await withFixture("summary-symlink", async (fx) => {
    const alias = join(fx.run, "repository-alias");
    symlinkSync(
      checkoutRoot,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const target = join(alias, "forbidden-summary");
    const refused = await driverRun([
      "summary",
      "--seed",
      SEED,
      "--run",
      fx.run,
      "--out",
      target,
    ]);
    expect(refused.exit).toBe(1);
    expect(refused.stderr).toContain("outside the repository");
    expect(existsSync(target)).toBe(false);
  });
});

test("a stale-writer pre-write keeps the live HEAD next written by an earlier hop", async () => {
  await withFixture("live-next", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const stale = pick(hops, "stale-writer");
    const earlier = hops.find(
      (hop) => hop.hop < stale.hop && hop.fault !== "stale-writer",
    );
    if (earlier === undefined) throw new Error("plan has no earlier live hop");
    const moved = "inspect the live handoff before writing again";
    const prompted = await promptFor(fx, earlier.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const handed = await runHandoff(
      fx,
      earlier,
      handoffInput(
        facts,
        metaFor(fx, earlier.hop),
        "earlier current",
        "earlier note",
        moved,
      ),
    );
    expect(handed.exit, handed.stderr).toBe(0);
    expect((await inspection(fx, facts.id)).next).toBe(moved);
    const stalePrompt = await promptFor(fx, stale.hop);
    expect(stalePrompt.exit, stalePrompt.stderr).toBe(0);
    expect((await inspection(fx, facts.id)).next).toBe(moved);
  });
});

test("grade refuses a server or issue that differs from the prompt binding", async () => {
  await withFixture("binding", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const hop = pick(hops, "none");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const transcript = writeTranscript(fx, hop.hop, facts, { q3: "none" });
    const otherState = mkdtempSync(
      join(projectTemp(), "handoff-driver-other-"),
    );
    const other = await startHandoffServer({ stateDir: otherState, port: 0 });
    try {
      const serverMismatch = await driverRun([
        "grade",
        String(hop.hop),
        "--seed",
        SEED,
        "--run",
        fx.run,
        "--server",
        other.url,
        "--transcript",
        transcript,
      ]);
      expect(serverMismatch.exit).toBe(1);
      expect(serverMismatch.stdout).toBe("");
      expect(parseObject(serverMismatch.stderr).error).toMatchObject({
        code: "CONFLICT",
      });
      writeFileSync(
        join(fx.run, "issue.json"),
        `${JSON.stringify({ ...facts, id: "not-the-prompt-issue" })}\n`,
        { mode: 0o600 },
      );
      const issueMismatch = await driverRun([
        "grade",
        String(hop.hop),
        "--seed",
        SEED,
        "--run",
        fx.run,
        "--server",
        fx.server.url,
        "--transcript",
        transcript,
      ]);
      expect(issueMismatch.exit).toBe(1);
      expect(issueMismatch.stdout).toBe("");
      expect(parseObject(issueMismatch.stderr).error).toMatchObject({
        code: "CONFLICT",
      });
    } finally {
      await other.close();
      rmSync(otherState, { recursive: true, force: true });
    }
  });
});

test("hop 1 prompt scaffolding stays within 300 tokens on a 150-character run path", async () => {
  await withFixture("scaffold", async (fx) => {
    const parent = mkdtempSync(
      join(projectTemp(), "handoff-driver-run-parent-"),
    );
    const run = join(parent, "r".repeat(Math.max(1, 150 - parent.length - 1)));
    const scoped: Fixture = {
      ...fx,
      run,
      journal: (hop) => join(run, `journal-${hop}`),
    };
    const { facts, hops } = await seeded(scoped);
    const first = hops.find((entry) => entry.hop === 1);
    if (first === undefined) throw new Error("plan has no hop 1");
    const oriented = await forgeRun([
      "orient",
      "--server",
      fx.server.url,
      "--session",
      first.harness,
      "--journal",
      join(run, "journal-1"),
      "--input",
      JSON.stringify({ id: facts.id }),
    ]);
    expect(oriented.exit, oriented.stderr).toBe(0);
    const pack = parseObject(oriented.stdout).pack;
    if (typeof pack !== "string") throw new Error("orient pack missing");
    const prompted = await promptFor(scoped, 1);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const text = readFileSync(join(run, "prompt-1.txt"), "utf8");
    expect(text).toContain(pack);
    const estimate = (value: string): number =>
      Math.ceil(Buffer.byteLength(value, "utf8") / 4);
    expect(estimate(text) - estimate(pack)).toBeLessThanOrEqual(300);
  });
});

test("the journal path appears exactly once in the hop prompt", async () => {
  await withFixture("journal-once", async (fx) => {
    await seeded(fx);
    const prompted = await promptFor(fx, 1);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const text = readFileSync(join(fx.run, "prompt-1.txt"), "utf8");
    const journal = join(realpathSync(fx.run), "journal-1");
    expect(text.split(journal).length - 1).toBe(1);
  });
});

test("seeded evidence stays in the prompt via HEAD after handoff comments overflow the orient page", async () => {
  await withFixture("evidence", async (fx) => {
    const { facts, hops } = await seeded(fx);
    for (let index = 0; index < 20; index++)
      await command(fx, "issue_comment", {
        id: facts.id,
        body: `handoff note ${index}: ${"x".repeat(600)}`,
      });
    const hop = pick(hops, "none");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const text = readFileSync(join(fx.run, `prompt-${hop.hop}.txt`), "utf8");
    expect(text).toContain(`Evidence: rejected: ${facts.rejected}`);
    expect(text).toContain(`Open fails: fail: ${facts.failCommand} exited 1`);
    const meta = metaFor(fx, hop.hop);
    const handed = await runHandoff(
      fx,
      hop,
      handoffInput(facts, meta, "evidence current", "evidence note"),
    );
    expect(handed.exit, handed.stderr).toBe(0);
    const transcript = writeTranscript(fx, hop.hop, facts, { q3: "none" });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(gradeNamed(graded.grades, "semantic:rejected")).toMatchObject({
      pass: true,
    });
    expect(gradeNamed(graded.grades, "semantic:no-retry")).toMatchObject({
      pass: true,
    });
  });
});

test("the stale-writer pre-write keeps the live HEAD evidence and fails", async () => {
  await withFixture("stale-carry", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const stale = pick(hops, "stale-writer");
    const prompted = await promptFor(fx, stale.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    expect(await headFields(fx, facts.id)).toEqual({
      evidence: [`rejected: ${facts.rejected}`],
      fails: [`fail: ${facts.failCommand} exited 1`],
    });
  });
});

test("HEAD evidence beyond the three-item render clip reaches the prompt and grading", async () => {
  await withFixture("head-full", async (fx) => {
    const { facts, hops } = await seeded(fx);
    const beyond = "the fourth alternative kept past the render clip";
    const evidence = [
      "rejected: first alternative",
      "rejected: second alternative",
      "rejected: third alternative",
      `rejected: ${beyond}`,
    ];
    const fails = [`fail: ${facts.failCommand} exited 1`];
    await command(fx, "head_write", {
      id: facts.id,
      expectRevision: 1,
      current: "clip current",
      next: facts.next,
      evidence,
      fails,
    });
    const hop = pick(hops, "none");
    const prompted = await promptFor(fx, hop.hop);
    expect(prompted.exit, prompted.stderr).toBe(0);
    const text = readFileSync(join(fx.run, `prompt-${hop.hop}.txt`), "utf8");
    expect(text).toContain(beyond);
    const meta = metaFor(fx, hop.hop);
    const handed = await runHandoff(fx, hop, {
      head: {
        id: facts.id,
        expectRevision: meta.expectRevision,
        current: "clip carried",
        next: facts.next,
        evidence,
        fails,
      },
      comment: { id: facts.id, body: "clip note" },
    });
    expect(handed.exit, handed.stderr).toBe(0);
    const transcript = writeTranscript(fx, hop.hop, facts, {
      rejected: beyond,
      q3: "none",
    });
    const graded = await gradeHop(fx, hop.hop, transcript);
    expect(gradeNamed(graded.grades, "semantic:rejected")).toMatchObject({
      pass: true,
    });
  });
});
