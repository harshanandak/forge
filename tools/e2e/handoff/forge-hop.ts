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
]);
const SESSION = /^[!-~]{1,200}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const APPEND = fs.constants.O_WRONLY | fs.constants.O_APPEND | NOFOLLOW;
const encoder = new TextEncoder();
const isObject = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const fail = (code: string, message: string, extra: Obj = {}): never => {
  throw Object.assign(new Error(message), { code, ...extra });
};
const invalid = (message: string): never => fail("INPUT_INVALID", message);
const print = (value: unknown) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);
function options(args: readonly string[], allowed: readonly string[]) {
  const positional: string[] = [];
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = args[++index];
    if (!allowed.includes(name) || value === undefined || values.has(name))
      invalid("invalid forge-hop arguments");
    values.set(name, value);
  }
  for (const name of allowed)
    if (!values.has(name)) invalid(`missing --${name}`);
  return { positional, values };
}
function jsonObject(text: string | undefined, label: string): Obj {
  if (text === undefined) invalid(`${label} is required`);
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed)) return parsed;
  } catch {
    invalid(`${label} must be a JSON object`);
  }
  invalid(`${label} must be a JSON object`);
}
function serverOrigin(text: string | undefined): string {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(text ?? "");
  const port = Number(match?.[1]);
  if (!match || !Number.isInteger(port) || port < 1 || port > 65_535)
    invalid("server must be a loopback http origin");
  return `http://127.0.0.1:${port}`;
}
function sessionName(text: string | undefined): string {
  if (text === undefined || !SESSION.test(text))
    invalid("session must be printable ASCII without spaces");
  return text;
}
function journalDirectory(text: string | undefined): string {
  if (text === undefined) invalid("journal is required");
  const root = fs.realpathSync(
    fileURLToPath(new URL("../../../", import.meta.url)),
  );
  let resolved: string;
  try {
    fs.mkdirSync(text, { recursive: true, mode: 0o700 });
    resolved = fs.realpathSync(path.resolve(text));
  } catch {
    fail("INPUT_INVALID", "journal directory cannot be used");
  }
  if (resolved === root || resolved.startsWith(`${root}${path.sep}`))
    fail("INPUT_INVALID", "journal directory must be outside the repository");
  return resolved;
}
function appendJournal(directory: string, event: Event) {
  const target = stateLeaf(directory, "journal.jsonl");
  const fd = target.exists
    ? fs.openSync(target.path, APPEND)
    : durable.createPrivateFile(target.path, false);
  try {
    durable.writeAllSync(fd, Buffer.from(`${JSON.stringify(event)}\n`));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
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
  return lines.flatMap((line, index) => {
    try {
      return [JSON.parse(line) as Event];
    } catch {
      if (index === lines.length - 1) return [];
      invalid("journal is malformed");
    }
  });
}
function faultMode(): string {
  const fault = process.env.FORGE_HOP_FAULT ?? "none";
  if (!FAULTS.has(fault)) invalid("FORGE_HOP_FAULT is not known");
  return fault;
}
function makePlan(op: string, input: Obj, session: string) {
  const tool = WRITE_TOOLS[op];
  if (tool === undefined) invalid("unknown forge-hop operation");
  const given = input.intent_id;
  if (
    given !== undefined &&
    (typeof given !== "string" || !INTENT_ID_PATTERN.test(given))
  )
    invalid("intent_id is not valid");
  const hop = sha256([session, input]).slice(0, 32);
  const intentId =
    typeof given === "string"
      ? given
      : `fh-${op}-${sha256([hop, op]).slice(0, 32)}`;
  const payload = { ...input, intent_id: intentId };
  return { intent_id: intentId, tool, payload, session };
}
type Intent = ReturnType<typeof makePlan>;
function plansFor(op: string, input: Obj, session: string): Intent[] {
  if (op !== "handoff") return [makePlan(op, input, session)];
  if (
    Object.keys(input).some((key) => !["head", "comment"].includes(key)) ||
    !isObject(input.head) ||
    !isObject(input.comment)
  )
    invalid("handoff input must be { head, comment }");
  const plans = [
    makePlan("head-write", input.head, session),
    makePlan("comment", input.comment, session),
  ];
  if (plans[0]!.intent_id === plans[1]!.intent_id)
    invalid("handoff intents must be distinct");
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
const committed = (reply: Reply) =>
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
  if (committed(reply) && "result" in (reply.body as Obj))
    return (reply.body as Obj).result;
  fail("COMMAND_FAILED", "handoff command failed", { reply });
}
function killSelf(): never {
  if (process.platform !== "win32") process.kill(process.pid, "SIGKILL");
  process.exit(1);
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
  if (fault === "kill-before-send") killSelf();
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
    if (committed(reply) && (fault === "lost-reply" || killBetween)) killSelf();
    appendJournal(journal, outcome(intent.intent_id, reply));
    results.push(resultOf(reply));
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
      !("replied" in event) && !replied.has(event.intent_id),
  );
}
async function runReplay(intentId: string, values: Map<string, string>) {
  if (!INTENT_ID_PATTERN.test(intentId)) invalid("intent_id is not valid");
  const server = serverOrigin(values.get("server"));
  const journal = journalDirectory(values.get("journal"));
  const intent = readJournal(journal).find(
    (event): event is Intent =>
      !("replied" in event) && event.intent_id === intentId,
  );
  if (intent === undefined) fail("NOT_FOUND", "journal intent was not found");
  const reply = await post(server, intent.tool, intent.payload, intent.session);
  appendJournal(journal, outcome(intent.intent_id, reply));
  print(resultOf(reply));
}
async function readResult(server: string, tool: string, input: Obj) {
  return resultOf(await post(server, tool, input, "forge-hop-verify")) as Obj;
}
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
  const packs: string[] = [];
  const visit = async (cursor?: string): Promise<void> => {
    const input: Obj = { id: issue };
    if (cursor !== undefined) input.cursor = cursor;
    const page = await readResult(server, "issue_orient", input);
    pages += 1;
    maxBytes = Math.max(maxBytes, encoder.encode(JSON.stringify(page)).length);
    if (typeof page.pack === "string") packs.push(page.pack);
    for (const next of orientCursors(page))
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
  };
  await visit();
  while (queue.length > 0 && pages < 1024) await visit(queue.shift());
  return { pages, maxBytes, incomplete: queue.length > 0, packs };
}
function orientState(packs: readonly string[]) {
  const text = packs.join("\n");
  const head = /- Issue HEAD: revision (\d+)/.exec(text)?.[1];
  const comments = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^- \[[^\]]+\] (\S+) \S+: (.*)$/.exec(line);
    if (match && !comments.has(match[1]!)) comments.set(match[1]!, match[2]!);
  }
  return { revision: Number(head ?? 0), bodies: [...comments.values()] };
}
function expectation(input: Obj) {
  const revision = input.headRevision ?? input.revision;
  const comments = input.commentCount ?? input.comments;
  const keys = ["headRevision", "revision", "commentCount", "comments"];
  const nonnegative = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const valid =
    Object.keys(input).every((key) => keys.includes(key)) &&
    nonnegative(revision) &&
    nonnegative(comments);
  if (!valid)
    invalid("expect needs non-negative headRevision and commentCount");
  return { revision: revision as number, comments: comments as number };
}
async function runVerify(values: Map<string, string>) {
  const server = serverOrigin(values.get("server"));
  const issue = values.get("issue");
  if (issue === undefined || issue.length < 1 || issue.length > 200)
    invalid("issue must be a bounded id");
  const expected = expectation(jsonObject(values.get("expect"), "expect"));
  const orient = await orientPageCheck(server, issue);
  const { revision, bodies } = orientState(orient.packs);
  const failures: string[] = [];
  if (revision !== expected.revision)
    failures.push(`head revision ${String(revision)} != ${expected.revision}`);
  if (bodies.length !== expected.comments)
    failures.push(`comment count ${bodies.length} != ${expected.comments}`);
  if (new Set(bodies).size !== bodies.length)
    failures.push("duplicate comment bodies");
  if (orient.maxBytes > 4096)
    failures.push(`orient page ${orient.maxBytes} bytes exceeds 4096`);
  if (orient.incomplete) failures.push("orient pagination exceeded its bound");
  if (failures.length > 0)
    fail("VERIFY_FAILED", "verification failed", {
      details: {
        revision,
        commentCount: bodies.length,
        orientPages: orient.pages,
        failures,
      },
    });
  print({
    ok: true,
    revision,
    commentCount: bodies.length,
    orientPages: orient.pages,
    maxOrientBytes: orient.maxBytes,
  });
}
function writeError(body: unknown) {
  process.stderr.write(`${JSON.stringify(body)}\n`);
  process.exitCode = 1;
}
async function main(args: readonly string[]) {
  const [command, ...rest] = args;
  if (command === undefined) invalid("missing forge-hop command");
  if (command === "recover") {
    const parsed = options(rest, ["journal"]);
    if (parsed.positional.length !== 0) invalid("invalid forge-hop arguments");
    print(
      unreplied(readJournal(journalDirectory(parsed.values.get("journal")))),
    );
    return;
  }
  if (command === "replay") {
    const parsed = options(rest, ["journal", "server"]);
    if (parsed.positional.length !== 1) invalid("invalid forge-hop arguments");
    await runReplay(parsed.positional[0]!, parsed.values);
    return;
  }
  if (command === "verify") {
    const parsed = options(rest, ["server", "issue", "expect"]);
    if (parsed.positional.length !== 0) invalid("invalid forge-hop arguments");
    await runVerify(parsed.values);
    return;
  }
  const parsed = options(rest, ["server", "session", "journal", "input"]);
  if (parsed.positional.length !== 0) invalid("invalid forge-hop arguments");
  await runOperation(command, parsed.values);
}
try {
  await main(process.argv.slice(2));
} catch (caught) {
  const error = caught as {
    code?: unknown;
    message?: unknown;
    reply?: Reply;
    details?: unknown;
  };
  if (error.reply !== undefined) {
    writeError(error.reply.body);
  } else {
    const code = typeof error.code === "string" ? error.code : "UNAVAILABLE";
    const message =
      typeof error.message === "string" ? error.message : "forge-hop failed";
    const details = isObject(error.details) ? { details: error.details } : {};
    writeError({ ok: false, error: { code, message, ...details } });
  }
}
