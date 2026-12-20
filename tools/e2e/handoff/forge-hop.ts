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
]);
const SESSION = /^[!-~]{1,200}$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const APPEND = fs.constants.O_RDWR | fs.constants.O_APPEND | NOFOLLOW;
const JOURNAL_SCAN_BYTES = 64 * 1024;
const LOCAL_PATHS = new Set<string>();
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
function options(args: readonly string[], allowed: readonly string[]) {
  const positional: string[] = [];
  const values = new Map<string, string>();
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
  for (const name of allowed)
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
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(text ?? "");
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
  if (text === undefined || !SESSION.test(text))
    throw invalid("session must be printable ASCII without spaces");
  return text;
}
function rememberLocalPath(value: string) {
  LOCAL_PATHS.add(value);
  LOCAL_PATHS.add(path.resolve(value));
}
function journalDirectory(text: string | undefined): string {
  if (text === undefined) throw invalid("journal is required");
  const root = fs.realpathSync(
    fileURLToPath(new URL("../../../", import.meta.url)),
  );
  let resolved: string;
  try {
    fs.mkdirSync(text, { recursive: true, mode: 0o700 });
    resolved = fs.realpathSync(path.resolve(text));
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
function appendJournal(directory: string, event: Event) {
  const target = stateLeaf(directory, "journal.jsonl");
  const fd = target.exists
    ? fs.openSync(target.path, APPEND)
    : durable.createPrivateFile(target.path, false, "wx+");
  try {
    const complete = completeJournalLength(fd);
    if (complete < fs.fstatSync(fd).size) {
      fs.ftruncateSync(fd, complete);
      fs.fsyncSync(fd);
    }
    if ("replied" in event && faultMode() === "fail-outcome-append")
      throw failure("UNAVAILABLE", "injected journal outcome append failure");
    durable.writeAllSync(fd, Buffer.from(`${JSON.stringify(event)}\n`));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
const isEvent = (value: unknown): value is Event =>
  isObject(value) &&
  typeof value.intent_id === "string" &&
  INTENT_ID_PATTERN.test(value.intent_id);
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
    if (index === lines.length - 1) return events;
    throw invalid("journal is malformed");
  }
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
    results.push(persistOutcome(journal, intent, reply));
  }
  print(
    op === "handoff" ? { head: results[0], comment: results[1] } : results[0],
  );
}
const isIntent = (event: Event): event is Intent =>
  !("replied" in event) &&
  typeof event.tool === "string" &&
  Object.values(WRITE_TOOLS).includes(event.tool) &&
  typeof event.session === "string" &&
  SESSION.test(event.session) &&
  isObject(event.payload);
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
  print(persistOutcome(journal, intent, reply));
}
async function readResult(server: string, tool: string, input: Obj) {
  const result = resultOf(await post(server, tool, input, "forge-hop-verify"));
  if (!isObject(result))
    throw failure("UNAVAILABLE", "handoff read result was not an object");
  return result;
}
type OrientCursor = { section: string; offset: number; version: string };
type CommentFragment = {
  offset: number;
  text: string;
  version: string;
  final: boolean;
};
const ORIENT_CURSOR = /^([a-z]+):(\d+):([0-9a-f]{8})$/;
const COMMENTS_HEADING = "## Comments (untrusted, oldest first)\n";
const COMMENT_START = /^- \[(?:member|claimed|unknown)\] \S+ \S+: (.*)$/;
const COMMENT_RECORD =
  /^- \[(?:member|claimed|unknown)\] comment:work-([1-9]\d*):([1-9]\d*) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z): (.*)$/;
const COMMENTS_SUFFIX = /^\((\d+) of (\d+) comments shown\)$/;
const SNAPSHOT_CAP_SOURCE = "cloud/src/v3-reads.ts:666";
const COMMENT_RENDER_SOURCE = "cloud/src/v3-orient.ts:217";
const ISSUE_BODY_RENDER_SOURCE = "cloud/src/v3-orient.ts:278";
function orientCursor(text: string): OrientCursor | undefined {
  const match = ORIENT_CURSOR.exec(text);
  if (match === null) return undefined;
  const section = match[1];
  const offsetText = match[2];
  const version = match[3];
  if (
    section === undefined ||
    offsetText === undefined ||
    version === undefined
  )
    return undefined;
  const offset = Number(offsetText);
  if (!Number.isSafeInteger(offset) || offset < 0) return undefined;
  return { section, offset, version };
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
function continuationText(
  pack: string,
  issue: string,
  cursor: OrientCursor,
): string {
  const heading = `# ${issue}: comments from byte ${cursor.offset}\n`;
  if (!pack.startsWith(heading))
    throw failure("UNAVAILABLE", "orient continuation page is malformed");
  const marker = pack.indexOf("\n\n", heading.length);
  if (marker < 0)
    throw failure("UNAVAILABLE", "orient continuation page is malformed");
  return pack.slice(marker + 2);
}
async function orientPageCheck(server: string, issue: string) {
  const queue: string[] = [];
  const seen = new Set<string>();
  let pages = 0;
  let maxBytes = 0;
  const packs: string[] = [];
  const commentFragments: CommentFragment[] = [];
  const visit = async (cursor?: string): Promise<void> => {
    const requested = cursor === undefined ? undefined : orientCursor(cursor);
    const input: Obj = { id: issue };
    if (cursor !== undefined) input.cursor = cursor;
    const page = await readResult(server, "issue_orient", input);
    pages += 1;
    maxBytes = Math.max(maxBytes, encoder.encode(JSON.stringify(page)).length);
    if (typeof page.pack === "string") {
      packs.push(page.pack);
      if (requested?.section === "comments")
        commentFragments.push({
          offset: requested.offset,
          text: continuationText(page.pack, issue, requested),
          version: requested.version,
          final: typeof page.cursor !== "string",
        });
    }
    for (const next of orientCursors(page))
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
  };
  await visit();
  while (queue.length > 0 && pages < 1024) await visit(queue.shift());
  return {
    pages,
    maxBytes,
    incomplete: queue.length > 0,
    packs,
    comments: renderedComments(packs, commentFragments),
  };
}
function joinedComments(
  fragments: readonly CommentFragment[],
): string | undefined {
  if (fragments.length === 0) return undefined;
  let at = 0;
  let text = "";
  let version: string | undefined;
  let final = false;
  for (const fragment of [...fragments].sort((a, b) => a.offset - b.offset)) {
    if (fragment.offset !== at) return undefined;
    if (version !== undefined && fragment.version !== version) return undefined;
    version = fragment.version;
    text += fragment.text;
    at += encoder.encode(fragment.text).length;
    final ||= fragment.final;
  }
  return final ? text : undefined;
}
type RenderedComments = {
  text: string;
  ambiguousSection: boolean;
};
function commentsHeadingOffsets(text: string): number[] {
  const offsets: number[] = [];
  let at = 0;
  while (at < text.length) {
    const found = text.indexOf(COMMENTS_HEADING, at);
    if (found < 0) return offsets;
    if (found === 0 || text[found - 1] === "\n") offsets.push(found);
    at = found + 1;
  }
  return offsets;
}
function renderedComments(
  packs: readonly string[],
  fragments: readonly CommentFragment[],
): RenderedComments {
  const joined = joinedComments(fragments);
  if (joined !== undefined) {
    if (!joined.startsWith(COMMENTS_HEADING))
      throw failure("UNAVAILABLE", "orient comments section is malformed");
    return {
      text: joined.slice(COMMENTS_HEADING.length),
      ambiguousSection: commentsHeadingOffsets(joined).length > 1,
    };
  }
  const first = packs[0];
  if (first === undefined) return { text: "", ambiguousSection: false };
  const offsets = commentsHeadingOffsets(first);
  const at = offsets[0];
  if (at === undefined) return { text: "", ambiguousSection: false };
  return {
    text: first.slice(at + COMMENTS_HEADING.length),
    ambiguousSection: offsets.length > 1,
  };
}
type RenderedCommentState = {
  bodies: string[];
  shown: number | undefined;
  total: number | undefined;
  ambiguous: boolean;
};
function issueNumber(issue: string): number | undefined {
  const text = /^[a-z0-9]+(?:-[a-z0-9]+)*-([1-9]\d*)$/i.exec(issue)?.[1];
  if (text === undefined) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : undefined;
}
function commentStart(
  line: string,
  issue: number | undefined,
  expected: number,
): { body: string } | undefined {
  const match = COMMENT_RECORD.exec(line);
  if (match === null) return undefined;
  const issueText = match[1];
  const numberText = match[2];
  const body = match[4];
  if (
    issueText === undefined ||
    numberText === undefined ||
    body === undefined ||
    issue === undefined ||
    Number(issueText) !== issue ||
    Number(numberText) !== expected
  )
    return undefined;
  return { body };
}
function renderedCommentState(
  text: string,
  issue: number | undefined,
): RenderedCommentState {
  const bodies: string[] = [];
  let current: string[] | undefined;
  let shown: number | undefined;
  let total: number | undefined;
  let ambiguous = false;
  let expectedComment = 1;
  const flush = () => {
    if (current === undefined) return;
    bodies.push(current.join("\n"));
    current = undefined;
  };
  for (const line of text.split("\n")) {
    const start = commentStart(line, issue, expectedComment);
    if (start !== undefined) {
      flush();
      current = [start.body];
      expectedComment += 1;
      continue;
    }
    const suffix = COMMENTS_SUFFIX.exec(line);
    if (suffix !== null) {
      flush();
      const shownText = suffix[1];
      const totalText = suffix[2];
      if (shownText !== undefined && totalText !== undefined) {
        shown = Number(shownText);
        total = Number(totalText);
      }
      continue;
    }
    if (COMMENT_START.test(line)) ambiguous = true;
    if (current !== undefined) current.push(line);
  }
  flush();
  return { bodies, shown, total, ambiguous };
}
function orientState(
  packs: readonly string[],
  comments: RenderedComments,
  issue: string,
) {
  const first = packs[0] ?? "";
  const sectionsAt = first.indexOf("\n\n## ");
  const facts = first.slice(0, sectionsAt < 0 ? undefined : sectionsAt);
  const head = /^- Issue HEAD: revision (\d+)(?:,|$)/m.exec(facts)?.[1];
  return {
    revision: Number(head ?? 0),
    ambiguousSection: comments.ambiguousSection,
    ...renderedCommentState(comments.text, issueNumber(issue)),
  };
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
  const orient = await orientPageCheck(server, issue);
  const { revision, bodies, shown, total, ambiguous, ambiguousSection } =
    orientState(orient.packs, orient.comments, issue);
  if (shown !== undefined && total !== undefined && shown < total)
    fail(
      "INCOMPLETE",
      `orient snapshot reports ${shown} of ${total} comments shown; ${SNAPSHOT_CAP_SOURCE} sets MCP_SHOW_COMMENTS at 20 comments`,
      {
        details: {
          shown,
          total,
          source: SNAPSHOT_CAP_SOURCE,
          orientPages: orient.pages,
        },
      },
    );
  if (ambiguousSection || ambiguous)
    fail(
      "INCOMPLETE",
      `orient comment boundaries are ambiguous; ${COMMENT_RENDER_SOURCE} renders comment bodies verbatim and ${ISSUE_BODY_RENDER_SOURCE} renders the issue body verbatim`,
      {
        details: {
          source: ISSUE_BODY_RENDER_SOURCE,
          commentSource: COMMENT_RENDER_SOURCE,
          orientPages: orient.pages,
        },
      },
    );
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
    const parsed = options(rest, ["journal"]);
    if (parsed.positional.length !== 0)
      throw invalid("invalid forge-hop arguments");
    print(
      unreplied(readJournal(journalDirectory(parsed.values.get("journal")))),
    );
    return;
  }
  if (command === "replay") {
    const parsed = options(rest, ["journal", "server"]);
    if (parsed.positional.length !== 1)
      throw invalid("invalid forge-hop arguments");
    const intentId = parsed.positional[0];
    if (intentId === undefined) throw invalid("invalid forge-hop arguments");
    await runReplay(intentId, parsed.values);
    return;
  }
  if (command === "verify") {
    const parsed = options(rest, ["server", "issue", "expect"]);
    if (parsed.positional.length !== 0)
      throw invalid("invalid forge-hop arguments");
    await runVerify(parsed.values);
    return;
  }
  const parsed = options(rest, ["server", "session", "journal", "input"]);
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
