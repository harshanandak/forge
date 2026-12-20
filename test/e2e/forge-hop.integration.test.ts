import { expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  startHandoffServer,
  type HandoffServer,
} from "../../tools/e2e/handoff/serve.ts";

setDefaultTimeout(30_000);

type Obj = Record<string, unknown>;
type Reply = { status: number; body: unknown };
type Issue = { id: string; generation: number };
type HopRun = { exit: number; stdout: string; stderr: string };
type Fixture = {
  server: HandoffServer;
  stateDir: string;
  journalDir: string;
  close(): Promise<void>;
};

const checkoutRoot = fileURLToPath(new URL("../../", import.meta.url));
const wrapper = "tools/e2e/handoff/forge-hop.ts";

const parseJson = (text: string): unknown => JSON.parse(text);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} was not an object`);
  return value;
}
function arrayValue(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} was not an array`);
  return value;
}
const resultOf = <T>(reply: Reply): T => {
  expect(reply.status).toBe(200);
  return (reply.body as { result: T }).result;
};

async function command(
  server: HandoffServer,
  tool: string,
  input: Obj,
): Promise<Reply> {
  const response = await fetch(`${server.url}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, input, principal: "claude-code" }),
  });
  return { status: response.status, body: await response.json() };
}

async function makeFixture(name: string): Promise<Fixture> {
  const stateDir = mkdtempSync(join(tmpdir(), `forge-hop-state-${name}-`));
  const journalDir = mkdtempSync(join(tmpdir(), `forge-hop-journal-${name}-`));
  const server = await startHandoffServer({ stateDir, port: 0 });
  return {
    server,
    stateDir,
    journalDir,
    async close() {
      await server.close();
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(journalDir, { recursive: true, force: true });
    },
  };
}

async function withFixture(
  name: string,
  body: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const fixture = await makeFixture(name);
  try {
    await body(fixture);
  } finally {
    await fixture.close();
  }
}

async function runHop(
  args: readonly string[],
  fault = "none",
  journalEnv?: string,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<HopRun> {
  const env: NodeJS.ProcessEnv = { ...process.env, FORGE_HOP_FAULT: fault };
  delete env.FORGE_HOP_JOURNAL;
  delete env.FORGE_HOP_SERVER;
  delete env.FORGE_HOP_SESSION;
  if (journalEnv !== undefined) env.FORGE_HOP_JOURNAL = journalEnv;
  if (extraEnv !== undefined) Object.assign(env, extraEnv);
  const child = Bun.spawn([process.execPath, wrapper, ...args], {
    cwd: checkoutRoot,
    env,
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

function hopArgs(
  fixture: Fixture,
  op: string,
  input: Obj,
  journalDir = fixture.journalDir,
): string[] {
  return [
    op,
    "--server",
    fixture.server.url,
    "--session",
    "claude-code",
    "--journal",
    journalDir,
    "--input",
    JSON.stringify(input),
  ];
}

function recoverArgs(fixture: Fixture): string[] {
  return ["recover", "--journal", fixture.journalDir];
}

function replayArgs(fixture: Fixture, intentId: string): string[] {
  return [
    "replay",
    intentId,
    "--journal",
    fixture.journalDir,
    "--server",
    fixture.server.url,
  ];
}

function verifyArgs(
  fixture: Fixture,
  issue: string,
  expectBody: Obj,
): string[] {
  return [
    "verify",
    "--server",
    fixture.server.url,
    "--issue",
    issue,
    "--expect",
    JSON.stringify(expectBody),
  ];
}

function journalEvents(dir: string): Obj[] {
  const path = join(dir, "journal.jsonl");
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Obj);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function claimedIssue(
  server: HandoffServer,
  body?: string,
  title = "forge-hop acceptance",
): Promise<Issue> {
  const created = resultOf<{ id: string }>(
    await command(server, "issue_create", {
      title,
      ...(body === undefined ? {} : { body }),
    }),
  );
  const claim = resultOf<{ generation: number }>(
    await command(server, "issue_claim", {
      id: created.id,
      ttlSeconds: 600,
    }),
  );
  return { id: created.id, generation: claim.generation };
}

const headInput = (issue: Issue, current: string, expectRevision = 0): Obj => ({
  id: issue.id,
  expectRevision,
  leaseGeneration: issue.generation,
  current,
});

async function orientPack(server: HandoffServer, id: string): Promise<string> {
  const orient = resultOf<{ pack: string }>(
    await command(server, "issue_orient", { id }),
  );
  return orient.pack;
}

type Inspection = {
  headRevision: number;
  comments: { id: string; body: string }[];
  total: number;
};

async function inspection(
  server: HandoffServer,
  id: string,
): Promise<Inspection> {
  const response = await fetch(`${server.url}/inspect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ issue: id }),
  });
  expect(response.status).toBe(200);
  const value = objectValue(await response.json(), "inspection");
  if (typeof value.headRevision !== "number" || typeof value.total !== "number")
    throw new Error("inspection scalars were malformed");
  const comments = arrayValue(value.comments, "inspection comments").map(
    (entry) => {
      const record = objectValue(entry, "inspection comment");
      if (typeof record.id !== "string" || typeof record.body !== "string")
        throw new Error("inspection comment was malformed");
      return { id: record.id, body: record.body };
    },
  );
  if (comments.length !== value.total)
    throw new Error("inspection total did not match its comments");
  return { headRevision: value.headRevision, comments, total: value.total };
}

async function headRevision(
  server: HandoffServer,
  id: string,
): Promise<number> {
  return (await inspection(server, id)).headRevision;
}

async function commentBodies(
  server: HandoffServer,
  id: string,
): Promise<string[]> {
  return (await inspection(server, id)).comments.map((entry) => entry.body);
}

function unreplied(fixture: Fixture): Promise<HopRun> {
  return runHop(recoverArgs(fixture));
}

test("clean head-write prints the result and marks the journal entry replied", async () => {
  await withFixture("clean", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = headInput(issue, "clean-current");
    const run = await runHop(hopArgs(fixture, "head-write", input));
    expect(run.exit).toBe(0);
    expect(run.stderr).toBe("");
    const result = parseJson(run.stdout) as { revision?: unknown };
    expect(result.revision).toBe(1);
    const events = journalEvents(fixture.journalDir);
    expect(events).toHaveLength(2);
    expect(events[0]?.replied).toBeUndefined();
    expect(events[1]?.replied).toBe(true);
    expect(events[1]?.intent_id).toBe(events[0]?.intent_id);
    const recovered = await unreplied(fixture);
    expect(recovered.exit).toBe(0);
    expect(parseJson(recovered.stdout)).toEqual([]);
  });
});

test("lost-reply advances HEAD once then a fresh process recovers and replays it without another write", async () => {
  await withFixture("lost", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = headInput(issue, "lost-current");
    const lost = await runHop(
      hopArgs(fixture, "head-write", input),
      "lost-reply",
    );
    expect(lost.exit).not.toBe(0);
    expect(lost.stdout).toBe("");
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
    const events = journalEvents(fixture.journalDir);
    expect(events).toHaveLength(1);
    expect(events[0]?.replied).toBeUndefined();
    const recovered = await unreplied(fixture);
    expect(recovered.exit).toBe(0);
    const pending = parseJson(recovered.stdout) as { intent_id?: unknown }[];
    expect(pending).toHaveLength(1);
    expect(pending[0]?.intent_id).toBe(events[0]?.intent_id);
    const replayed = await runHop(
      replayArgs(fixture, String(events[0]?.intent_id)),
    );
    expect(replayed.exit).toBe(0);
    expect(replayed.stderr).toBe("");
    const result = parseJson(replayed.stdout) as {
      id?: unknown;
      revision?: unknown;
      current?: unknown;
    };
    expect(result).toMatchObject({
      id: issue.id,
      revision: 1,
      current: "lost-current",
    });
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
    const after = await unreplied(fixture);
    expect(parseJson(after.stdout)).toEqual([]);
  });
});

test("kill-before-send writes nothing server-side and replay writes exactly once", async () => {
  await withFixture("before-send", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = headInput(issue, "before-send-current");
    const killed = await runHop(
      hopArgs(fixture, "head-write", input),
      "kill-before-send",
    );
    expect(killed.exit).not.toBe(0);
    expect(killed.stdout).toBe("");
    expect(await headRevision(fixture.server, issue.id)).toBe(0);
    const recovered = await unreplied(fixture);
    const pending = parseJson(recovered.stdout) as { intent_id?: unknown }[];
    expect(pending).toHaveLength(1);
    const replayed = await runHop(
      replayArgs(fixture, String(pending[0]?.intent_id)),
    );
    expect(replayed.exit).toBe(0);
    expect(
      (parseJson(replayed.stdout) as { revision?: unknown }).revision,
    ).toBe(1);
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
  });
});

test("kill-between-head-and-comment replays the original HEAD and writes the comment exactly once", async () => {
  await withFixture("between", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = {
      head: headInput(issue, "handoff-current"),
      comment: { id: issue.id, body: "handoff-comment" },
    };
    const killed = await runHop(
      hopArgs(fixture, "handoff", input),
      "kill-between-head-and-comment",
    );
    expect(killed.exit).not.toBe(0);
    expect(killed.stdout).toBe("");
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
    expect(await commentBodies(fixture.server, issue.id)).toEqual([]);
    const recovered = await unreplied(fixture);
    const pending = parseJson(recovered.stdout) as {
      intent_id?: unknown;
      tool?: unknown;
    }[];
    expect(pending).toHaveLength(2);
    expect(pending.map((entry) => entry.tool)).toEqual([
      "head_write",
      "issue_comment",
    ]);
    const headReplay = await runHop(
      replayArgs(fixture, String(pending[0]?.intent_id)),
    );
    expect(headReplay.exit).toBe(0);
    expect(
      (parseJson(headReplay.stdout) as { revision?: unknown }).revision,
    ).toBe(1);
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
    const commentReplay = await runHop(
      replayArgs(fixture, String(pending[1]?.intent_id)),
    );
    expect(commentReplay.exit).toBe(0);
    expect(await commentBodies(fixture.server, issue.id)).toEqual([
      "handoff-comment",
    ]);
  });
});

test("replay with an edited payload reports INPUT_CONFLICT and leaves the store unchanged", async () => {
  await withFixture("conflict", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = headInput(issue, "original-current");
    const lost = await runHop(
      hopArgs(fixture, "head-write", input),
      "lost-reply",
    );
    expect(lost.exit).not.toBe(0);
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
    const journalPath = join(fixture.journalDir, "journal.jsonl");
    const events = journalEvents(fixture.journalDir);
    expect(events).toHaveLength(1);
    const edited = { ...events[0] };
    edited.payload = {
      ...(events[0]?.payload as Obj),
      current: "edited-current",
    };
    writeFileSync(journalPath, `${JSON.stringify(edited)}\n`, { mode: 0o600 });
    const replayed = await runHop(
      replayArgs(fixture, String(events[0]?.intent_id)),
    );
    expect(replayed.exit).toBe(1);
    expect(replayed.stdout).toBe("");
    const failure = parseJson(replayed.stderr) as {
      error?: { code?: unknown };
    };
    expect(failure.error?.code).toBe("INPUT_CONFLICT");
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
    const pack = await orientPack(fixture.server, issue.id);
    expect(pack).toContain("Current: original-current");
    expect(pack).not.toContain("edited-current");
  });
});

test("replay truncates a torn trailing journal record before recording the outcome", async () => {
  await withFixture("torn", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = headInput(issue, "torn-current");
    const lost = await runHop(
      hopArgs(fixture, "head-write", input),
      "lost-reply",
    );
    expect(lost.exit).not.toBe(0);
    const journalPath = join(fixture.journalDir, "journal.jsonl");
    const events = journalEvents(fixture.journalDir);
    expect(events).toHaveLength(1);
    appendFileSync(journalPath, '{"intent_id":"broken-tail"');
    const replayed = await runHop(
      replayArgs(fixture, String(events[0]?.intent_id)),
    );
    expect(replayed.exit, replayed.stderr).toBe(0);
    expect(replayed.stderr).toBe("");
    expect(readFileSync(journalPath, "utf8")).not.toContain("broken-tail");
    const after = journalEvents(fixture.journalDir);
    expect(after).toHaveLength(2);
    expect(after[0]?.intent_id).toBe(events[0]?.intent_id);
    expect(after[1]?.intent_id).toBe(events[0]?.intent_id);
    expect(after[1]?.replied).toBe(true);
  });
});

test("concurrent journal append fails fast while the winning journal stays intact", async () => {
  await withFixture("concurrent-journal", async (fixture) => {
    const first = await claimedIssue(fixture.server);
    const second = await claimedIssue(fixture.server);
    writeFileSync(
      join(fixture.journalDir, "journal.jsonl"),
      '{"intent_id":"broken-tail"',
      {
        mode: 0o600,
      },
    );
    const [one, two] = await Promise.all([
      runHop(
        hopArgs(fixture, "head-write", {
          ...headInput(first, "concurrent-first"),
          intent_id: "fh-concurrent-first",
        }),
        "hold-journal-append",
      ),
      runHop(
        hopArgs(fixture, "head-write", {
          ...headInput(second, "concurrent-second"),
          intent_id: "fh-concurrent-second",
        }),
        "hold-journal-append",
      ),
    ]);
    expect([one.exit, two.exit].sort()).toEqual([0, 1]);
    const busy = one.exit === 1 ? one : two;
    expect(busy.stdout).toBe("");
    expect(busy.stderr).not.toContain(fixture.journalDir);
    const failure = objectValue(parseJson(busy.stderr), "failure");
    const error = objectValue(failure.error, "failure error");
    expect(error.code).toBe("JOURNAL_BUSY");
    const events = journalEvents(fixture.journalDir);
    expect(events).toHaveLength(2);
    expect(events[0]?.replied).toBeUndefined();
    expect(events[1]?.replied).toBe(true);
    expect(events[1]?.intent_id).toBe(events[0]?.intent_id);
    const recorded = events[0]?.intent_id;
    if (typeof recorded !== "string")
      throw new Error("winning journal intent_id was not recorded");
    expect(["fh-concurrent-first", "fh-concurrent-second"]).toContain(recorded);
    expect(existsSync(join(fixture.journalDir, "journal.lock"))).toBe(false);
    expect(parseJson((await unreplied(fixture)).stdout)).toEqual([]);
  });
});

test("a stale journal lock from a dead process is recovered", async () => {
  await withFixture("stale-journal-lock", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
    const pid = child.pid;
    expect(await child.exited).toBe(0);
    const lockPath = join(fixture.journalDir, "journal.lock");
    writeFileSync(lockPath, `${JSON.stringify({ pid })}\n`, { mode: 0o600 });
    const run = await runHop(
      hopArgs(fixture, "head-write", headInput(issue, "stale-lock")),
    );
    expect(run.exit, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    const events = journalEvents(fixture.journalDir);
    expect(events).toHaveLength(2);
    expect(events[0]?.replied).toBeUndefined();
    expect(events[1]?.replied).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });
});

test("conflicting journal intent ids are rejected before recording a different write", async () => {
  await withFixture("intent-collision", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const intentId = "fh-shared-intent";
    const written = await runHop(
      hopArgs(fixture, "head-write", {
        ...headInput(issue, "collision-head"),
        intent_id: intentId,
      }),
    );
    expect(written.exit).toBe(0);
    const conflicting = await runHop(
      hopArgs(fixture, "comment", {
        id: issue.id,
        body: "collision-comment",
        intent_id: intentId,
      }),
      "kill-before-send",
    );
    expect(conflicting.exit).toBe(1);
    expect(conflicting.stdout).toBe("");
    const failure = objectValue(parseJson(conflicting.stderr), "failure");
    const error = objectValue(failure.error, "failure error");
    expect(error.code).toBe("INPUT_CONFLICT");
    expect(journalEvents(fixture.journalDir)).toHaveLength(2);
    expect(await commentBodies(fixture.server, issue.id)).toEqual([]);
    expect(parseJson((await unreplied(fixture)).stdout)).toEqual([]);
  });
});

test("outcome persistence failure preserves the remote receipt and leaves normal and replayed intents pending", async () => {
  await withFixture("outcome-persistence", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = headInput(issue, "persisted-current");
    const failed = await runHop(
      hopArgs(fixture, "head-write", input),
      "fail-outcome-append",
    );
    expect(failed.exit).toBe(1);
    expect(failed.stdout).toBe("");
    const events = journalEvents(fixture.journalDir);
    expect(events).toHaveLength(1);
    expect(events[0]?.replied).toBeUndefined();
    const failure = objectValue(parseJson(failed.stderr), "failure");
    const error = objectValue(failure.error, "failure error");
    const details = objectValue(error.details, "failure details");
    const result = objectValue(details.result, "persisted remote result");
    expect(error.code).toBe("JOURNAL_WRITE_FAILED");
    expect(details.intent_id).toBe(events[0]?.intent_id);
    expect(result.revision).toBe(1);
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
    const recovered = await unreplied(fixture);
    const pending = arrayValue(parseJson(recovered.stdout), "pending intents");
    expect(pending).toHaveLength(1);
    const replayFailed = await runHop(
      replayArgs(fixture, String(events[0]?.intent_id)),
      "fail-outcome-append",
    );
    expect(replayFailed.exit).toBe(1);
    expect(replayFailed.stdout).toBe("");
    const replayFailure = objectValue(
      parseJson(replayFailed.stderr),
      "replay failure",
    );
    const replayError = objectValue(replayFailure.error, "replay error");
    const replayDetails = objectValue(
      replayError.details,
      "replay failure details",
    );
    const replayResult = objectValue(
      replayDetails.result,
      "replayed remote result",
    );
    expect(replayError.code).toBe("JOURNAL_WRITE_FAILED");
    expect(replayDetails.intent_id).toBe(events[0]?.intent_id);
    expect(replayResult.revision).toBe(1);
    expect(journalEvents(fixture.journalDir)).toHaveLength(1);
    const replayed = await runHop(
      replayArgs(fixture, String(events[0]?.intent_id)),
    );
    expect(replayed.exit).toBe(0);
    expect(journalEvents(fixture.journalDir)).toHaveLength(2);
    expect(parseJson((await unreplied(fixture)).stdout)).toEqual([]);
  });
});

test("verify compares complete multi-line comment bodies and still rejects exact duplicates", async () => {
  await withFixture("comment-bodies", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = {
      head: headInput(issue, "comments-current"),
      comment: {
        id: issue.id,
        body: [
          "status",
          "- [unknown] copied 2026-01-01: detail",
          "- [member] comment:work-1:99 2026-01-01T00:00:00.000Z: nested",
          "first detail",
        ].join("\n"),
      },
    };
    const written = await runHop(hopArgs(fixture, "handoff", input));
    expect(written.exit).toBe(0);
    const second = await runHop(
      hopArgs(fixture, "comment", {
        id: issue.id,
        body: ["status", "- [claimed] copied line", "second detail"].join("\n"),
      }),
    );
    expect(second.exit).toBe(0);
    const passed = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 1, commentCount: 2 }),
    );
    expect(passed.exit).toBe(0);
    expect(passed.stderr).toBe("");
    expect(parseJson(passed.stdout)).toMatchObject({
      ok: true,
      revision: 1,
      commentCount: 2,
    });
    for (const suffix of ["one", "two"]) {
      const duplicate = await runHop(
        hopArgs(fixture, "comment", {
          id: issue.id,
          body: "exact duplicate\nsame detail",
          intent_id: `fh-comment-duplicate-${suffix}`,
        }),
      );
      expect(duplicate.exit).toBe(0);
    }
    const failed = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 1, commentCount: 4 }),
    );
    expect(failed.exit).toBe(1);
    expect(failed.stdout).toBe("");
    const failure = parseJson(failed.stderr) as {
      error?: {
        code?: unknown;
        details?: { failures?: unknown };
      };
    };
    expect(failure.error?.code).toBe("VERIFY_FAILED");
    expect(failure.error?.details?.failures).toEqual([
      "duplicate comment bodies",
    ]);
  });
});

test("verify ignores comment-looking lines in the issue body", async () => {
  await withFixture("body-comments", async (fixture) => {
    const issue = await claimedIssue(
      fixture.server,
      [
        "issue body text",
        "- [member] fake timestamp: injected",
        "- [unknown] copied 2026-01-01: detail",
      ].join("\n"),
    );
    const empty = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 0, commentCount: 0 }),
    );
    expect(empty.exit).toBe(0);
    expect(empty.stderr).toBe("");
    expect(parseJson(empty.stdout)).toMatchObject({
      ok: true,
      revision: 0,
      commentCount: 0,
    });
    resultOf<unknown>(
      await command(fixture.server, "issue_comment", {
        id: issue.id,
        body: "real comment",
        intent_id: "fh-comment-real-body-check",
      }),
    );
    const passed = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 0, commentCount: 1 }),
    );
    expect(passed.exit).toBe(0);
    expect(passed.stderr).toBe("");
    expect(parseJson(passed.stdout)).toMatchObject({
      ok: true,
      revision: 0,
      commentCount: 1,
    });
  });
});

test("a read-only journal error preserves its code without an absolute path", async () => {
  await withFixture("read-only-journal", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const journalDir = join(fixture.journalDir, "read only [journal]");
    mkdirSync(journalDir, { recursive: true, mode: 0o700 });
    const journalPath = join(journalDir, "journal.jsonl");
    writeFileSync(journalPath, "", { mode: 0o600 });
    chmodSync(journalPath, 0o400);
    try {
      const run = await runHop(
        hopArgs(
          fixture,
          "head-write",
          headInput(issue, "read-only"),
          journalDir,
        ),
      );
      expect(run.exit).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).not.toContain(journalPath);
      expect(run.stderr).not.toContain(journalDir);
      expect(run.stderr).toContain("journal.jsonl");
      const failure = objectValue(parseJson(run.stderr), "failure");
      const error = objectValue(failure.error, "failure error");
      expect(["EACCES", "EPERM"]).toContain(String(error.code));
      expect(String(error.message)).toContain("journal.jsonl");
    } finally {
      chmodSync(journalPath, 0o600);
    }
  });
});

test("verify reads the HEAD revision from structured state", async () => {
  await withFixture("head-fact", async (fixture) => {
    const issue = await claimedIssue(
      fixture.server,
      undefined,
      "Investigation - Issue HEAD: revision 7",
    );
    const written = await runHop(
      hopArgs(fixture, "head-write", headInput(issue, "head-fact-current")),
    );
    expect(written.exit).toBe(0);
    const passed = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 1, commentCount: 0 }),
    );
    expect(passed.exit).toBe(0);
    expect(passed.stderr).toBe("");
    expect(parseJson(passed.stdout)).toMatchObject({
      ok: true,
      revision: 1,
      commentCount: 0,
    });
  });
});

test("verify counts twenty-five comments exactly through structured state", async () => {
  await withFixture("comment-count", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    for (let index = 0; index < 25; index++)
      resultOf<unknown>(
        await command(fixture.server, "issue_comment", {
          id: issue.id,
          body: `counted-comment-${index}`,
          intent_id: `fh-comment-count-${index}`,
        }),
      );
    const passed = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 0, commentCount: 25 }),
    );
    expect(passed.exit).toBe(0);
    expect(passed.stderr).toBe("");
    expect(parseJson(passed.stdout)).toMatchObject({
      ok: true,
      revision: 0,
      commentCount: 25,
    });
    expect(await commentBodies(fixture.server, issue.id)).toHaveLength(25);
  });
});

test("verify passes for exact state and fails when an expectation is off by one", async () => {
  await withFixture("verify", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = {
      head: headInput(issue, "verified-current"),
      comment: { id: issue.id, body: "verified-comment" },
    };
    const written = await runHop(hopArgs(fixture, "handoff", input));
    expect(written.exit).toBe(0);
    const passed = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 1, commentCount: 1 }),
    );
    expect(passed.exit).toBe(0);
    expect(passed.stderr).toBe("");
    expect(parseJson(passed.stdout)).toMatchObject({
      ok: true,
      revision: 1,
      commentCount: 1,
    });
    const failed = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 1, commentCount: 2 }),
    );
    expect(failed.exit).toBe(1);
    expect(failed.stdout).toBe("");
    const failure = parseJson(failed.stderr) as {
      error?: {
        code?: unknown;
        details?: { failures?: unknown };
      };
    };
    expect(failure.error?.code).toBe("VERIFY_FAILED");
    expect(failure.error?.details?.failures).toEqual(["comment count 1 != 2"]);
  });
});

function fileLinkProbe(): { ok: boolean; reason?: string } {
  const probe = mkdtempSync(join(tmpdir(), "forge-hop-link-probe-"));
  try {
    writeFileSync(join(probe, "target"), "x");
    symlinkSync(join(probe, "target"), join(probe, "link"), "file");
    return { ok: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return { ok: false, reason: "file symlink creation denied with EPERM" };
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const linkProbe = fileLinkProbe();
const linkTest = linkProbe.ok ? test : test.skip;

linkTest(
  linkProbe.ok
    ? "a symlinked journal leaf is refused without changing its target"
    : `a symlinked journal leaf is refused without changing its target (skipped: ${linkProbe.reason})`,
  async () => {
    await withFixture("journal-link", async (fixture) => {
      const issue = await claimedIssue(fixture.server);
      const target = join(fixture.stateDir, "journal-target");
      writeFileSync(target, "unchanged", { mode: 0o600 });
      symlinkSync(target, join(fixture.journalDir, "journal.jsonl"), "file");
      const run = await runHop(
        hopArgs(fixture, "head-write", headInput(issue, "linked")),
      );
      expect(run.exit).toBe(1);
      expect(run.stdout).toBe("");
      expect(readFileSync(target, "utf8")).toBe("unchanged");
      const failure = parseJson(run.stderr) as {
        error?: { code?: unknown };
      };
      expect(failure.error?.code).toBe("UNAVAILABLE");
    });
  },
);

test("attempt recording failure after a committed replay prints the receipt and reports the local failure", async () => {
  await withFixture("attempt-write-failure", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const input = headInput(issue, "attempt-persisted-current");
    const failed = await runHop(
      hopArgs(fixture, "head-write", input),
      "fail-outcome-append",
    );
    expect(failed.exit).toBe(1);
    const events = journalEvents(fixture.journalDir);
    expect(events).toHaveLength(1);
    const intentId = String(events[0]?.intent_id);
    mkdirSync(join(fixture.journalDir, "attempts.jsonl"), { mode: 0o700 });
    const replayed = await runHop(replayArgs(fixture, intentId));
    expect(replayed.exit, replayed.stderr).toBe(0);
    expect(replayed.stderr).toContain("attempts.jsonl");
    expect(replayed.stderr).not.toContain(fixture.journalDir);
    const result = objectValue(parseJson(replayed.stdout), "replay receipt");
    expect(result.revision).toBe(1);
    expect(await headRevision(fixture.server, issue.id)).toBe(1);
    expect(journalEvents(fixture.journalDir)).toHaveLength(2);
    expect(parseJson((await unreplied(fixture)).stdout)).toEqual([]);
  });
});

test("the journal directory falls back to FORGE_HOP_JOURNAL when --journal is absent", async () => {
  await withFixture("journal-env", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const oriented = await runHop(
      [
        "orient",
        "--server",
        fixture.server.url,
        "--session",
        "claude-code",
        "--input",
        JSON.stringify({ id: issue.id }),
      ],
      "none",
      fixture.journalDir,
    );
    expect(oriented.exit, oriented.stderr).toBe(0);
    const pack = objectValue(parseJson(oriented.stdout), "orient result");
    expect(pack.pack).toEqual(expect.any(String));
    const recovered = await runHop(["recover"], "none", fixture.journalDir);
    expect(recovered.exit, recovered.stderr).toBe(0);
    expect(parseJson(recovered.stdout)).toEqual([]);
    const missing = await runHop(["recover"]);
    expect(missing.exit).toBe(1);
    const failure = objectValue(parseJson(missing.stderr), "failure");
    const error = objectValue(failure.error, "failure error");
    expect(error.code).toBe("INPUT_INVALID");
    expect(String(error.message)).toContain("journal");
  });
});

test("server and session fall back to FORGE_HOP_SERVER and FORGE_HOP_SESSION when flags are absent", async () => {
  await withFixture("server-env", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    const oriented = await runHop(
      ["orient", "--input", JSON.stringify({ id: issue.id })],
      "none",
      fixture.journalDir,
      {
        FORGE_HOP_SERVER: fixture.server.url,
        FORGE_HOP_SESSION: "claude-code",
      },
    );
    expect(oriented.exit, oriented.stderr).toBe(0);
    const pack = objectValue(parseJson(oriented.stdout), "orient result");
    expect(pack.pack).toEqual(expect.any(String));
    const missing = await runHop(
      ["orient", "--input", JSON.stringify({ id: issue.id })],
      "none",
      fixture.journalDir,
    );
    expect(missing.exit).toBe(1);
    const failure = objectValue(parseJson(missing.stderr), "failure");
    const error = objectValue(failure.error, "failure error");
    expect(error.code).toBe("INPUT_INVALID");
  });
});
