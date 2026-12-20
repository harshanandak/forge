import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as durable from "../../../src/adapters/fs/durable-io.ts";
import { canonicalJson } from "../../../src/core/config/pointer.ts";
import { INTENT_ID_PATTERN } from "../../../src/contract/retry-key.ts";
import { stateLeaf } from "./serve.ts";
type Obj = Record<string, unknown>;
type Reply = { status: number; body: unknown };
type Event = Obj & { intent_id: string };
type Intent = {
  intent_id: string;
  tool: string;
  payload: Obj;
  session: string;
};
const WRITE_TOOLS: Readonly<Record<string, string>> = {
  "orient-and-claim": "orient_and_claim",
  claim: "issue_claim",
  "head-write": "head_write",
  comment: "issue_comment",
  release: "issue_release",
};
const FAULTS = new Set([
  "none",
  "lost-reply",
  "kill-before-send",
  "kill-between-head-and-comment",
  "fail-outcome-append",
  "hold-journal-append",
]);
const SESSION = /^[!-~]{1,200}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const UPDATE = fs.constants.O_RDWR | NOFOLLOW;
const JOURNAL_SCAN_BYTES = 64 * 1024;
const LOCAL_PATHS = new Set<string>();
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));
const encoder = new TextEncoder();
const isObject = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const failure = (code: string, message: string, extra: Obj = {}) =>
  Object.assign(new Error(message), { code, ...extra });
const fail = (code: string, message: string, extra: Obj = {}): never => {
  throw failure(code, message, extra);
};
const invalid = (message: string) => failure("INPUT_INVALID", message);
const print = (value: unknown) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);
function options(
  args: readonly string[],
  required: readonly string[],
  optional: readonly string[] = [],
) {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const allowed = [...required, ...optional];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) throw invalid("invalid forge-hop arguments");
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = args[++index];
    if (!allowed.includes(name) || value === undefined || values.has(name))
      throw invalid("invalid forge-hop arguments");
    values.set(name, value);
  }
  for (const name of required)
    if (!values.has(name)) throw invalid(`missing --${name}`);
  return { positional, values };
}
function jsonObject(text: string | undefined, label: string): Obj {
  if (text === undefined) throw invalid(`${label} is required`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid(`${label} must be a JSON object`);
  }
  if (!isObject(parsed)) throw invalid(`${label} must be a JSON object`);
  return parsed;
}
function serverOrigin(text: string | undefined): string {
  const given = text ?? process.env.FORGE_HOP_SERVER;
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(given ?? "");
  const portText = match?.[1];
  const port = Number(portText);
  if (
    match === null ||
    portText === undefined ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  )
    throw invalid("server must be a loopback http origin");
  return `http://127.0.0.1:${port}`;
}
function sessionName(text: string | undefined): string {
  const given = text ?? process.env.FORGE_HOP_SESSION;
  if (given === undefined || !SESSION.test(given))
    throw invalid("session is required");
  return given;
}
function rememberLocalPath(value: string) {
  LOCAL_PATHS.add(value);
  LOCAL_PATHS.add(path.resolve(value));
}
function journalDirectory(text: string | undefined): string {
  const given = text ?? process.env.FORGE_HOP_JOURNAL;
  if (given === undefined || given === "") throw invalid("journal is required");
  const root = fs.realpathSync(
    fileURLToPath(new URL("../../../", import.meta.url)),
  );
  let resolved: string;
  try {
    fs.mkdirSync(given, { recursive: true, mode: 0o700 });
    resolved = fs.realpathSync(path.resolve(given));
  } catch {
    throw failure("INPUT_INVALID", "journal directory cannot be used");
  }
  if (resolved === root || resolved.startsWith(`${root}${path.sep}`))
    throw failure(
      "INPUT_INVALID",
      "journal directory must be outside the repository",
    );
  rememberLocalPath(resolved);
  rememberLocalPath(path.join(resolved, "journal.jsonl"));
  rememberLocalPath(path.join(resolved, "journal.lock"));
  rememberLocalPath(path.join(resolved, "attempts.jsonl"));
  return resolved;
}
function completeJournalLength(fd: number): number {
  const size = fs.fstatSync(fd).size;
  if (size === 0) return 0;
  const scratch = Buffer.alloc(Math.min(size, JOURNAL_SCAN_BYTES));
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - scratch.length);
    const length = end - start;
    const read = fs.readSync(fd, scratch, 0, length, start);
    if (read !== length) throw failure("UNAVAILABLE", "journal cannot be read");
    for (let index = length - 1; index >= 0; index--)
      if (scratch[index] === 0x0a) return start + index + 1;
    end = start;
  }
  return 0;
}
function readJournalLock(target: string): string {
  const fd = fs.openSync(target, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
function journalLockPid(text: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      isObject(parsed) &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    )
      return parsed.pid;
  } catch {
    return undefined;
  }
  return undefined;
}
function journalLockPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return durable.errorCode(error) !== "ESRCH";
  }
}
function removeStaleJournalLock(target: string): boolean {
  let text: string;
  try {
    text = readJournalLock(target);
  } catch (error) {
    if (durable.errorCode(error) === "ENOENT") return true;
    throw error;
  }
  const pid = journalLockPid(text);
  if (pid === undefined || journalLockPidAlive(pid)) return false;
  try {
    if (readJournalLock(target) !== text) return false;
    fs.unlinkSync(target);
    return true;
  } catch (error) {
    if (durable.errorCode(error) === "ENOENT") return true;
    throw error;
  }
}
function writeJournalLock(target: string) {
  fs.writeFileSync(target, `${JSON.stringify({ pid: process.pid })}\n`, {
    flag: "wx",
    mode: 0o600,
  });
}
function journalLock(directory: string) {
  const target = path.join(directory, "journal.lock");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeJournalLock(target);
      return {
        release() {
          try {
            fs.unlinkSync(target);
          } catch (error) {
            if (durable.errorCode(error) !== "ENOENT") throw error;
          }
        },
      };
    } catch (error) {
      if (durable.errorCode(error) !== "EEXIST") throw error;
      if (!removeStaleJournalLock(target)) break;
    }
  }
  throw failure("JOURNAL_BUSY", "journal is already being written");
}
function appendLocked(directory: string, event: Event) {
  const target = stateLeaf(directory, "journal.jsonl");
  const fd = target.exists
    ? fs.openSync(target.path, UPDATE)
    : durable.createPrivateFile(target.path, false, "wx+");
  try {
    const complete = completeJournalLength(fd);
    if (faultMode() === "hold-journal-append")
      Atomics.wait(LOCK_WAIT, 0, 0, 250);
    if (complete < fs.fstatSync(fd).size) {
      fs.ftruncateSync(fd, complete);
      fs.fsyncSync(fd);
    }
    if (!("replied" in event))
      validateJournal([...readJournal(directory), event]);
    if ("replied" in event && faultMode() === "fail-outcome-append")
      throw failure("UNAVAILABLE", "injected journal outcome append failure");
    durable.writeAllSync(
      fd,
      Buffer.from(`${JSON.stringify(event)}\n`),
      (writeFd, chunk, offset, length) =>
        fs.writeSync(writeFd, chunk, offset, length, complete + offset),
    );
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function appendJournal(directory: string, event: Event) {
  const lock = journalLock(directory);
  try {
    appendLocked(directory, event);
  } finally {
    lock.release();
  }
}
const isEvent = (value: unknown): value is Event =>
  isObject(value) &&
  typeof value.intent_id === "string" &&
  INTENT_ID_PATTERN.test(value.intent_id);
const isIntent = (event: Event): event is Intent =>
  !("replied" in event) &&
  typeof event.tool === "string" &&
  Object.values(WRITE_TOOLS).includes(event.tool) &&
  typeof event.session === "string" &&
  SESSION.test(event.session) &&
  isObject(event.payload);
const intentScope = (intent: Intent) =>
  canonicalJson([intent.tool, intent.payload, intent.session]);
function validateJournal(events: readonly Event[]) {
  const scopes = new Map<string, string>();
  for (const event of events) {
    if (!isIntent(event)) continue;
    const scope = intentScope(event);
    const existing = scopes.get(event.intent_id);
    if (existing !== undefined && existing !== scope)
      throw failure(
        "INPUT_CONFLICT",
        "journal intent_id is already used for a different write",
      );
    scopes.set(event.intent_id, scope);
  }
}
function journalEvent(line: string): Event | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isEvent(parsed)) throw invalid("journal is malformed");
  return parsed;
}
function readJournal(directory: string): Event[] {
  const target = stateLeaf(directory, "journal.jsonl");
  if (!target.exists) return [];
  const fd = fs.openSync(target.path, fs.constants.O_RDONLY | NOFOLLOW);
  let text: string;
  try {
    text = fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  const lines = text.split("\n").filter((line) => line !== "");
  const events: Event[] = [];
  for (const [index, line] of lines.entries()) {
    const event = journalEvent(line);
    if (event !== undefined) {
      events.push(event);
      continue;
    }
    if (index === lines.length - 1) break;
    throw invalid("journal is malformed");
  }
  validateJournal(events);
  return events;
}
function faultMode(): string {
  const fault = process.env.FORGE_HOP_FAULT ?? "none";
  if (!FAULTS.has(fault)) throw invalid("FORGE_HOP_FAULT is not known");
  return fault;
}
function makePlan(op: string, input: Obj, session: string): Intent {
  const tool = WRITE_TOOLS[op];
  if (tool === undefined) throw invalid("unknown forge-hop operation");
  const given = input.intent_id;
  if (
    given !== undefined &&
    (typeof given !== "string" || !INTENT_ID_PATTERN.test(given))
  )
    throw invalid("intent_id is not valid");
  const hop = sha256([session, input]).slice(0, 32);
  const intentId =
    typeof given === "string"
      ? given
      : `fh-${op}-${sha256([hop, op]).slice(0, 32)}`;
  const payload = { ...input, intent_id: intentId };
  return { intent_id: intentId, tool, payload, session };
}
function plansFor(op: string, input: Obj, session: string): Intent[] {
  if (op !== "handoff") return [makePlan(op, input, session)];
  const head = input.head;
  const comment = input.comment;
  if (
    Object.keys(input).some((key) => !["head", "comment"].includes(key)) ||
    !isObject(head) ||
    !isObject(comment)
  )
    throw invalid("handoff input must be { head, comment }");
  const plans: [Intent, Intent] = [
    makePlan("head-write", head, session),
    makePlan("comment", comment, session),
  ];
  if (plans[0].intent_id === plans[1].intent_id)
    throw invalid("handoff intents must be distinct");
  return plans;
}
async function post(server: string, tool: string, input: Obj, agent: string) {
  const response = await fetch(`${server}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, input, principal: agent }),
  }).catch(() => fail("UNAVAILABLE", "handoff server is unavailable"));
  return { status: response.status, body: await response.json() };
}
const committed = (reply: Reply): reply is Reply & { body: Obj } =>
  reply.status >= 200 &&
  reply.status < 300 &&
  isObject(reply.body) &&
  reply.body.ok === true;
const outcome = (intentId: string, reply: Reply): Event => ({
  intent_id: intentId,
  replied: true,
  status: reply.status,
  body: reply.body,
});
function resultOf(reply: Reply): unknown {
  if (committed(reply) && "result" in reply.body) return reply.body.result;
  fail("COMMAND_FAILED", "handoff command failed", { reply });
}
type CommandResult =
  { ok: true; result: unknown } | { ok: false; error: unknown };
function commandResult(reply: Reply): CommandResult {
  try {
    return { ok: true, result: resultOf(reply) };
  } catch (error) {
    return { ok: false, error };
  }
}
function persistenceDetail(error: unknown): Obj {
  const value = isObject(error) ? error : {};
  return {
    code: typeof value.code === "string" ? value.code : "UNAVAILABLE",
    message:
      typeof value.message === "string"
        ? value.message
        : "journal outcome persistence failed",
  };
}
function persistOutcome(journal: string, intent: Intent, reply: Reply) {
  const remote = commandResult(reply);
  try {
    appendJournal(journal, outcome(intent.intent_id, reply));
  } catch (error) {
    if (remote.ok)
      throw failure(
        "JOURNAL_WRITE_FAILED",
        "the handoff write succeeded but its outcome could not be persisted; replay the pending intent",
        {
          details: {
            intent_id: intent.intent_id,
            result: remote.result,
            persistence: persistenceDetail(error),
          },
        },
      );
    throw error;
  }
  if (!remote.ok) throw remote.error;
  return remote.result;
}
function killSelf(): never {
  if (process.platform !== "win32") process.kill(process.pid, "SIGKILL");
  process.exit(1);
}
function appendAttempt(directory: string, record: Obj) {
  const target = stateLeaf(directory, "attempts.jsonl");
  fs.appendFileSync(target.path, `${JSON.stringify(record)}\n`, {
    mode: 0o600,
  });
}

function reportAttemptFailure(error: unknown): void {
  process.stderr.write(
    `${JSON.stringify(
      redactedValue({
        ok: false,
        error: {
          code: "ATTEMPT_WRITE_FAILED",
          message:
            "the write outcome was recorded but the attempt record could not be persisted",
          details: { persistence: persistenceDetail(error) },
        },
      }),
    )}\n`,
  );
}
function interrupt(
  journal: string,
  fault: string,
  stage: string,
  pending: readonly Intent[],
): never {
  appendAttempt(journal, {
    fault,
    stage,
    intent_ids: pending.map((intent) => intent.intent_id),
  });
  killSelf();
}
async function runOperation(op: string, values: Map<string, string>) {
  const server = serverOrigin(values.get("server"));
  const session = sessionName(values.get("session"));
  const journal = journalDirectory(values.get("journal"));
  const input = jsonObject(values.get("input"), "input");
  if (op === "orient") {
    print(resultOf(await post(server, "issue_orient", input, session)));
    return;
  }
  const fault = faultMode();
  const intents = plansFor(op, input, session);
  for (const intent of intents) appendJournal(journal, intent);
  if (fault === "kill-before-send")
    interrupt(journal, fault, "written-not-sent", intents);
  const results: unknown[] = [];
  for (const [index, intent] of intents.entries()) {
    const reply = await post(
      server,
      intent.tool,
      intent.payload,
      intent.session,
    );
    const killBetween =
      op === "handoff" &&
      index === 0 &&
      fault === "kill-between-head-and-comment";
    if (committed(reply) && fault === "lost-reply")
      interrupt(journal, fault, "sent-without-receipt", intents.slice(index));
    if (committed(reply) && killBetween)
      interrupt(journal, fault, "head-committed", intents.slice(index));
    results.push(persistOutcome(journal, intent, reply));
  }
  print(
    op === "handoff" ? { head: results[0], comment: results[1] } : results[0],
  );
}
function unreplied(events: readonly Event[]): Intent[] {
  const replied = new Set(
    events
      .filter((event) => "replied" in event)
      .map((event) => event.intent_id),
  );
  return events.filter(
    (event): event is Intent =>
      isIntent(event) && !replied.has(event.intent_id),
  );
}
async function runReplay(intentId: string, values: Map<string, string>) {
  if (!INTENT_ID_PATTERN.test(intentId))
    throw invalid("intent_id is not valid");
  const server = serverOrigin(values.get("server"));
  const journal = journalDirectory(values.get("journal"));
  const intent = readJournal(journal).find(
    (event): event is Intent => isIntent(event) && event.intent_id === intentId,
  );
  if (intent === undefined)
    throw failure("NOT_FOUND", "journal intent was not found");
  const reply = await post(server, intent.tool, intent.payload, intent.session);
  const result = persistOutcome(journal, intent, reply);
  try {
    appendAttempt(journal, {
      intent_id: intent.intent_id,
      completed: "replay",
    });
  } catch (error) {
    reportAttemptFailure(error);
  }
  print(result);
}
async function readResult(server: string, tool: string, input: Obj) {
  const result = resultOf(await post(server, tool, input, "forge-hop-verify"));
  if (!isObject(result))
    throw failure("UNAVAILABLE", "handoff read result was not an object");
  return result;
}
type Inspection = { revision: number; bodies: string[] };
function orientCursors(page: Obj): string[] {
  const cursors: string[] = [];
  if (typeof page.cursor === "string") cursors.push(page.cursor);
  if (Array.isArray(page.omitted))
    for (const entry of page.omitted)
      if (isObject(entry) && typeof entry.cursor === "string")
        cursors.push(entry.cursor);
  return cursors;
}
async function orientPageCheck(server: string, issue: string) {
  const queue: string[] = [];
  const seen = new Set<string>();
  let pages = 0;
  let maxBytes = 0;
  const visit = async (cursor?: string): Promise<void> => {
    const input: Obj = { id: issue };
    if (cursor !== undefined) input.cursor = cursor;
    const page = await readResult(server, "issue_orient", input);
    pages += 1;
    maxBytes = Math.max(maxBytes, encoder.encode(JSON.stringify(page)).length);
    for (const next of orientCursors(page))
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
  };
  await visit();
  while (queue.length > 0 && pages < 1024) await visit(queue.shift());
  return { pages, maxBytes, incomplete: queue.length > 0 };
}
const nonnegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
async function inspectedState(
  server: string,
  issue: string,
): Promise<Inspection> {
  const response = await fetch(`${server}/inspect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ issue }),
  }).catch(() => fail("UNAVAILABLE", "handoff server is unavailable"));
  const body: unknown = await response
    .json()
    .catch(() => fail("UNAVAILABLE", "handoff inspection was not JSON"));
  if (!isObject(body))
    throw failure("UNAVAILABLE", "handoff inspection was malformed");
  if (response.status !== 200)
    fail("COMMAND_FAILED", "handoff inspection failed", {
      reply: { status: response.status, body },
    });
  const revision = body.headRevision;
  const total = body.total;
  const records = body.comments;
  if (
    !nonnegativeInteger(revision) ||
    !nonnegativeInteger(total) ||
    !Array.isArray(records)
  )
    throw failure("UNAVAILABLE", "handoff inspection was malformed");
  const bodies: string[] = [];
  for (const record of records) {
    if (
      !isObject(record) ||
      typeof record.id !== "string" ||
      typeof record.body !== "string"
    )
      throw failure("UNAVAILABLE", "handoff inspection was malformed");
    bodies.push(record.body);
  }
  if (bodies.length !== total)
    throw failure("UNAVAILABLE", "handoff inspection was malformed");
  return { revision, bodies };
}
function expectation(input: Obj) {
  const revision = input.headRevision ?? input.revision;
  const comments = input.commentCount ?? input.comments;
  const keys = ["headRevision", "revision", "commentCount", "comments"];
  const nonnegative = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const message = "expect needs non-negative headRevision and commentCount";
  if (!Object.keys(input).every((key) => keys.includes(key)))
    throw invalid(message);
  if (!nonnegative(revision)) throw invalid(message);
  if (!nonnegative(comments)) throw invalid(message);
  return { revision, comments };
}
async function runVerify(values: Map<string, string>) {
  const server = serverOrigin(values.get("server"));
  const issue = values.get("issue");
  if (issue === undefined || issue.length < 1 || issue.length > 200)
    throw invalid("issue must be a bounded id");
  const expected = expectation(jsonObject(values.get("expect"), "expect"));
  const inspection = await inspectedState(server, issue);
  const orient = await orientPageCheck(server, issue);
  const bodies = inspection.bodies;
  const count = bodies.length;
  const failures: string[] = [];
  if (inspection.revision !== expected.revision)
    failures.push(
      `head revision ${String(inspection.revision)} != ${expected.revision}`,
    );
  if (count !== expected.comments)
    failures.push(`comment count ${count} != ${expected.comments}`);
  if (new Set(bodies).size !== bodies.length)
    failures.push("duplicate comment bodies");
  if (orient.maxBytes > 4096)
    failures.push(`orient page ${orient.maxBytes} bytes exceeds 4096`);
  if (orient.incomplete) failures.push("orient pagination exceeded its bound");
  if (failures.length > 0)
    fail("VERIFY_FAILED", "verification failed", {
      details: {
        revision: inspection.revision,
        commentCount: count,
        orientPages: orient.pages,
        failures,
      },
    });
  print({
    ok: true,
    revision: inspection.revision,
    commentCount: count,
    orientPages: orient.pages,
    maxOrientBytes: orient.maxBytes,
  });
}
function displayedPath(value: string): string {
  const parts = value
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .filter((part) => part !== "");
  const base = parts[parts.length - 1];
  return base === undefined ? "[redacted path]" : base;
}
function redactPaths(text: string): string {
  let redacted = text;
  for (const local of [...LOCAL_PATHS].sort((a, b) => b.length - a.length)) {
    const spellings = [
      local,
      local.replaceAll("/", "\\"),
      local.replaceAll("\\", "/"),
    ];
    for (const spelling of spellings)
      redacted = redacted.replaceAll(spelling, displayedPath(local));
  }
  redacted = redacted.replace(
    /(["'])((?:\/|[A-Za-z]:[\\/])[^\r\n]*?)\1/g,
    (_match, quote: string, value: string) =>
      `${quote}${displayedPath(value)}${quote}`,
  );
  return redacted.replace(
    /(^|[\s([=])((?:\/|[A-Za-z]:[\\/])[^\s"'`),;\]]+)/g,
    (_match, prefix: string, value: string) =>
      `${prefix}${displayedPath(value)}`,
  );
}
function redactedValue(value: unknown): unknown {
  if (typeof value === "string") return redactPaths(value);
  if (Array.isArray(value)) return value.map((entry) => redactedValue(entry));
  if (!isObject(value)) return value;
  const output: Obj = {};
  for (const [key, entry] of Object.entries(value))
    output[redactPaths(key)] = redactedValue(entry);
  return output;
}
function writeError(body: unknown, exitCode = 1) {
  process.stderr.write(`${JSON.stringify(redactedValue(body))}\n`);
  process.exitCode = exitCode;
}
async function main(args: readonly string[]) {
  const [command, ...rest] = args;
  if (command === undefined) throw invalid("missing forge-hop command");
  if (command === "recover") {
    const parsed = options(rest, [], ["journal"]);
    if (parsed.positional.length !== 0)
      throw invalid("invalid forge-hop arguments");
    print(
      unreplied(readJournal(journalDirectory(parsed.values.get("journal")))),
    );
    return;
  }
  if (command === "replay") {
    const parsed = options(rest, [], ["journal", "server"]);
    if (parsed.positional.length !== 1)
      throw invalid("invalid forge-hop arguments");
    const intentId = parsed.positional[0];
    if (intentId === undefined) throw invalid("invalid forge-hop arguments");
    await runReplay(intentId, parsed.values);
    return;
  }
  if (command === "verify") {
    const parsed = options(rest, ["issue", "expect"], ["server"]);
    if (parsed.positional.length !== 0)
      throw invalid("invalid forge-hop arguments");
    await runVerify(parsed.values);
    return;
  }
  const parsed = options(rest, ["input"], ["journal", "server", "session"]);
  if (parsed.positional.length !== 0)
    throw invalid("invalid forge-hop arguments");
  await runOperation(command, parsed.values);
}
try {
  await main(process.argv.slice(2));
} catch (caught) {
  const error = isObject(caught) ? caught : {};
  if (isObject(error.reply) && "body" in error.reply) {
    writeError(error.reply.body);
  } else {
    const code = typeof error.code === "string" ? error.code : "UNAVAILABLE";
    const message =
      typeof error.message === "string" ? error.message : "forge-hop failed";
    const details = isObject(error.details) ? { details: error.details } : {};
    const incomplete = code === "INCOMPLETE";
    writeError(
      {
        ok: false,
        ...(incomplete ? { status: "INCOMPLETE" } : {}),
        error: { code, message, ...details },
      },
      incomplete ? 2 : 1,
    );
  }
}
