import { expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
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
): Promise<HopRun> {
  const child = Bun.spawn([process.execPath, wrapper, ...args], {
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

async function headRevision(
  server: HandoffServer,
  id: string,
): Promise<number> {
  const match = /- Issue HEAD: revision (\d+)/.exec(
    await orientPack(server, id),
  );
  return match === null ? 0 : Number(match[1]);
}

async function commentBodies(
  server: HandoffServer,
  id: string,
): Promise<string[]> {
  return (await orientPack(server, id)).split("\n").flatMap((line) => {
    const match = /^- \[[^\]]+\] \S+ \S+: (.*)$/.exec(line);
    return match === null ? [] : [match[1]!];
  });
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
    expect(replayed.exit).toBe(0);
    expect(replayed.stderr).toBe("");
    expect(readFileSync(journalPath, "utf8")).not.toContain("broken-tail");
    const after = journalEvents(fixture.journalDir);
    expect(after).toHaveLength(2);
    expect(after[0]?.intent_id).toBe(events[0]?.intent_id);
    expect(after[1]?.intent_id).toBe(events[0]?.intent_id);
    expect(after[1]?.replied).toBe(true);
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
      comment: { id: issue.id, body: "status\nfirst detail" },
    };
    const written = await runHop(hopArgs(fixture, "handoff", input));
    expect(written.exit).toBe(0);
    const second = await runHop(
      hopArgs(fixture, "comment", {
        id: issue.id,
        body: "status\nsecond detail",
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
          body: "exact duplicate",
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

test("verify is incomplete when a comment body contains a comment-looking continuation", async () => {
  await withFixture("ambiguous-comment", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    resultOf<unknown>(
      await command(fixture.server, "issue_comment", {
        id: issue.id,
        body: "outer\n- [unknown] copied 2026-01-01: detail",
        intent_id: "fh-comment-ambiguous-line",
      }),
    );
    for (const commentCount of [1, 2]) {
      const checked = await runHop(
        verifyArgs(fixture, issue.id, { headRevision: 0, commentCount }),
      );
      expect(checked.exit).toBe(2);
      expect(checked.stdout).toBe("");
      const failure = objectValue(parseJson(checked.stderr), "failure");
      const error = objectValue(failure.error, "failure error");
      expect(failure.status).toBe("INCOMPLETE");
      expect(error.code).toBe("INCOMPLETE");
      expect(error.message).toBe(
        "orient comment boundaries are ambiguous; cloud/src/v3-orient.ts:217 renders comment bodies verbatim and cloud/src/v3-orient.ts:278 renders the issue body verbatim",
      );
    }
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

test("verify reads the HEAD revision only from the orient facts section", async () => {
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

test("verify is incomplete when the orient snapshot truncates comments at twenty", async () => {
  await withFixture("comment-cap", async (fixture) => {
    const issue = await claimedIssue(fixture.server);
    for (let index = 0; index < 20; index++)
      resultOf<unknown>(
        await command(fixture.server, "issue_comment", {
          id: issue.id,
          body: `cap-comment-${index}`,
          intent_id: `fh-comment-cap-${index}`,
        }),
      );
    const passed = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 0, commentCount: 20 }),
    );
    expect(passed.exit).toBe(0);
    expect(passed.stderr).toBe("");
    expect(parseJson(passed.stdout)).toMatchObject({
      ok: true,
      revision: 0,
      commentCount: 20,
    });
    resultOf<unknown>(
      await command(fixture.server, "issue_comment", {
        id: issue.id,
        body: "cap-comment-20",
        intent_id: "fh-comment-cap-20",
      }),
    );
    const incomplete = await runHop(
      verifyArgs(fixture, issue.id, { headRevision: 0, commentCount: 20 }),
    );
    expect(incomplete.exit).toBe(2);
    expect(incomplete.stdout).toBe("");
    const failure = parseJson(incomplete.stderr) as {
      status?: unknown;
      error?: {
        code?: unknown;
        message?: unknown;
        details?: { shown?: unknown; total?: unknown; source?: unknown };
      };
    };
    expect(failure.status).toBe("INCOMPLETE");
    expect(failure.error?.code).toBe("INCOMPLETE");
    expect(failure.error?.message).toBe(
      "orient snapshot reports 20 of 21 comments shown; cloud/src/v3-reads.ts:666 sets MCP_SHOW_COMMENTS at 20 comments",
    );
    expect(failure.error?.details).toMatchObject({
      shown: 20,
      total: 21,
      source: "cloud/src/v3-reads.ts:666",
    });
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
