import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  deviceLogin,
  jsonOf,
  mintInvite,
  provision,
  redeemInvite,
  removeDir,
  send,
  startWorker,
  stopWorker,
  type Reply,
} from "./tester-fixture.ts";

const LIVE = process.env.TWO_AGENT_LIVE === "1";
const RUN = randomBytes(6).toString("hex");
const SCOPE = `run-${RUN}`;
const BIG_SCOPE = `big-${RUN}`;
const ACTOR = `two-agent-${RUN}`;
const TESTER_SUBJECT = "user_ConformanceTester";
const SECOND_SUBJECT = "user_ConformanceSecond";
const COMMAND_BODY_MAX = 524_288;
const MCP_BODY_MAX = 65_536;
const NOTE_TEXT_MAX = 8_000;

const secrets: string[] = [];
const seal = (value: string | undefined): void => {
  if (value !== undefined && value.length >= 8 && !secrets.includes(value))
    secrets.push(value);
};
const scrub = (line: string): string =>
  secrets.reduce((text, value) => text.split(value).join("<redacted>"), line);

let failures = 0;
let checks = 0;
let notRun = 0;
const report = (name: string, reason?: string): void => {
  checks += 1;
  if (reason === undefined) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}: ${scrub(reason)}`);
  }
};
const reportNotRun = (name: string, reason: string): void => {
  notRun += 1;
  console.log(`NOT RUN ${name}: ${scrub(reason)}`);
};
const check = async (
  name: string,
  fn: () => void | Promise<void>,
): Promise<void> => {
  try {
    await fn();
    report(name);
  } catch (error) {
    report(name, error instanceof Error ? error.message : String(error));
  }
};
const expect = (holds: boolean, why: string): void => {
  if (!holds) throw new Error(why);
};

interface Cfg {
  readonly base: string;
  readonly project: string;
  readonly projectB: string;
  readonly tokenA: string;
  readonly tokenB: string;
  readonly tokenP: string;
  readonly sessionA: string;
  readonly logPath: string | undefined;
  readonly logStart: number;
}
let cfg: Cfg;
let worker: ChildProcess | undefined;
let ownedDir: string | undefined;
let tempOwned = true;

const missing: string[] = [];
const env = (name: string): string | undefined => {
  const value = process.env[name];
  if (value === undefined || value === "") missing.push(name);
  return value;
};
const tokenFromFile = (name: string): string | undefined => {
  const path = env(name);
  if (path === undefined) return undefined;
  const raw = readFileSync(path, "utf8").trim();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>).token === "string"
    )
      return (parsed as Record<string, string>).token;
  } catch {
    void 0;
  }
  return raw.split(/\s/)[0];
};

interface Outcome {
  readonly ok: boolean;
  readonly status: number;
  readonly code?: string;
  readonly value?: unknown;
}

const RATE_LIMIT_MAX_RETRIES = 2;
const rateWaits = { count: 0, seconds: 0 };

const retryWaitSeconds = (
  raw: string | null | undefined,
): number | undefined => {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  return seconds >= 1 && seconds <= 60 ? seconds : undefined;
};

const mcpWaitSeconds = (text: string): number | undefined => {
  const match = /wait\s+(\d+)\s+seconds?/i.exec(text);
  return match === null ? undefined : retryWaitSeconds(match[1]);
};

const waitAndCount = async (seconds: number): Promise<void> => {
  rateWaits.count += 1;
  rateWaits.seconds += seconds;
  await delay(seconds * 1000);
};

let requestSeq = 0;
const command = async (
  project: string,
  token: string,
  op: string,
  input: unknown,
  context?: Record<string, unknown>,
): Promise<Outcome> => {
  const raw = JSON.stringify({
    requestId: `${RUN}-a${++requestSeq}`,
    op,
    input,
    context: {
      actor: { kind: "agent", id: ACTOR },
      ...context,
    },
  });
  for (let attempt = 0; ; attempt++) {
    const reply = await send(cfg.base, `/p/${project}/command`, {
      bearer: token,
      raw,
    });
    const outcome = outcomeOf(reply);
    if (
      reply.status !== 429 ||
      outcome.code !== "RATE_LIMITED" ||
      attempt >= RATE_LIMIT_MAX_RETRIES
    )
      return outcome;
    const wait = retryWaitSeconds(reply.headers.get("Retry-After"));
    if (wait === undefined) return outcome;
    await waitAndCount(wait);
  }
};

const outcomeOf = (reply: Reply): Outcome => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.text);
  } catch {
    return { ok: false, status: reply.status, code: `HTTP_${reply.status}` };
  }
  const body = parsed as {
    ok?: boolean;
    result?: unknown;
    error?: { code?: unknown };
  } | null;
  if (body?.ok === true)
    return { ok: true, status: reply.status, value: body.result };
  const code = body?.error?.code;
  return {
    ok: false,
    status: reply.status,
    code: typeof code === "string" ? code : `HTTP_${reply.status}`,
    value: body?.error,
  };
};

const TOOL: Readonly<Record<string, string>> = {
  "memory.add": "memory_add",
  "memory.search": "memory_search",
  "memory.show": "memory_show",
  "memory.propose-forget": "memory_propose-forget",
  "issue.create": "issue_create",
  "issue.show": "issue_show",
  "issue.claim": "issue_claim",
  "issue.release": "issue_release",
  "issue.update": "issue_update",
  "issue.close": "issue_close",
};

const mcpOutcome = (reply: Reply): Outcome => {
  if (reply.status !== 200)
    return { ok: false, status: reply.status, code: `HTTP_${reply.status}` };
  let body: {
    result?: {
      isError?: boolean;
      content?: { type?: string; text?: string }[];
      structuredContent?: unknown;
    };
    error?: { code?: number; message?: string };
  };
  try {
    body = JSON.parse(reply.text) as typeof body;
  } catch {
    return { ok: false, status: 200, code: "BAD_JSON" };
  }
  if (body.error !== undefined)
    return {
      ok: false,
      status: 200,
      code: `RPC_${body.error.code}`,
      value: body.error.message,
    };
  const result = body.result;
  if (result === undefined || typeof result !== "object")
    return { ok: false, status: 200, code: "NO_RESULT" };
  if (result.isError === true) {
    const text = result.content?.[0]?.text ?? "";
    return {
      ok: false,
      status: 200,
      code: /^[A-Z][A-Z0-9_]+/.exec(text)?.[0] ?? "TOOL_ERROR",
      value: text.slice(0, 200),
    };
  }
  if (result.structuredContent !== undefined)
    return { ok: true, status: 200, value: result.structuredContent };
  const text = result.content?.[0]?.text;
  try {
    return {
      ok: true,
      status: 200,
      value: text === undefined ? undefined : JSON.parse(text),
    };
  } catch {
    return { ok: true, status: 200, value: text };
  }
};

let rpcSeq = 0;
const mcp = async (
  project: string,
  token: string,
  op: string,
  input: unknown,
): Promise<Outcome> => {
  const raw = JSON.stringify({
    jsonrpc: "2.0",
    id: `m${++rpcSeq}`,
    method: "tools/call",
    params: { name: TOOL[op] ?? op, arguments: input },
  });
  for (let attempt = 0; ; attempt++) {
    const reply = await send(cfg.base, `/p/${project}/mcp`, {
      bearer: token,
      raw,
    });
    const outcome = mcpOutcome(reply);
    const limited = outcome.code === "RATE_LIMITED" || reply.status === 429;
    if (!limited || attempt >= RATE_LIMIT_MAX_RETRIES) return outcome;
    const wait =
      retryWaitSeconds(reply.headers.get("Retry-After")) ??
      (typeof outcome.value === "string"
        ? mcpWaitSeconds(outcome.value)
        : undefined);
    if (wait === undefined) return outcome;
    await waitAndCount(wait);
  }
};

type Client = "a" | "b" | "p";
const createdNotes = new Set<string>();
const peerNotes = new Set<string>();
const createdIssues = new Set<string>();

const recordCreated = (client: Client, op: string, outcome: Outcome): void => {
  const id = (outcome.value as { id?: unknown } | undefined)?.id;
  if (!outcome.ok || typeof id !== "string") return;
  if (op === "memory.add") (client === "p" ? peerNotes : createdNotes).add(id);
  if (op === "issue.create") createdIssues.add(id);
};

const call = async (
  client: Client,
  op: string,
  input: unknown,
  context?: Record<string, unknown>,
): Promise<Outcome> => {
  const outcome = await (client === "b"
    ? mcp(cfg.project, cfg.tokenB, op, input)
    : client === "p"
      ? command(cfg.projectB, cfg.tokenP, op, input, context)
      : command(cfg.project, cfg.tokenA, op, input, context));
  recordCreated(client, op, outcome);
  return outcome;
};

const allSettledThenAll = async <T extends readonly unknown[] | []>(
  jobs: T,
) => {
  await Promise.allSettled(jobs);
  return Promise.all(jobs);
};

const sized = (n: number): string => "🧠" + "x".repeat(n - 1);
const leaseCtx = (): Record<string, unknown> => ({
  session: { id: cfg.sessionA },
});

const show = async (client: Client, id: string): Promise<Outcome> =>
  call(client, "memory.show", { id });

function setupLive(): void {
  const base = env("TWO_AGENT_BASE")?.replace(/\/+$/, "");
  const project = env("TWO_AGENT_PROJECT");
  const projectB = env("TWO_AGENT_PROJECT_B");
  const tokenA = tokenFromFile("TWO_AGENT_DEVICE_TOKEN_FILE");
  const tokenB = tokenFromFile("TWO_AGENT_MCP_TOKEN_FILE");
  const tokenP = tokenFromFile("TWO_AGENT_PEER_TOKEN_FILE");
  const logPath = process.env.TWO_AGENT_LOG_FILE;
  if (missing.length > 0)
    throw new Error(`missing environment variables: ${missing.join(", ")}`);
  seal(tokenA);
  seal(tokenB);
  seal(tokenP);
  cfg = {
    base: base!,
    project: project!,
    projectB: projectB!,
    tokenA: tokenA!,
    tokenB: tokenB!,
    tokenP: tokenP!,
    sessionA: process.env.TWO_AGENT_DEVICE_SESSION ?? `a-${RUN}`,
    logPath,
    logStart:
      logPath === undefined
        ? 0
        : (statSync(logPath, { throwIfNoEntry: false })?.size ?? 0),
  };
}

async function setupLocal(): Promise<void> {
  const dir = process.env.TESTER_STATE_DIR;
  ownedDir = dir ?? mkdtempSync(join(tmpdir(), "forge-two-agent-"));
  tempOwned = dir === undefined;
  const base = "http://127.0.0.1:8791";
  const project = "ci-tester-v3";
  const projectB = "ci-second";
  const admin = randomBytes(24).toString("base64url");
  const tokenB = `mcptest-${RUN}-${randomBytes(24).toString("base64url")}`;
  seal(admin);
  seal(tokenB);
  seal(TESTER_SUBJECT);
  seal(SECOND_SUBJECT);
  worker = await startWorker({
    origin: base,
    config: "wrangler.two-agent-test.jsonc",
    vars: {
      ADMIN_TOKEN: admin,
      V3_SEAL_KEY: randomBytes(32).toString("base64url"),
      FORGE_V3_PROJECTS: `${project},${projectB}`,
      CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from("clerk.test$").toString("base64url")}`,
      CLERK_SECRET_KEY: randomBytes(24).toString("base64url"),
      CONFORMANCE_MCP_TOKENS: JSON.stringify({
        [tokenB]: { subject: SECOND_SUBJECT, agent: `agt-two-agent-${RUN}` },
      }),
    },
    stateDir: ownedDir,
    logName: "two-agent-worker.log",
  });
  await provision(base, project, admin);
  await provision(base, projectB, admin);
  const joinProject = async (
    target: string,
    code: string,
    ip: string,
  ): Promise<void> => {
    const invite = await mintInvite(base, target, admin);
    const done = await redeemInvite(base, invite.secret, code, ip);
    expect(done.status === 200, `join ${target} ${code}: ${done.status}`);
  };
  await joinProject(project, "tester", "203.0.113.31");
  await joinProject(project, "second", "203.0.113.32");
  await joinProject(projectB, "tester", "203.0.113.33");
  const sessionA = `a-${RUN}`;
  const loginA = await deviceLogin(
    base,
    project,
    `device-a-${RUN}`,
    sessionA,
    "tester",
    "203.0.113.34",
  );
  seal(loginA.userCode);
  const credA = credentialOf(loginA.poll);
  const loginP = await deviceLogin(
    base,
    projectB,
    `device-p-${RUN}`,
    `p-${RUN}`,
    "tester",
    "203.0.113.35",
  );
  seal(loginP.userCode);
  const credP = credentialOf(loginP.poll);
  seal(credA.token);
  seal(credP.token);
  cfg = {
    base,
    project,
    projectB,
    tokenA: credA.token,
    tokenB,
    tokenP: credP.token,
    sessionA,
    logPath: join(ownedDir, "two-agent-worker.log"),
    logStart: 0,
  };
}

const credentialOf = (poll: Reply): { id: string; token: string } => {
  const body = jsonOf<{ ok?: boolean; credential?: string }>(poll);
  expect(
    poll.status === 200 &&
      body.ok === true &&
      typeof body.credential === "string",
    `poll ${poll.status}`,
  );
  const cred = JSON.parse(body.credential!) as {
    id?: string;
    token?: string;
  };
  expect(
    typeof cred.id === "string" && typeof cred.token === "string",
    "credential missing token",
  );
  return { id: cred.id!, token: cred.token! };
};

async function concurrentAdds(): Promise<void> {
  const wanted = new Map<string, string>();
  const jobs: Promise<{ client: Client; i: number; o: Outcome }>[] = [];
  for (let i = 0; i < 20; i++) {
    for (const client of ["a", "b"] as const) {
      const text = `zqx${RUN} ${client}${i} 🧠`;
      jobs.push(
        call(client, "memory.add", { text, scope: SCOPE }).then((o) => ({
          client,
          i,
          o,
        })),
      );
    }
  }
  const out = await allSettledThenAll(jobs);
  for (const r of out) {
    expect(r.o.ok, `${r.client} add ${r.i}: ${r.o.status} ${r.o.code}`);
    const value = r.o.value as { id?: string; text?: string };
    const text = `zqx${RUN} ${r.client}${r.i} 🧠`;
    expect(typeof value?.id === "string", `${r.client} add ${r.i} no id`);
    expect(value.text === text, `${r.client} add ${r.i} text changed`);
    wanted.set(value.id!, text);
  }
  expect(wanted.size === 40, `${wanted.size} ids, expected 40`);
  const listed = await call("a", "cloud.memory-list", {
    scope: SCOPE,
    limit: 1000,
  });
  expect(listed.ok, `A list: ${listed.code}`);
  const aNotes = (listed.value as { notes?: { id?: string }[] }).notes ?? [];
  const aIds = aNotes.map((n) => n.id);
  expect(
    aIds.length === wanted.size && new Set(aIds).size === wanted.size,
    `A listed ${aIds.length}`,
  );
  for (const id of wanted.keys()) expect(aIds.includes(id), `A missing ${id}`);
  const found = await call("b", "memory.search", {
    query: `zqx${RUN}`,
    scope: SCOPE,
    limit: 50,
  });
  expect(found.ok, `B search: ${found.code}`);
  const hits = (found.value as { hits?: { id?: string }[] }).hits ?? [];
  const bIds = hits.map((n) => n.id);
  expect(
    bIds.length === wanted.size && new Set(bIds).size === wanted.size,
    `B found ${bIds.length}`,
  );
  for (const id of wanted.keys()) expect(bIds.includes(id), `B missing ${id}`);
  for (const id of wanted.keys()) {
    const got = await show("b", id);
    expect(
      got.ok && (got.value as { text?: string }).text === wanted.get(id),
      `B read ${id}: ${got.code}`,
    );
  }
}

async function concurrentUpdates(): Promise<void> {
  const created = await call("a", "issue.create", {
    kind: "task",
    title: `two-agent race ${RUN}`,
  });
  expect(created.ok, `issue.create: ${created.code}`);
  const issue = (created.value as { id?: string }).id;
  expect(typeof issue === "string", "issue.create returned no id");
  let aWins = 0;
  let bWins = 0;
  for (let round = 0; round < 6; round++) {
    const created2 = await call("a", "issue.create", {
      kind: "task",
      title: `two-agent claim ${RUN} ${round}`,
    });
    expect(created2.ok, `issue.create ${round}: ${created2.code}`);
    const id = (created2.value as { id?: string }).id!;
    const [ra, rb] = await allSettledThenAll([
      call("a", "issue.claim", { id, ttlSeconds: 600 }, leaseCtx()),
      call("b", "issue.claim", { id, ttlSeconds: 600 }),
    ]);
    const won = [ra, rb].filter((o) => o.ok);
    const lost = [ra, rb].filter(
      (o) => !o.ok && (o.code === "LEASE_HELD" || o.code === "INPUT_CONFLICT"),
    );
    expect(
      won.length === 1 && lost.length === 1,
      `claim round ${round}: ${ra.ok ? "A+" : `A ${ra.code}`} ${rb.ok ? "B+" : `B ${rb.code}`}`,
    );
    const winner = ra.ok ? "a" : "b";
    const loser = ra.ok ? rb : ra;
    if (ra.ok) aWins++;
    else bWins++;
    const grant = won[0]!.value as {
      generation?: number;
      witness?: { generation?: number };
    };
    const generation = grant.generation ?? grant.witness?.generation;
    expect(typeof generation === "number", `grant ${round} no generation`);
    const shown = await call(winner, "issue.show", { id });
    expect(shown.ok, `issue.show ${round}: ${shown.code}`);
    const rev = (shown.value as { revision?: number }).revision;
    expect(typeof rev === "number", `issue.show ${round} no revision`);
    const applied = await call(
      winner,
      "issue.update",
      { id, expectRevision: rev, title: `won by ${winner} ${RUN} ${round}` },
      winner === "a"
        ? { session: { id: cfg.sessionA }, leaseGeneration: generation }
        : undefined,
    );
    expect(applied.ok, `update ${round}: ${applied.code}`);
    const stale = await call(
      winner,
      "issue.update",
      { id, expectRevision: rev, title: `stale ${round}` },
      winner === "a"
        ? { session: { id: cfg.sessionA }, leaseGeneration: generation }
        : undefined,
    );
    expect(
      !stale.ok && stale.code === "REVISION_CONFLICT",
      `stale update ${round}: ${stale.ok} ${stale.code}`,
    );
    const loserSees = await call(ra.ok ? "b" : "a", "issue.show", { id });
    expect(
      loserSees.ok &&
        (loserSees.value as { title?: string }).title ===
          `won by ${winner} ${RUN} ${round}`,
      `loser read ${round}: ${loserSees.code} ${loser.code}`,
    );
    const released = await call(
      winner,
      "issue.release",
      winner === "a" ? { id } : { id, leaseGeneration: generation },
      winner === "a"
        ? { session: { id: cfg.sessionA }, leaseGeneration: generation }
        : undefined,
    );
    expect(released.ok, `release ${round}: ${released.code}`);
  }
  expect(aWins + bWins === 6, `wins a${aWins} b${bWins}`);
  const note = await call("a", "memory.add", {
    text: `zqx${RUN} ping-pong`,
    scope: SCOPE,
  });
  expect(note.ok, `race note: ${note.code}`);
  const nid = (note.value as { id: string }).id;
  let proposed = 0;
  let withdrawn = 0;
  for (let round = 0; round < 8; round++) {
    const withdraw = round % 2 === 1;
    const [ra, rb] = await allSettledThenAll([
      call("a", "memory.propose-forget", { id: nid, withdraw }),
      call("b", "memory.propose-forget", { id: nid, withdraw }),
    ]);
    for (const o of [ra, rb]) {
      expect(o.ok, `forget round ${round}: ${o.code}`);
      const status = (o.value as { status?: string }).status;
      expect(
        ["proposed", "already_proposed", "withdrawn", "not_proposed"].includes(
          status ?? "",
        ),
        `forget round ${round} status ${status}`,
      );
      if (status === "proposed") proposed++;
      if (status === "withdrawn") withdrawn++;
    }
  }
  expect(
    proposed - withdrawn === 0 || proposed - withdrawn === 1,
    `proposed=${proposed} withdrawn=${withdrawn}`,
  );
  const final = await show("b", nid);
  expect(
    final.ok &&
      ((final.value as { proposedForget?: boolean }).proposedForget ===
        true) ===
        proposed > withdrawn,
    `final proposedForget vs p${proposed} w${withdrawn}`,
  );
}

async function crossAgentRecall(): Promise<void> {
  const a = await call("a", "memory.add", {
    text: `zqx${RUN} recall-a 🧠`,
    scope: SCOPE,
  });
  expect(a.ok, `A add: ${a.code}`);
  const aId = (a.value as { id: string }).id;
  const bRead = await show("b", aId);
  expect(
    bRead.ok &&
      (bRead.value as { text?: string }).text === `zqx${RUN} recall-a 🧠`,
    `B next read: ${bRead.code}`,
  );
  const b = await call("b", "memory.add", {
    text: `zqx${RUN} recall-b 🧠`,
    scope: SCOPE,
  });
  expect(b.ok, `B add: ${b.code}`);
  const bId = (b.value as { id: string }).id;
  const aRead = await show("a", bId);
  expect(
    aRead.ok &&
      (aRead.value as { text?: string }).text === `zqx${RUN} recall-b 🧠`,
    `A next read: ${aRead.code}`,
  );
}

const rawCommand = async (
  project: string,
  token: string,
  body: string,
): Promise<Reply> =>
  send(cfg.base, `/p/${project}/command`, { bearer: token, raw: body });

const commandBody = (op: string, input: unknown): string =>
  JSON.stringify({
    requestId: `${RUN}-a${++requestSeq}`,
    op,
    input,
    context: { actor: { kind: "agent", id: ACTOR } },
  });

const padTo = (body: string, bytes: number): string =>
  body.length >= bytes ? body : body + " ".repeat(bytes - body.length);

async function longBodies(): Promise<void> {
  for (const [name, text, writer, reader] of [
    ["under", sized(NOTE_TEXT_MAX - 1), "a", "b"],
    ["at", sized(NOTE_TEXT_MAX), "b", "a"],
  ] as const) {
    const wrote = await call(writer, "memory.add", { text, scope: SCOPE });
    expect(wrote.ok, `${name} write: ${wrote.code} ${wrote.status}`);
    const id = (wrote.value as { id: string }).id;
    const read = await show(reader, id);
    expect(
      read.ok && (read.value as { text?: string }).text === text,
      `${name} readback: ${read.code}`,
    );
  }
  const over = sized(NOTE_TEXT_MAX + 1);
  const refusedA = await call("a", "memory.add", { text: over, scope: SCOPE });
  expect(
    !refusedA.ok && refusedA.code === "INPUT_INVALID",
    `A over-limit: ${refusedA.ok} ${refusedA.code}`,
  );
  const refusedB = await call("b", "memory.add", { text: over, scope: SCOPE });
  expect(
    !refusedB.ok && refusedB.code === "INPUT_INVALID",
    `B over-limit: ${refusedB.ok} ${refusedB.code}`,
  );
  const at = await rawCommand(
    cfg.project,
    cfg.tokenA,
    padTo(
      commandBody("cloud.memory-list", { scope: SCOPE, limit: 1 }),
      COMMAND_BODY_MAX,
    ),
  );
  expect(at.status === 200, `command at-cap: ${at.status}`);
  const overCap = await rawCommand(
    cfg.project,
    cfg.tokenA,
    padTo(
      commandBody("cloud.memory-list", { scope: SCOPE, limit: 1 }),
      COMMAND_BODY_MAX + 1,
    ),
  );
  expect(
    overCap.status === 400 && overCap.text.includes("INPUT_INVALID"),
    `command over-cap: ${overCap.status}`,
  );
  const ping = JSON.stringify({ jsonrpc: "2.0", id: "ping", method: "ping" });
  const atMcp = await send(cfg.base, `/p/${cfg.project}/mcp`, {
    bearer: cfg.tokenB,
    raw: padTo(ping, MCP_BODY_MAX),
  });
  expect(atMcp.status === 200, `mcp at-cap: ${atMcp.status}`);
  const overMcp = await send(cfg.base, `/p/${cfg.project}/mcp`, {
    bearer: cfg.tokenB,
    raw: padTo(ping, MCP_BODY_MAX + 1),
  });
  expect(overMcp.status === 413, `mcp over-cap: ${overMcp.status}`);
  const bigText = (i: number): string => {
    const head = `zqx${RUN} big${i} 🧠 `;
    return head + "y".repeat(2048 - [...head].length);
  };
  const wanted = new Map<string, string>();
  const res = await allSettledThenAll(
    Array.from({ length: 24 }, (_, i) =>
      call("a", "memory.add", { text: bigText(i), scope: BIG_SCOPE }),
    ),
  );
  for (const [i, o] of res.entries()) {
    expect(o.ok, `big add ${i}: ${o.code}`);
    const value = o.value as { id: string };
    wanted.set(value.id, bigText(i));
  }
  const listed = await call("a", "cloud.memory-list", {
    scope: BIG_SCOPE,
    limit: 1000,
  });
  expect(listed.ok, `big list: ${listed.code}`);
  const page = listed.value as {
    notes?: { id: string; text?: string }[];
    truncated?: boolean;
    next?: string;
  };
  for (const note of page.notes ?? [])
    expect(
      note.text === wanted.get(note.id),
      `note ${note.id} content changed`,
    );
  expect(
    (page.notes ?? []).length === wanted.size,
    `big list returned ${page.notes?.length} of ${wanted.size}`,
  );
}

async function storageBudgetRefusal(): Promise<void> {
  const trail = Array.from(
    { length: 32 },
    (_, i) => `tr${i} ` + "z".repeat(1940),
  );
  const bigText = (i: number): string =>
    `zqx${RUN} budget${i} 🧠 ` + "y".repeat(7950);
  let refused: Outcome | undefined;
  let added = 0;
  for (let i = 0; i < 40 && refused === undefined; i++) {
    const o = await call("a", "memory.add", {
      text: bigText(i),
      scope: BIG_SCOPE,
      rawTrail: trail,
    });
    if (o.ok) {
      added++;
      continue;
    }
    expect(
      o.code === "STORAGE_LIMIT_EXCEEDED",
      `over-budget write refused with ${o.code}`,
    );
    const observed = (o.value as { observed?: { dimension?: unknown } })
      ?.observed;
    expect(
      typeof observed?.dimension === "string",
      "budget refusal carried no dimension",
    );
    refused = o;
  }
  expect(
    refused !== undefined,
    `${added} large adds never hit the storage budget`,
  );
  const listed = await call("a", "cloud.memory-list", {
    scope: BIG_SCOPE,
    limit: 1000,
  });
  expect(listed.ok, `list after budget refusal: ${listed.code}`);
}

async function isolation(): Promise<void> {
  const markerText = `zqx${RUN} marker 🧠 never-visible`;
  const marker = await call("p", "memory.add", {
    text: markerText,
    scope: `${SCOPE}-p2`,
  });
  expect(marker.ok, `marker add: ${marker.code}`);
  const markerId = (marker.value as { id: string }).id;
  const selfRead = await call("p", "memory.show", { id: markerId });
  expect(
    selfRead.ok && (selfRead.value as { text?: string }).text === markerText,
    `marker self-read: ${selfRead.code}`,
  );
  for (const client of ["a", "b"] as const) {
    const searched = await call(client, "memory.search", {
      query: `zqx${RUN}`,
      scope: `${SCOPE}-p2`,
      limit: 50,
    });
    expect(searched.ok, `${client} search: ${searched.code}`);
    const hits =
      (searched.value as { hits?: { id?: string; text?: string }[] }).hits ??
      [];
    expect(
      hits.length === 0,
      `${client} search saw ${hits.length} notes in the peer's scope`,
    );
    const unscoped = await call(client, "memory.search", {
      query: "marker never-visible",
      limit: 50,
    });
    expect(unscoped.ok, `${client} unscoped search: ${unscoped.code}`);
    const anyHits =
      (unscoped.value as { hits?: { text?: string }[] }).hits ?? [];
    expect(
      !anyHits.some((n) => n.text === markerText),
      `${client} search saw the peer's marker text`,
    );
    const shown = await show(client, markerId);
    expect(
      !shown.ok
        ? shown.code === "NOT_FOUND"
        : (shown.value as { text?: string }).text !== markerText,
      `${client} show peer: ${shown.ok ? "ok" : shown.code}`,
    );
  }
  const listA = await call("a", "cloud.memory-list", {
    scope: `${SCOPE}-p2`,
    limit: 1000,
  });
  expect(listA.ok, `A peer list: ${listA.code}`);
  const aNotes = (listA.value as { notes?: { text?: string }[] }).notes ?? [];
  expect(
    aNotes.length === 0,
    `A list saw ${aNotes.length} notes in the peer's scope`,
  );
  const cross1 = await command(cfg.projectB, cfg.tokenA, "cloud.memory-list", {
    scope: `${SCOPE}-p2`,
  });
  expect(
    !cross1.ok && cross1.status === 403 && cross1.code === "AUTH_FORBIDDEN",
    `A token on project B: ${cross1.status} ${cross1.code}`,
  );
  expect(
    !JSON.stringify(cross1.value ?? "").includes(cfg.tokenA),
    "A refusal echoed token",
  );
  const cross2 = await command(cfg.project, cfg.tokenP, "cloud.memory-list", {
    scope: SCOPE,
  });
  expect(
    !cross2.ok && cross2.status === 403 && cross2.code === "AUTH_FORBIDDEN",
    `P token on project A: ${cross2.status} ${cross2.code}`,
  );
  const cross3 = await mcp(cfg.projectB, cfg.tokenB, "memory.search", {
    query: "zqx",
  });
  expect(
    !cross3.ok && (cross3.status === 403 || cross3.status === 401),
    `B token on project B: ${cross3.status} ${cross3.code}`,
  );
  const bogus = await command(
    cfg.project,
    `fct_0000000000000000.${"0".repeat(43)}`,
    "cloud.memory-list",
    { scope: SCOPE },
  );
  expect(
    !bogus.ok && bogus.status === 401 && bogus.code === "AUTH_INVALID",
    `bogus token on project A: ${bogus.status} ${bogus.code}`,
  );
}

function authLogs(): void {
  expect(cfg.logPath !== undefined, "no log path (set TWO_AGENT_LOG_FILE)");
  const captured = readFileSync(cfg.logPath!);
  expect(
    captured.length > cfg.logStart,
    "worker log gained nothing during this run",
  );
  const log = captured.subarray(cfg.logStart).toString("utf8");
  const authLines = log
    .split(/\r?\n/)
    .filter((line) => line.includes('"auth":"'));
  const events = authLines.flatMap((line) => {
    const start = line.indexOf("{");
    try {
      return [JSON.parse(line.slice(start)) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
  const granted = events.filter((e) => e.auth === "granted");
  const refused = events.filter((e) => e.auth === "refused");
  expect(granted.length > 0, "no granted auth events in log");
  expect(refused.length > 0, "no refused auth events in log");
  const hash = /^[0-9a-f]{64}$/;
  const keyed = (e: Record<string, unknown>): boolean =>
    ["deviceHash", "sessionHash", "agentHash", "harnessHash"].some(
      (key) => typeof e[key] === "string" && hash.test(e[key]),
    );
  for (const e of [...granted, ...refused]) {
    expect(
      e.auth === "refused" || keyed(e),
      `granted event lacks keyed pseudonym: ${JSON.stringify(e)}`,
    );
  }
  expect(
    granted.every((e) => keyed(e)),
    "a granted event lacks a keyed pseudonym",
  );
  for (const secret of secrets) {
    expect(!captured.includes(secret), "worker log contains a secret");
  }
}

async function cleanup(): Promise<void> {
  for (const id of createdIssues) {
    try {
      const claimed = await call(
        "a",
        "issue.claim",
        { id, ttlSeconds: 600 },
        leaseCtx(),
      );
      const grant = claimed.value as
        { generation?: number; witness?: { generation?: number } } | undefined;
      const generation = grant?.generation ?? grant?.witness?.generation;
      if (claimed.ok && typeof generation === "number") {
        await call(
          "a",
          "issue.close",
          { id, withoutReceipt: `two-agent conformance cleanup ${RUN}` },
          { session: { id: cfg.sessionA }, leaseGeneration: generation },
        );
      }
    } catch {
      void 0;
    }
  }
  for (const id of createdNotes) {
    try {
      await call("a", "memory.propose-forget", { id });
    } catch {
      void 0;
    }
  }
  for (const id of peerNotes) {
    try {
      await call("p", "memory.propose-forget", { id });
    } catch {
      void 0;
    }
  }
}

async function main(): Promise<void> {
  try {
    if (LIVE) setupLive();
    else await setupLocal();
  } catch (error) {
    console.error(
      scrub(error instanceof Error ? error.message : String(error)),
    );
    if (worker !== undefined) {
      await stopWorker(worker, "http://127.0.0.1:8791");
      worker = undefined;
    }
    if (tempOwned && ownedDir !== undefined) await removeDir(ownedDir);
    process.exit(2);
  }
  try {
    await check("concurrent-adds", concurrentAdds);
    await check("concurrent-updates", concurrentUpdates);
    await check("cross-agent-recall", crossAgentRecall);
    await check("long-bodies", longBodies);
    await check("isolation", isolation);
    await check("auth-logs", authLogs);
    if (!LIVE || process.env.TWO_AGENT_FILL_BUDGET === "1")
      await check("storage-budget-refusal", storageBudgetRefusal);
    else
      reportNotRun(
        "storage-budget-refusal",
        "set TWO_AGENT_FILL_BUDGET=1 to let the probe fill a real project's storage budget",
      );
  } finally {
    await cleanup().catch(() => undefined);
    if (worker !== undefined) {
      await stopWorker(worker, cfg.base);
      worker = undefined;
    }
    if (tempOwned && ownedDir !== undefined) await removeDir(ownedDir);
  }
  console.log(
    `${checks} checks, ${failures} failed, ${notRun} not run, ` +
      `${rateWaits.count} rate-limit waits (${rateWaits.seconds}s)`,
  );
  if (failures > 0 || checks === 0) process.exit(1);
  process.exit(notRun > 0 ? 2 : 0);
}

await main();
