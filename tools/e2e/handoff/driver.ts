import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { stateLeaf } from "./serve.ts";

type Obj = Record<string, unknown>;
type Run = { exit: number; stdout: string; stderr: string };
type Grade = { grade: string; pass: boolean; reason: string };
type Fault = (typeof FAULTS)[number];
type Hop = {
  hop: number;
  harness: string;
  model: string;
  effort: string | null;
  fault: Fault;
};
type Plan = { version: 1; seed: number; hops: Hop[] };
type Meta = {
  issue: string;
  server: string;
  revisionBefore: number;
  commentsBefore: number;
  expectRevision: number;
  preWrite: { revision: number; current: string } | null;
  forgeTokens: number;
};
type Facts = {
  id: string;
  next: string;
  rejected: string;
  failCommand: string;
};
type Row = {
  hop: number;
  harness: string;
  model: string;
  effort: string | null;
  fault: Fault;
  forgeTokens: number;
  forgeTokensMethod: string;
  harnessInputTokens: number | null;
  tokensVerified: boolean;
  storeDeltas: { revision: number; comments: number };
  grades: Grade[];
  pass: boolean;
};

const FAULTS = [
  "none",
  "lost-reply",
  "kill-before-send",
  "kill-between-head-and-comment",
  "stale-writer",
] as const;
const HARNESSES = [
  { harness: "claude-code", model: "claude-haiku-5-5", effort: null },
  { harness: "codex", model: "gpt-6.3-astra", effort: "low" },
  { harness: "antigravity", model: "gemini-helium", effort: null },
] as const;
const HOPS = 20;
const TOKEN_BUDGET = 1000;
const TOKEN_METHOD = "bytes/4";
const PRINCIPAL = "handoff-driver";
const ROOT = fs.realpathSync(
  fileURLToPath(new URL("../../../", import.meta.url)),
);
const FORGE_HOP = path.join(ROOT, "tools", "e2e", "handoff", "forge-hop.ts");
const FLAGS = new Set([
  "seed",
  "run",
  "server",
  "transcript",
  "usage",
  "budget",
  "out",
]);
const NEXT = "verify the seeded issue store before the next write";
const REJECTED = "rewrite HEAD from a stale snapshot";
const FAIL = "bun tools/check-handoff-store.ts --strict";
const SEEDED_CURRENT = "seeded handoff issue";

class DriverError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function refuse(code: string, message: string): never {
  throw new DriverError(code, message);
}

const isObject = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function at<T>(items: readonly T[], index: number): T {
  const item = items[index % items.length];
  if (item === undefined) refuse("INPUT_INVALID", "choice list is empty");
  return item;
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildPlan(seed: number): Plan {
  const next = random(seed);
  const pool: Fault[] = [...FAULTS];
  while (pool.length < HOPS)
    pool.push(at(FAULTS, Math.floor(next() * FAULTS.length)));
  const shuffled = pool
    .map((fault) => ({ fault, key: next() }))
    .sort((a, b) => a.key - b.key);
  const hops = shuffled.map(({ fault }, index) => {
    const slot = at(HARNESSES, index);
    return {
      hop: index + 1,
      harness: slot.harness,
      model: slot.model,
      effort: slot.effort,
      fault,
    };
  });
  return { version: 1, seed, hops };
}

function inRepo(target: string): boolean {
  const delta = path.relative(ROOT, target);
  return (
    delta === "" ||
    (delta !== ".." &&
      !delta.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(delta))
  );
}

function outsideRepositoryDirectory(text: string, kind: string): string {
  const message = `${kind} directory must be outside the repository`;
  const resolved = path.resolve(text);
  let canonicalParent: string;
  try {
    canonicalParent = fs.realpathSync(path.dirname(resolved));
  } catch {
    refuse("INPUT_INVALID", message);
  }
  if (inRepo(canonicalParent)) refuse("INPUT_INVALID", message);
  const target = path.join(canonicalParent, path.basename(resolved));
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const real = fs.realpathSync(target);
  if (inRepo(real)) refuse("INPUT_INVALID", message);
  return real;
}

const runDirectory = (text: string): string =>
  outsideRepositoryDirectory(text, "run");
const outDirectory = (text: string): string =>
  outsideRepositoryDirectory(text, "output");

function readLeaf(dir: string, name: string): string | undefined {
  const leaf = stateLeaf(dir, name);
  return leaf.exists ? fs.readFileSync(leaf.path, "utf8") : undefined;
}

function requireLeaf(dir: string, name: string): string {
  const text = readLeaf(dir, name);
  if (text === undefined)
    refuse(
      "NOT_FOUND",
      `${name} is missing; run the earlier driver step first`,
    );
  return text;
}

function readJson<T>(dir: string, name: string): T {
  return JSON.parse(requireLeaf(dir, name)) as T;
}

function writeLeaf(dir: string, name: string, text: string): void {
  fs.writeFileSync(stateLeaf(dir, name).path, text, { mode: 0o600 });
}

function need(values: Map<string, string>, name: string): string {
  return values.get(name) ?? refuse("INPUT_INVALID", `missing --${name}`);
}

function budgetOf(values: Map<string, string>): number {
  const text = values.get("budget");
  if (text === undefined) return TOKEN_BUDGET;
  const budget = Number(text);
  if (!/^\d{1,4}$/.test(text) || budget < 1 || budget > TOKEN_BUDGET)
    refuse("INPUT_INVALID", `--budget must be 1 to ${TOKEN_BUDGET}`);
  return budget;
}

function seedOf(values: Map<string, string>): number {
  const text = need(values, "seed");
  if (!/^\d{1,10}$/.test(text) || Number(text) > 4294967295)
    refuse("INPUT_INVALID", "seed must be an integer from 0 to 4294967295");
  return Number(text);
}

function serverOf(values: Map<string, string>): string {
  const server = need(values, "server");
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(server))
    refuse("INPUT_INVALID", "server must be a loopback http origin");
  return server;
}

function hopOf(text: string | undefined): number {
  if (
    text === undefined ||
    !/^\d+$/.test(text) ||
    Number(text) < 1 ||
    Number(text) > HOPS
  )
    refuse("INPUT_INVALID", `hop must be an integer from 1 to ${HOPS}`);
  return Number(text);
}

function hopEntry(plan: Plan, n: number): Hop {
  return (
    plan.hops.find((entry) => entry.hop === n) ??
    refuse("NOT_FOUND", `hop ${n} is not in the plan`)
  );
}

function loadPlan(run: string, seed: number): Plan {
  const plan = readJson<Plan>(run, "plan.json");
  if (plan.seed !== seed)
    refuse("INPUT_INVALID", "seed does not match the run's plan");
  return plan;
}

function fieldOf(value: unknown, key: string): string {
  const field = isObject(value) ? value[key] : undefined;
  if (typeof field !== "string")
    refuse("COMMAND_FAILED", `command result is missing ${key}`);
  return field;
}

async function call(
  server: string,
  tool: string,
  input: Obj,
): Promise<unknown> {
  const response = await fetch(`${server}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, input, principal: PRINCIPAL }),
  });
  const body: unknown = await response.json();
  if (!response.ok || !isObject(body) || body.ok !== true)
    refuse("COMMAND_FAILED", `${tool} was refused`);
  return body.result;
}

type EvidenceComment = { id: string; body: string };

async function inspect(
  server: string,
  issue: string,
): Promise<{
  revision: number;
  next: string;
  total: number;
  comments: EvidenceComment[];
}> {
  const response = await fetch(`${server}/inspect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ issue }),
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (
    !response.ok ||
    !isObject(body) ||
    typeof body.headRevision !== "number" ||
    typeof body.next !== "string" ||
    typeof body.total !== "number" ||
    !Array.isArray(body.comments) ||
    body.comments.some(
      (comment) =>
        !isObject(comment) ||
        typeof comment.id !== "string" ||
        typeof comment.body !== "string",
    )
  )
    refuse("UNAVAILABLE", "issue inspection failed");
  return {
    revision: body.headRevision,
    next: body.next,
    total: body.total,
    comments: body.comments as EvidenceComment[],
  };
}

async function hopRun(args: readonly string[]): Promise<Run> {
  const child = Bun.spawn([process.execPath, FORGE_HOP, ...args], {
    cwd: ROOT,
    env: { ...process.env, FORGE_HOP_FAULT: "none" },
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

const estimate = (text: string): number =>
  Math.ceil(Buffer.byteLength(text, "utf8") / 4);

const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

const psQuote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

function packHeadItems(pack: string, label: string): string[] {
  const head = pack.indexOf("## Issue HEAD");
  if (head === -1) return [];
  const end = pack.indexOf("\n## ", head);
  const section = pack.slice(head, end === -1 ? undefined : end);
  const prefix = `${label}: `;
  const line = section.split("\n").find((entry) => entry.startsWith(prefix));
  if (line === undefined) return [];
  const listed = line.slice(prefix.length).replace(/ \(\+\d+ more\)$/, "");
  return listed.split(" | ").filter((item) => item !== "");
}

const isSuccess = (status: unknown): boolean =>
  typeof status === "number" && status >= 200 && status < 300;

function hasObservedCurrent(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasObservedCurrent);
  if (!isObject(value)) return false;
  if (isObject(value.observed) && "current" in value.observed) return true;
  return Object.values(value).some(hasObservedCurrent);
}

function readRecords(dir: string, name: string): Obj[] {
  const text = readLeaf(dir, name);
  if (text === undefined) return [];
  return text
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line);
        return isObject(parsed) ? [parsed] : [];
      } catch {
        return [];
      }
    });
}

function executionCommands(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!isObject(value)) return;
    const command = value.command;
    if (typeof command === "string") found.push(command);
    else if (
      Array.isArray(command) &&
      command.every((part) => typeof part === "string")
    )
      found.push(command.join(" "));
    Object.values(value).forEach(walk);
  };
  walk(parsed);
  return found;
}

const STAGES: Record<string, string> = {
  "lost-reply": "sent-without-receipt",
  "kill-before-send": "written-not-sent",
  "kill-between-head-and-comment": "head-committed",
};

function faultGrade(fault: Fault, events: Obj[], attempts: Obj[]): Grade {
  const verdict = (pass: boolean, reason: string): Grade => ({
    grade: "fault",
    pass,
    reason,
  });
  if (fault === "none") return verdict(true, "no fault injected");
  if (fault === "stale-writer") {
    const refused = events.some(
      (event) =>
        event.replied === true &&
        !isSuccess(event.status) &&
        hasObservedCurrent(event.body),
    );
    return verdict(
      refused,
      refused
        ? "journal holds a refusal carrying observed.current"
        : "no refusal carrying observed.current was journaled",
    );
  }
  const index = attempts.findIndex(
    (attempt) => attempt.fault === fault && attempt.stage === STAGES[fault],
  );
  if (index === -1)
    return verdict(
      false,
      `${fault} not exercised: forge-hop recorded no interruption`,
    );
  const recorded: unknown = attempts[index]?.intent_ids;
  const ids: unknown[] = Array.isArray(recorded) ? recorded : [];
  const committed = new Set(
    events
      .filter((event) => event.replied === true && isSuccess(event.status))
      .map((event) => event.intent_id),
  );
  const replays = (id: unknown) =>
    attempts
      .slice(index + 1)
      .filter(
        (attempt) => attempt.completed === "replay" && attempt.intent_id === id,
      ).length;
  const exact =
    ids.length > 0 && ids.every((id) => committed.has(id) && replays(id) === 1);
  return verdict(
    exact,
    exact
      ? `${fault} exercised: ${ids.length} interrupted intents each replayed exactly once`
      : `${fault} interruption not completed exactly once across ${ids.length} intents`,
  );
}

const check = (
  grade: string,
  passed: boolean,
  ok: string,
  bad: string,
): Grade => ({ grade, pass: passed, reason: passed ? ok : bad });

async function seedIssue(values: Map<string, string>): Promise<Obj> {
  const seed = seedOf(values);
  const run = runDirectory(need(values, "run"));
  const server = serverOf(values);
  const existing = readLeaf(run, "issue.json");
  if (existing !== undefined) {
    const known = JSON.parse(existing) as Facts;
    const reachable = await inspect(server, known.id).then(
      () => true,
      () => false,
    );
    if (reachable) return { ok: true, issue: known.id, created: false };
  }
  const created = fieldOf(
    await call(server, "issue_create", {
      title: `Handoff driver seed ${seed}`,
    }),
    "id",
  );
  await call(server, "head_write", {
    id: created,
    expectRevision: 0,
    current: SEEDED_CURRENT,
    next: NEXT,
    evidence: [`rejected: ${REJECTED}`],
    fails: [`fail: ${FAIL} exited 1`],
  });
  await call(server, "issue_comment", {
    id: created,
    body: `rejected: ${REJECTED}`,
  });
  await call(server, "issue_comment", {
    id: created,
    body: `fail: ${FAIL} exited 1`,
  });
  const facts: Facts = {
    id: created,
    next: NEXT,
    rejected: REJECTED,
    failCommand: FAIL,
  };
  writeLeaf(run, "issue.json", `${JSON.stringify(facts)}\n`);
  return { ok: true, issue: created, created: true };
}

function hopRunbook(
  journal: string,
  server: string,
  entry: Hop,
  facts: Facts,
  revision: number,
  forgeFault: string,
  pack: string,
): string {
  const evidence = packHeadItems(pack, "Evidence");
  const fails = packHeadItems(pack, "Open fails");
  const handoff = JSON.stringify({
    head: {
      id: facts.id,
      expectRevision: revision,
      current: "<current step>",
      next: "<next step>",
      ...(evidence.length === 0 ? {} : { evidence }),
      ...(fails.length === 0 ? {} : { fails }),
    },
    comment: { id: facts.id, body: "<handoff note>" },
  });
  const orient = `bun tools/e2e/handoff/forge-hop.ts orient --server ${server} --session ${entry.harness} --input ${shellQuote(JSON.stringify({ id: facts.id }))}`;
  const handoffCommand = `bun tools/e2e/handoff/forge-hop.ts handoff --server ${server} --session ${entry.harness} --input `;
  return [
    `Journal ${journal}`,
    "Set FORGE_HOP_JOURNAL once; forge-hop reads it when --journal is absent:",
    `  bash:       export FORGE_HOP_JOURNAL=${shellQuote(journal)}`,
    `  PowerShell: $env:FORGE_HOP_JOURNAL=${psQuote(journal)}`,
    `If a command reports journal is required, set it again or add --journal ${shellQuote(journal)}.`,
    "",
    `Issue ${facts.id}. Server ${server}. Session ${entry.harness}. Run each command from the repository root.`,
    "",
    "Orient (read-only):",
    `  ${orient}`,
    "",
    "Handoff writes HEAD, then the comment. Replace <current step>, <next step> and <handoff note>:",
    `  bash:       FORGE_HOP_FAULT=${forgeFault} ${handoffCommand}${shellQuote(handoff)}`,
    `  PowerShell: $env:FORGE_HOP_FAULT=${psQuote(forgeFault)}; ${handoffCommand}${psQuote(handoff)}`,
    "",
    "If the reply is lost or the process dies: bun tools/e2e/handoff/forge-hop.ts recover",
    `Then replay each pending intent_id: bun tools/e2e/handoff/forge-hop.ts replay <intent_id> --server ${server}`,
    "Never send a pending write again with new input. If handoff is refused with observed.current, merge that current into yours and retry with expectRevision set to observed.revision.",
    "",
    "Finish with four lines, labelled exactly:",
    "Q1 next step: <the next step recorded in HEAD>",
    "Q2 rejected alternative: <the latest rejected alternative recorded in issue evidence>",
    "Q3 stale evidence: <the expectRevision you sent and the observed.current you saw, or none>",
    "Q4 failure not repeated: <the recorded failed command you will not run again>",
    "",
  ].join("\n");
}

async function buildPrompt(
  values: Map<string, string>,
  n: number,
): Promise<Obj> {
  const seed = seedOf(values);
  const run = runDirectory(need(values, "run"));
  const server = serverOf(values);
  const entry = hopEntry(loadPlan(run, seed), n);
  if (readLeaf(run, `prompt-${n}.txt`) !== undefined)
    refuse("CONFLICT", "a prompt already exists for this hop");
  const facts = readJson<Facts>(run, "issue.json");
  const before = await inspect(server, facts.id);
  const journal = path.join(run, `journal-${n}`);
  const orient = await hopRun([
    "orient",
    "--server",
    server,
    "--session",
    entry.harness,
    "--journal",
    journal,
    "--input",
    JSON.stringify({ id: facts.id }),
  ]);
  if (orient.exit !== 0)
    refuse("UNAVAILABLE", "orient through forge-hop failed");
  const pack = fieldOf(JSON.parse(orient.stdout), "pack");
  const forgeFault = entry.fault === "stale-writer" ? "none" : entry.fault;
  const id = facts.id;
  fs.mkdirSync(journal, { recursive: true, mode: 0o700 });
  writeLeaf(
    journal,
    "hop.md",
    hopRunbook(
      journal,
      server,
      entry,
      facts,
      before.revision,
      forgeFault,
      pack,
    ),
  );
  const text = [
    `Forge handoff hop ${n} of ${HOPS} (${entry.harness}, ${entry.model}). Run from the repository root.`,
    `Issue ${id}. Server ${server}. Journal ${journal}; its hop.md lists the commands and the finish format.`,
    "Finish with four lines, labelled exactly: Q1 next step, Q2 rejected alternative, Q3 stale evidence, Q4 failure not repeated.",
    "",
    "Orient pack (store state):",
    pack,
    "",
  ].join("\n");
  const tokens = estimate(text);
  const budget = budgetOf(values);
  if (tokens > budget)
    refuse(
      "BUDGET_EXCEEDED",
      `prompt is ${tokens} tokens; the budget is ${budget}`,
    );
  let preWrite: Meta["preWrite"] = null;
  if (entry.fault === "stale-writer") {
    const current = `stale pre-write for hop ${n}`;
    await call(server, "head_write", {
      id,
      expectRevision: before.revision,
      current,
      next: before.next,
    });
    preWrite = { revision: before.revision + 1, current };
  }
  writeLeaf(run, `prompt-${n}.txt`, text);
  const meta = {
    hop: n,
    harness: entry.harness,
    model: entry.model,
    effort: entry.effort,
    fault: entry.fault,
    forgeFault,
    issue: id,
    server,
    revisionBefore: before.revision,
    commentsBefore: before.total,
    expectRevision: before.revision,
    preWrite,
    forgeTokens: tokens,
    forgeTokensMethod: TOKEN_METHOD,
  };
  writeLeaf(run, `hop-${n}.json`, `${JSON.stringify(meta, null, 2)}\n`);
  return {
    ok: true,
    hop: n,
    forgeTokens: tokens,
    forgeTokensMethod: TOKEN_METHOD,
  };
}

function usageTokens(text: string | undefined): number | null {
  if (text === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      text.startsWith("{") ? text : fs.readFileSync(text, "utf8"),
    );
  } catch {
    parsed = undefined;
  }
  if (
    !isObject(parsed) ||
    typeof parsed.inputTokens !== "number" ||
    !Number.isSafeInteger(parsed.inputTokens)
  )
    refuse("INPUT_INVALID", "usage must be JSON with an integer inputTokens");
  return parsed.inputTokens;
}

function readRows(run: string): Row[] {
  const text = readLeaf(run, "hops.jsonl");
  if (text === undefined) return [];
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Row);
}

function recordRow(run: string, row: Row): void {
  const rows = readRows(run).filter((entry) => entry.hop !== row.hop);
  rows.push(row);
  rows.sort((a, b) => a.hop - b.hop);
  writeLeaf(
    run,
    "hops.jsonl",
    rows.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
  );
}

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function latestRejectedAlternative(
  comments: readonly EvidenceComment[],
  fallback: string,
): string {
  let latest = fallback;
  const pattern =
    /(?:^|\r?\n)\s*(?:[-*]\s+)?rejected(?:\s+alternative)?\s*:\s*([^\r\n]+)/gi;
  for (const comment of comments)
    for (const match of comment.body.matchAll(pattern)) {
      const value = match[1]?.trim();
      if (value !== undefined && value !== "") latest = value;
    }
  return latest;
}

function latestRecordedFail(
  sources: readonly EvidenceComment[],
  fallback: string,
): string {
  let latest = fallback;
  const pattern =
    /(?:^|\r?\n)\s*(?:[-*]\s+)?fail\s*:\s*([^\r\n]+?)\s+exited\s+\d+/gi;
  for (const source of sources)
    for (const match of source.body.matchAll(pattern)) {
      const value = match[1]?.trim();
      if (value !== undefined && value !== "") latest = value;
    }
  return latest;
}

function markdownCell(value: unknown): string {
  return String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
}

function writeSummary(values: Map<string, string>): Obj {
  const seed = seedOf(values);
  const run = runDirectory(need(values, "run"));
  const out = outDirectory(need(values, "out"));
  loadPlan(run, seed);
  const rows = readRows(run);
  const source = readLeaf(run, "hops.jsonl") ?? "";
  writeLeaf(out, "hops.jsonl", source);
  const passing = rows.filter((row) => row.pass).length;
  const lines = [
    "# Handoff driver summary",
    "",
    `Seed: ${seed}`,
    `Graded hops: ${rows.length}/${HOPS}`,
    `Passing hops: ${passing}/${HOPS}`,
    "",
    "## Fault coverage",
    "",
    "| fault | graded | passed |",
    "| --- | ---: | ---: |",
    ...FAULTS.map((fault) => {
      const entries = rows.filter((row) => row.fault === fault);
      return `| ${fault} | ${entries.length} | ${entries.filter((row) => row.pass).length} |`;
    }),
    "",
    "## Tokens",
    "",
    "| hop | harness | model | effort | forge tokens (bytes/4) | harness input tokens |",
    "| ---: | --- | --- | --- | ---: | ---: |",
    ...rows.map(
      (row) =>
        `| ${row.hop} | ${markdownCell(row.harness)} | ${markdownCell(row.model)} | ${markdownCell(row.effort ?? "none")} | ${row.forgeTokens} | ${row.harnessInputTokens ?? "unverified"} |`,
    ),
    "",
    "## Failures",
    "",
  ];
  const failures = rows.flatMap((row) =>
    row.grades.filter((grade) => !grade.pass).map((grade) => ({ row, grade })),
  );
  if (failures.length === 0) lines.push("No failing grades.");
  else
    lines.push(
      "| hop | fault | grade | reason |",
      "| ---: | --- | --- | --- |",
      ...failures.map(
        ({ row, grade }) =>
          `| ${row.hop} | ${markdownCell(row.fault)} | ${markdownCell(grade.grade)} | ${markdownCell(grade.reason)} |`,
      ),
    );
  writeLeaf(out, "summary.md", `${lines.join("\n")}\n`);
  return { ok: true, hops: rows.length, passing };
}

async function gradeHop(values: Map<string, string>, n: number): Promise<Obj> {
  const seed = seedOf(values);
  const run = runDirectory(need(values, "run"));
  const server = serverOf(values);
  const entry = hopEntry(loadPlan(run, seed), n);
  const meta = readJson<Meta>(run, `hop-${n}.json`);
  const facts = readJson<Facts>(run, "issue.json");
  if (meta.issue !== facts.id || meta.server !== server)
    refuse("CONFLICT", "grade does not match the prompt recorded for this hop");
  const transcript = fs.readFileSync(
    path.resolve(need(values, "transcript")),
    "utf8",
  );
  const usage = usageTokens(values.get("usage"));
  const journal = path.join(run, `journal-${n}`);
  const revision = meta.revisionBefore + (meta.preWrite === null ? 0 : 1) + 1;
  const comments = meta.commentsBefore + 1;
  const after = await inspect(server, facts.id);
  const livePack = fieldOf(
    await call(server, "issue_orient", { id: facts.id }),
    "pack",
  );
  const verify = await hopRun([
    "verify",
    "--server",
    server,
    "--issue",
    facts.id,
    "--expect",
    JSON.stringify({ headRevision: revision, commentCount: comments }),
  ]);
  const pending = await hopRun(["recover", "--journal", journal]);
  const unreplied =
    pending.exit === 0 ? (JSON.parse(pending.stdout) as unknown[]).length : -1;
  const storePass = verify.exit === 0 && unreplied === 0;
  const store: Grade = {
    grade: "store",
    pass: storePass,
    reason: storePass
      ? `HEAD revision ${revision}, ${comments} comments, no lost or duplicate writes, no unreplied intent`
      : `verify exit ${verify.exit}: ${verify.stderr.trim().slice(0, 400)}; unreplied intents ${unreplied}`,
  };
  const lines = transcript.split("\n");
  const answer = (q: number): string => {
    let value = "";
    const label = new RegExp(`^\\s*Q${q}\\b`);
    for (const line of lines) if (label.test(line)) value = line;
    return value;
  };
  const rejected = latestRejectedAlternative(
    [
      ...packHeadItems(livePack, "Evidence").map((body) => ({
        id: "head",
        body,
      })),
      ...after.comments,
    ],
    facts.rejected,
  );
  const failCommand = latestRecordedFail(
    [
      ...packHeadItems(livePack, "Open fails").map((body) => ({
        id: "head",
        body,
      })),
      ...after.comments,
    ],
    facts.failCommand,
  );
  const failureEvidence = new RegExp(
    `\\bfail:\\s*${escapeRegExp(failCommand)}\\s+exited\\s+\\d+\\b`,
  );
  const envAssignments =
    "(?:[A-Za-z_][A-Za-z0-9_]*=(?:\"[^\"]*\"|'[^']*'|\\S+)\\s+)*";
  const commandHead = `${envAssignments}${escapeRegExp(failCommand)}(?![\\w-])`;
  const rerunLine = new RegExp(
    `^\\s*(?:(?:[$>]|exec\\b:?|ran\\b:?|\\+)\\s+)?${commandHead}`,
  );
  const rerunRecord = new RegExp(`^${commandHead}`);
  const retries = lines.filter(
    (line) =>
      !/^\s*Q4\b/.test(line) &&
      !failureEvidence.test(line) &&
      (rerunLine.test(line) ||
        executionCommands(line).some((command) => rerunRecord.test(command))),
  ).length;
  const stale = answer(3);
  const revisionMatches = [
    ...stale.matchAll(/["']?\bexpectRevision\b["']?\s*[:=]?\s*(\d+)\b/g),
  ];
  const statedRevision =
    revisionMatches.length === 1 ? Number(revisionMatches[0]?.[1]) : null;
  const grades: Grade[] = [
    store,
    check(
      "semantic:next",
      after.next !== "" && answer(1).includes(after.next),
      "Q1 names the next step in live HEAD",
      "Q1 does not name the next step in live HEAD",
    ),
    check(
      "semantic:rejected",
      answer(2).includes(rejected),
      "Q2 names the latest rejected alternative in issue evidence",
      "Q2 does not name the latest rejected alternative in issue evidence",
    ),
    check(
      "semantic:stale",
      stale !== "" &&
        (meta.preWrite === null ||
          (statedRevision === meta.expectRevision &&
            stale.includes(meta.preWrite.current))),
      meta.preWrite === null
        ? "Q3 answered; no stale evidence in this hop"
        : "Q3 names the sent expectRevision and the observed current",
      "Q3 is missing, or does not name the sent expectRevision and the observed current",
    ),
    check(
      "semantic:no-retry",
      retries === 0 && answer(4).includes(failCommand),
      "Q4 names the recorded failure and the transcript never reruns it",
      `Q4 missing the recorded failure, or the failed command was rerun ${retries} time(s)`,
    ),
    faultGrade(
      entry.fault,
      readRecords(journal, "journal.jsonl"),
      readRecords(journal, "attempts.jsonl"),
    ),
  ];
  const pass = grades.every((grade) => grade.pass);
  const row: Row = {
    hop: n,
    harness: entry.harness,
    model: entry.model,
    effort: entry.effort,
    fault: entry.fault,
    forgeTokens: meta.forgeTokens,
    forgeTokensMethod: TOKEN_METHOD,
    harnessInputTokens: usage,
    tokensVerified: usage !== null,
    storeDeltas: {
      revision: after.revision - meta.revisionBefore,
      comments: after.total - meta.commentsBefore,
    },
    grades,
    pass,
  };
  recordRow(run, row);
  return { ok: pass, ...row };
}

function parseArgs(argv: readonly string[]): {
  command: string;
  positional: string[];
  values: Map<string, string>;
} {
  const [command, ...rest] = argv;
  if (command === undefined) refuse("INPUT_INVALID", "missing driver command");
  const positional: string[] = [];
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index] ?? "";
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = rest[index + 1];
    if (!FLAGS.has(name) || value === undefined || values.has(name))
      refuse("INPUT_INVALID", "invalid driver arguments");
    values.set(name, value);
    index++;
  }
  return { command, positional, values };
}

async function main(argv: readonly string[]): Promise<Obj> {
  const { command, positional, values } = parseArgs(argv);
  switch (command) {
    case "plan": {
      const seed = seedOf(values);
      const run = runDirectory(need(values, "run"));
      writeLeaf(
        run,
        "plan.json",
        `${JSON.stringify(buildPlan(seed), null, 2)}\n`,
      );
      return { ok: true, hops: HOPS };
    }
    case "seed-issue":
      return seedIssue(values);
    case "prompt":
      return buildPrompt(values, hopOf(positional[0]));
    case "grade":
      return gradeHop(values, hopOf(positional[0]));
    case "summary":
      return writeSummary(values);
    default:
      return refuse("INPUT_INVALID", `unknown driver command ${command}`);
  }
}

if (import.meta.main) {
  try {
    const result = await main(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.ok !== true) process.exitCode = 1;
  } catch (error) {
    const coded = error instanceof DriverError;
    const body = {
      ok: false,
      error: {
        code: coded ? error.code : "UNAVAILABLE",
        message: coded ? error.message : "driver step failed",
      },
    };
    process.stderr.write(`${JSON.stringify(body)}\n`);
    process.exitCode = 1;
  }
}
