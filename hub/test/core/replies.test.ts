import { expect, test } from "bun:test";
import { ChatWriteFailure } from "../../src/contract/chat.ts";
import { LIMITS, TOOL_INPUT_SCHEMAS } from "../../src/contract/mcp.ts";
import type { T3Change, T3Reader } from "../../src/contract/t3.ts";
import { createCoreContext } from "../../src/core/core.ts";
import { createHubCore } from "../../src/core/index.ts";
import { createT3Delivery, startT3Readers } from "../../src/core/replies.ts";
import { createHostReply } from "../../src/core/reply.ts";
import { createStop } from "../../src/core/stop.ts";
import { baseFixture, bellFor, front, thread } from "./base-fixture.ts";
import { refusal } from "./base-fakes.ts";
import { a, b, closeDb, openDb, p1, p2, seedHost, value } from "./fixture.ts";
import { host, slackA } from "./fakes.ts";

const timeout = 30_000;
const source = "fixture-t3";
const bell = bellFor(a.personId);

function event(
  sequence: number,
  type: string,
  payload: Record<string, unknown>,
  at = 1_700_001_000_000,
  threadId = front,
): T3Change {
  return {
    kind: "event",
    sequence,
    event: { type, threadId, payload, at },
  };
}

function item(
  sequence: number,
  runId: string,
  text: string,
  fields: Record<string, unknown> = {},
) {
  return event(sequence, "turn-item.updated", {
    id: "item-" + sequence,
    type: "assistant_message",
    threadId: front,
    runId,
    ordinal: sequence,
    status: "completed",
    streaming: false,
    text,
    ...fields,
  });
}

function terminal(sequence: number, id: string, status = "completed") {
  return event(sequence, "run.updated", { id, threadId: front, status });
}

async function setup(threadId = front) {
  const doorbell = { ...bell, frontThreadId: threadId };
  const f = await baseFixture({ bells: [bellFor(b.personId, "other-front")] });
  f.config.doorbells[0] = doorbell;
  seedHost(f.db);
  const binding = {
    host: "claude",
    hostSessionId: "stop-fixture",
    threadId,
  } as const;
  const { sessionId } = value(
    f.core.hookSession(host, { ...binding, source: "startup" }),
  );
  async function owe(text: string, chatThreadId = thread) {
    await f.emit(text, { chatThreadId });
    const items = f.read(sessionId).items.filter((item) => item.text === text);
    expect(items).toHaveLength(1);
    f.ack(
      sessionId,
      items.map((item) => item.itemId),
    );
  }
  const dms: [string, string][] = [];
  const chat = Object.assign(f.chat, {
    postDirect(userId: string, text: string) {
      dms.push([userId, text]);
      return Promise.resolve();
    },
  });
  const context = {
    ...f.context,
    chat,
    deps: { ...f.deps, config: { ...f.config, doorbells: [doorbell] } },
  };
  const reset = () => createT3Delivery(context, doorbell, source);
  const stop = createStop(context, createHostReply(context));
  return {
    ...f,
    context,
    dms,
    reset,
    owe,
    sessionId,
    stop: (text: string) => stop(host, { ...binding, text }),
    answered: () => f.col("reply_owed ORDER BY rowid", "answered"),
    states: () => f.col("t3_outbox ORDER BY rowid", "state"),
  };
}

function collect(
  delivery: ReturnType<typeof createT3Delivery>,
  ...events: T3Change[]
) {
  for (const change of events) delivery.accept(change);
}

test(
  "T3 hello binds the configured front thread within the caller's project",
  async () => {
    const f = await setup();
    const good = f.core.hello(f.caller(), {
      host: "codex",
      projectId: p1,
      threadId: front,
    });
    expect(good).toMatchObject({ ok: true, value: { bound: true } });
    const { sessionId } = value(good);
    expect(
      f.col("sessions WHERE session_id = ?", "thread_id", sessionId),
    ).toEqual([front]);
    for (const input of [
      { host: "codex", projectId: p1, threadId: "other-front" },
      { host: "codex", projectId: p2, threadId: front },
      { host: "codex", threadId: front },
      { host: "codex", projectId: p1, sessionId, threadId: "other-front" },
    ] as const) {
      expect(refusal(f.core.hello(f.caller(), input))).toMatchObject({
        code: "INPUT_INVALID",
        pointer: "/threadId",
        retry: "never",
      });
    }
    expect(
      refusal(
        f.core.hello(f.caller(b), {
          host: "codex",
          projectId: p1,
          threadId: front,
        }),
      ),
    ).toMatchObject({ pointer: "/threadId" });
    expect(TOOL_INPUT_SCHEMAS.hello.properties).toHaveProperty("threadId");
  },
  timeout,
);

test(
  "T3 final answer wins and duplicates, full replay and Stop share one post",
  async () => {
    const f = await setup();
    await f.owe("question");
    const first = f.reset();
    const events = [
      item(1, "run-a", "Final answer.", { phase: "final_answer" }),
      item(2, "run-a", "Commentary.", { phase: "commentary" }),
      terminal(3, "run-a"),
    ];
    collect(first, ...events, events[2]!, terminal(4, "run-a"));
    const release = Promise.withResolvers<void>();
    f.chat.nextWrite = { kind: "delay", until: release.promise };
    const sending = first.postPending();
    const competitor = first.postPending();
    const stop = f.stop("Stop duplicate.");
    release.resolve();
    expect(value(await stop)).toEqual({ result: "skipped" });
    await Promise.all([sending, competitor]);
    expect(f.posts()).toEqual([expect.stringContaining("Final answer.")]);
    const restarted = f.reset();
    restarted.recover();
    collect(restarted, ...events);
    await restarted.postPending();
    expect(f.posts()).toHaveLength(1);
    expect(f.states()).toEqual(["posted"]);
    expect(restarted.cursor()).toBe(4);
    expect(f.answered()).toEqual([1]);
  },
  timeout,
);

test(
  "T3 leaves a newer obligation untouched when Stop settles the original",
  async () => {
    const f = await setup();
    await f.owe("original question");
    const d = f.reset();
    collect(
      d,
      item(1, "earlier", "Transcript duplicate."),
      terminal(2, "earlier"),
    );
    expect(d.cursor()).toBe(2);
    expect(value(await f.stop("Stop answered first."))).toEqual({
      result: "posted",
    });
    await f.owe("newer question");
    await d.postPending();
    expect(f.posts()).toEqual([
      expect.stringContaining("Stop answered first."),
    ]);
    expect(f.answered()).toEqual([1, 0]);
  },
  timeout,
);

test.each([false, true])(
  "T3 settles only captured obligations when a newer question arrives (safe retry: %s)",
  async (retry) => {
    const f = await setup();
    const delivery = f.reset();
    await f.owe("original question");
    collect(
      delivery,
      item(1, "earlier", "Original answer."),
      terminal(2, "earlier"),
    );
    if (retry) {
      f.chat.nextWrite = { kind: "refused", retryAfterMs: 1000 };
      await delivery.postPending();
      expect(f.states()).toEqual(["pending"]);
      expect(f.answered()).toEqual([0]);
      expect(f.posts()).toEqual([]);
    }
    await f.owe("newer question");
    await delivery.postPending();
    expect(f.answered()).toEqual([1, 0]);

    collect(delivery, item(3, "later", "Newer answer."), terminal(4, "later"));
    await delivery.postPending();
    await delivery.postPending();
    expect(f.answered()).toEqual([1, 1]);
    expect(f.states()).toEqual(["posted", "posted"]);
    expect(f.posts()).toEqual([
      expect.stringContaining("Original answer."),
      expect.stringContaining("Newer answer."),
    ]);
  },
  timeout,
);

test(
  "T3 posts once for the retained live session after a newer registration",
  async () => {
    const f = await setup();
    await f.owe("original question");
    f.advance(1);
    const newer = f.unbound({ host: "codex", projectId: p1, threadId: front });
    await f.owe("follow-up while the binding is live");
    expect(f.read(newer.sessionId).items).toEqual([]);
    expect(f.col("conversations", "session_id")).toEqual([f.sessionId]);

    const delivery = f.reset();
    collect(
      delivery,
      item(1, "live", "Answer for the retained session."),
      terminal(2, "live"),
    );
    await delivery.postPending();
    await delivery.postPending();

    expect(f.posts()).toEqual([
      expect.stringContaining("Answer for the retained session."),
    ]);
    expect(f.states()).toEqual(["posted"]);
    expect(f.col("t3_outbox", "session_id")).toEqual([f.sessionId]);
    expect(f.answered()).toEqual([1, 1]);
  },
  timeout,
);

test(
  "T3 uses the newer bound session when routing rolls over one owed conversation",
  async () => {
    const f = await setup();
    await f.owe("old question");
    f.advance(LIMITS.liveSessionMs + 1);
    const current = f.unbound({
      host: "codex",
      projectId: p1,
      threadId: front,
    });
    await f.emit("question after rollover");
    expect(f.read(current.sessionId).items.map(({ text }) => text)).toEqual([
      "question after rollover",
    ]);
    expect(f.col("conversations", "session_id")).toEqual([current.sessionId]);
    expect(f.col("reply_owed ORDER BY rowid", "session_id")).toEqual([
      f.sessionId,
      current.sessionId,
    ]);

    const delivery = f.reset();
    collect(
      delivery,
      item(1, "rollover", "Answer after rollover."),
      terminal(2, "rollover"),
    );
    expect(f.states()).toEqual(["pending"]);
    expect(f.col("t3_outbox", "session_id")).toEqual([current.sessionId]);
    f.chat.nextWrite = { kind: "refused" };
    await delivery.postPending();
    expect(f.answered()).toEqual([0, 0]);
    await delivery.postPending();
    expect(f.posts()).toEqual([
      expect.stringContaining("Answer after rollover."),
    ]);
    expect(f.answered()).toEqual([0, 1]);
  },
  timeout,
);

test(
  "T3 replay cannot attach a historical answer to a newer chat delivery",
  async () => {
    const f = await setup();
    await f.owe("new question");
    const reader = f.reset();
    reader.accept(item(1, "old-run", "Historical answer."));
    reader.accept(
      event(
        2,
        "run.updated",
        { id: "old-run", status: "completed" },
        1_699_999_000_000,
      ),
    );
    await reader.postPending();
    expect(reader.cursor()).toBe(2);
    expect(f.states()).toEqual(["no_origin"]);
    expect(f.answered()).toEqual([0]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test(
  "T3 restores its obligation after a permanent reply refusal",
  async () => {
    const f = await setup();
    await f.owe("question");
    const d = f.reset();
    collect(d, item(1, "answer", "Unsent."), terminal(2, "answer"));
    expect(d.cursor()).toBe(2);
    const context = { ...f.context, chat: undefined };
    const worker = createT3Delivery(context, bell, source);
    await worker.postPending();
    expect(f.states()).toEqual(["failed"]);
    expect(f.answered()).toEqual([0]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test(
  "T3 skips cancelled, failed, partial, async and streaming answers, and falls back by ordinal",
  async () => {
    const f = await setup();
    await f.owe("question");
    const d = f.reset();
    collect(
      d,
      item(1, "cancelled", "Cancelled answer."),
      terminal(2, "cancelled", "cancelled"),
      item(3, "failed", "Failed answer."),
      terminal(4, "failed", "failed"),
      item(5, "empty", "Still streaming.", { streaming: true }),
      item(6, "empty", "Partial answer.", { phase: "partial_answer" }),
      item(7, "empty", "Async answer.", { delivery: "async" }),
      terminal(8, "empty"),
      item(9, "answer", "Latest ordinal.", { ordinal: 7 }),
      item(10, "answer", "Earlier ordinal.", { ordinal: 1 }),
    );
    expect(d.cursor()).toBe(10);
    expect(f.posts()).toEqual([]);
    const restarted = f.reset();
    collect(restarted, terminal(11, "answer"));
    await restarted.postPending();
    expect(f.posts()).toEqual([expect.stringContaining("Latest ordinal.")]);
    collect(
      restarted,
      item(14, "no-origin", "No origin."),
      terminal(15, "no-origin"),
    );
    await restarted.postPending();
    expect(f.posts()).toHaveLength(1);
    expect(f.states()).toEqual([
      "no_text",
      "no_text",
      "no_text",
      "posted",
      "no_origin",
    ]);
  },
  timeout,
);

test(
  "T3 posts close runs in order with distinct delivered chat origins",
  async () => {
    const f = await setup();
    const d = f.reset();
    await f.owe("first question");
    collect(d, item(1, "first", "First answer."), terminal(2, "first"));
    await d.postPending();
    await f.owe("second question", "slack:C00000001:11.000002");
    collect(d, item(3, "second", "Second answer."), terminal(4, "second"));
    await d.postPending();
    expect(f.posts()).toEqual([
      expect.stringContaining("First answer."),
      expect.stringContaining("Second answer."),
    ]);
    expect(f.writes("postText").map(({ args }) => args[0])).toEqual([
      { kind: "thread", chatThreadId: thread },
      { kind: "thread", chatThreadId: "slack:C00000001:11.000002" },
    ]);
  },
  timeout,
);

test(
  "T3 cursor and terminal outbox roll back together, then recover before posting",
  async () => {
    const f = await setup();
    await f.owe("question");
    const d = f.reset();
    d.accept(item(1, "answer", "Recovered answer."));
    expect(d.cursor()).toBe(1);
    f.db.exec(`CREATE TRIGGER refuse_cursor BEFORE UPDATE ON t3_cursor
    BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
    expect(() => d.accept(terminal(2, "answer"))).toThrow("fixture rollback");
    expect(d.cursor()).toBe(1);
    expect(f.states()).toEqual([]);
    expect(f.answered()).toEqual([0]);
    f.db.exec("DROP TRIGGER refuse_cursor");
    const restarted = f.reset();
    restarted.accept(terminal(2, "answer"));
    expect(restarted.cursor()).toBe(2);
    expect(f.states()).toEqual(["pending"]);
    const worker = f.reset();
    worker.recover();
    await worker.postPending();
    expect(f.posts()).toEqual([expect.stringContaining("Recovered answer.")]);
    expect(f.states()).toEqual(["posted"]);
  },
  timeout,
);

for (const fault of ["safe", "unknown", "crash", "ambiguous origin"] as const) {
  test(
    "T3 settles " + fault + " without duplicating an answer",
    async () => {
      const f = await setup();
      await f.owe("question");
      if (fault === "ambiguous origin")
        await f.owe("second question", "slack:C00000001:11.000002");
      const d = f.reset();
      collect(
        d,
        item(1, "run-reconcile", "Review the answer."),
        terminal(2, "run-reconcile"),
      );
      expect(d.cursor()).toBe(2);
      if (fault === "crash") {
        f.db.exec(
          "UPDATE t3_outbox SET state = 'posting'; UPDATE reply_owed SET answered = 1",
        );
      } else {
        if (fault === "safe")
          f.chat.nextWrite = { kind: "refused", retryAfterMs: 1000 };
        if (fault === "unknown") f.chat.nextWrite = { kind: "unknown" };
        await d.postPending();
        if (fault === "safe") {
          expect(f.states()).toEqual(["pending"]);
          expect(f.answered()).toEqual([0]);
        }
      }
      const restart = f.reset();
      restart.recover();
      await restart.postPending();
      await restart.postPending();
      const counts = { safe: 1, unknown: 1, crash: 0, "ambiguous origin": 0 };
      expect(f.posts()).toHaveLength(counts[fault]);
      if (fault === "safe") {
        expect(f.states()).toEqual(["posted"]);
      } else {
        expect(f.states()).toEqual([
          fault === "ambiguous origin" ? "ambiguous_origin" : "ambiguous",
        ]);
        expect(f.answered()).toEqual(
          fault === "ambiguous origin"
            ? [0, 0]
            : fault === "unknown"
              ? [0]
              : [1],
        );
      }
    },
    timeout,
  );
}

test(
  "F04 T3 refusal and retry settle only the captured question",
  async () => {
    const f = await setup();
    await f.owe("original question");
    const delivery = f.reset();
    collect(
      delivery,
      item(1, "exact-run", "Original answer."),
      terminal(2, "exact-run"),
    );
    await f.owe("later question");
    const post = f.chat.postText.bind(f.chat);
    const writes: unknown[] = [];
    f.chat.postText = (...args) => {
      writes.push({
        owed: f.answered(),
        outbox: f.states(),
        intents: f.rows("reply_intents ORDER BY rowid", "phase, items"),
      });
      return post(...args);
    };
    const [original] = f.col("reply_owed ORDER BY rowid", "item_id");
    const items = JSON.stringify([original]);
    f.chat.nextWrite = { kind: "refused" };
    await delivery.postPending();
    expect(f.answered()).toEqual([0, 0]);
    expect(f.states()).toEqual(["pending"]);
    await delivery.postPending();
    expect(f.answered()).toEqual([1, 0]);
    expect(f.states()).toEqual(["posted"]);
    expect(f.posts()).toEqual([expect.stringContaining("Original answer.")]);
    expect(writes).toEqual([
      {
        owed: [1, 0],
        outbox: ["posting"],
        intents: [{ phase: "sending", items }],
      },
      {
        owed: [1, 0],
        outbox: ["posting"],
        intents: [
          { phase: "refused", items },
          { phase: "sending", items },
        ],
      },
    ]);
  },
  timeout,
);

test(
  "F04 startup settles a durable refusal even after the intent became unknown",
  async () => {
    const f = await setup();
    await f.owe("original question");
    const delivery = f.reset();
    collect(
      delivery,
      item(1, "refused-journal", "Refused answer."),
      terminal(2, "refused-journal"),
    );
    await f.owe("later question");
    f.db
      .exec(`CREATE TRIGGER fail_refusal BEFORE UPDATE OF phase ON reply_intents
      WHEN NEW.phase='refused' BEGIN SELECT RAISE(ABORT,'cannot save intent refusal'); END`);
    f.chat.nextWrite = { kind: "refused" };
    await delivery.postPending();
    expect(f.col("reply_intents", "phase")).toEqual(["unknown"]);
    expect(f.states()).toEqual(["ambiguous"]);
    expect(
      f.rows(
        "meta WHERE key GLOB 'agent-post:*'",
        "json_extract(value,'$.phase') AS phase",
      ),
    ).toEqual([{ phase: "refused" }]);
    f.db.exec("DROP TRIGGER fail_refusal");
    closeDb(f.db);
    const db = openDb(f.path);
    const core = createHubCore({ ...f.context.deps, db, chat: f.chat });
    try {
      await core.start();
      expect(db.prepare("SELECT phase,items FROM reply_intents").all()).toEqual(
        [
          {
            phase: "refused",
            items: JSON.stringify([
              db.prepare("SELECT item_id FROM reply_owed ORDER BY rowid").get()
                ?.item_id,
            ]),
          },
        ],
      );
      expect(db.prepare("SELECT state FROM t3_outbox").get()).toEqual({
        state: "pending",
      });
      expect(
        db.prepare("SELECT answered FROM reply_owed ORDER BY rowid").all(),
      ).toEqual([{ answered: 0 }, { answered: 0 }]);
      expect(
        db
          .prepare("SELECT value FROM meta WHERE key GLOB 'agent-post:*'")
          .all(),
      ).toEqual([]);
      expect(f.posts()).toEqual([]);
    } finally {
      await core.close();
    }
  },
  timeout,
);

test(
  "T3 holds secret-shaped text before storage or posting",
  async () => {
    const f = await setup();
    await f.owe("question");
    const d = f.reset();
    const secret = "xoxb-" + "0".repeat(32);
    const text = "Private answer " + secret;
    collect(d, item(1, "secret-answer", text), terminal(2, "secret-answer"));
    expect(d.cursor()).toBe(2);
    f.chat.nextWrite = { kind: "unknown" };
    await d.postPending();
    expect(f.posts()).toEqual([
      expect.stringContaining("looked like it contained a secret"),
    ]);
    const traces = JSON.stringify([
      f.rows("t3_candidates"),
      f.rows("t3_outbox"),
      f.chat.calls,
      f.logged,
    ]);
    expect(traces).not.toContain(secret);
    expect(traces).not.toContain("Private answer");
  },
  timeout,
);

test(
  "T3 stops on a snapshot without advancing past unavailable replay",
  async () => {
    const f = await setup();
    await f.owe("question");
    const delivery = f.reset();
    delivery.accept(item(1, "old-run", "Cannot prove this answer."));
    delivery.accept({ kind: "snapshot", sequence: 20 });
    expect(delivery.paused()).toBe(true);
    expect(delivery.cursor()).toBe(1);
    expect(f.states()).toEqual([]);
    expect(f.answered()).toEqual([0]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test(
  "T3 stops on disconnect and resumes from the cursor at the next start",
  async () => {
    const f = await setup();
    await f.owe("question");
    const cursors: number[] = [];
    for (const receives of [
      [item(1, "answer", "Partial.", { streaming: true })],
      [item(5, "answer", "Replayed answer."), terminal(8, "answer")],
      [item(5, "answer", "Replayed answer."), terminal(8, "answer")],
    ]) {
      const finished = Promise.withResolvers<void>();
      const reader: T3Reader = {
        source,
        async subscribe(_thread, after, _signal, receive) {
          cursors.push(after);
          try {
            for (const event of receives) await receive(event);
          } finally {
            finished.resolve();
          }
        },
      };
      const close = startT3Readers(f.context, reader);
      try {
        expect(cursors.length).toBeGreaterThan(0);
        await finished.promise;
      } finally {
        await close();
      }
      expect(f.posts()).toHaveLength(cursors.length === 1 ? 0 : 1);
    }
    expect(cursors).toEqual([0, 1, 8]);
    expect(f.logged).toContainEqual(["t3_reader_started", undefined]);
    expect(f.posts()).toEqual([expect.stringContaining("Replayed answer.")]);
  },
  timeout,
);

test(
  "T3 associates a live run with its chat delivery when the hub clock is ahead",
  async () => {
    const f = await setup();
    const d = f.reset();
    d.accept({ kind: "synchronized" });
    await f.owe("current question");
    const at = f.now() - 2_000;
    collect(
      d,
      event(1, "run.updated", { id: "live-run", status: "running" }, at),
      event(
        2,
        "turn-item.updated",
        {
          id: "item-live",
          type: "assistant_message",
          runId: "live-run",
          status: "completed",
          streaming: false,
          text: "Current answer.",
        },
        at + 500,
      ),
    );
    const resumed = f.reset();
    resumed.accept(
      event(
        3,
        "run.updated",
        { id: "live-run", status: "completed" },
        at + 1_000,
      ),
    );
    await resumed.postPending();
    expect(f.posts()).toEqual([expect.stringContaining("Current answer.")]);
    expect(f.states()).toEqual(["posted"]);
    expect(f.answered()).toEqual([1]);
  },
  timeout,
);

function gatedStop(f: ReplyFixture, outcome: "refused" | "confirmed") {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const post = f.chat.postText.bind(f.chat);
  f.chat.postText = async (...args) => {
    if (String(args[1]).includes("Answer from Stop.")) {
      entered.resolve();
      await release.promise;
      if (outcome === "refused")
        f.chat.nextWrite = { kind: "refused", retryAfterMs: 1_000 };
    }
    return post(...args);
  };
  return { entered, release, stop: f.stop("Answer from Stop.") };
}

test.each(["refused", "confirmed"] as const)(
  "T3 records a final result while Stop owns the claim (%s)",
  async (outcome) => {
    const f = await setup();
    await f.owe("question claimed by Stop");
    const { entered, release, stop } = gatedStop(f, outcome);
    const d = f.reset();
    let draining: Promise<void> | undefined;
    try {
      expect(
        await Promise.race([
          entered.promise.then(() => "entered"),
          stop.then(() => "settled"),
        ]),
      ).toBe("entered");
      expect(f.answered()).toEqual([1]);
      collect(
        d,
        item(1, "racing-run", "Answer from T3."),
        terminal(2, "racing-run"),
      );
      expect(d.cursor()).toBe(2);
      draining = d.postPending();
      expect(f.posts()).toEqual([]);
    } finally {
      release.resolve();
      await stop;
    }
    await draining;
    const result = await stop;
    if (outcome === "refused") expect(refusal(result).retry).toBe("safe");
    else expect(value(result)).toEqual({ result: "posted" });
    await d.postPending();
    await d.postPending();
    expect(f.posts()).toEqual([
      expect.stringContaining(
        outcome === "refused" ? "Answer from T3." : "Answer from Stop.",
      ),
    ]);
    expect(f.answered()).toEqual([1]);
  },
  timeout,
);

const startWithDelay: (
  context: Parameters<typeof startT3Readers>[0],
  reader: T3Reader,
  delay: (ms: number, signal: AbortSignal) => Promise<void>,
) => ReturnType<typeof startT3Readers> = startT3Readers;

test(
  "T3 reconnects with capped backoff from its cursor and alerts once after grace",
  async () => {
    const f = await setup();
    await f.owe("question");
    const cursors: number[] = [];
    const delays: number[] = [];
    const noticesDuringBackoff: number[] = [];
    const expectedDelays = [
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000,
      300_000, 300_000,
    ];
    const reader: T3Reader = {
      source,
      async subscribe(_thread, after, signal, receive) {
        cursors.push(after);
        if (cursors.length === 1)
          await receive(
            item(1, "reconnected", "Partial.", { streaming: true }),
          );
        if (cursors.length <= expectedDelays.length) return;
        await receive(item(2, "reconnected", "Reconnected answer."));
        await receive(terminal(3, "reconnected"));
        await receive({ kind: "synchronized" });
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    };
    const close = startWithDelay(f.context, reader, (ms) => {
      delays.push(ms);
      noticesDuringBackoff.push(f.dms.length);
      if (delays.length === 1) f.advance(119_999);
      if (delays.length === 2) f.advance(1);
      return Promise.resolve();
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.posts()).toEqual([
        expect.stringContaining("Reconnected answer."),
      ]);
      expect(cursors).toEqual([0, ...expectedDelays.map(() => 1)]);
      expect(delays).toEqual(expectedDelays);
      expect(noticesDuringBackoff).toEqual([
        0,
        0,
        ...expectedDelays.slice(2).map(() => 1),
      ]);
      expect(f.dms.map(([userId]) => userId)).toEqual([slackA]);
      expect(f.dms[0]?.[1]).toMatch(/disconnect/i);
      expect(f.states()).toEqual(["posted"]);
      expect(f.reset().cursor()).toBe(3);
    } finally {
      await close();
    }
  },
  timeout,
);

function replayIncidents(f: Awaited<ReturnType<typeof setup>>) {
  const table = f.col("sqlite_schema WHERE name='t3_incidents'", "name");
  return table.length
    ? f.rows("t3_incidents", "kind, requested_cursor, snapshot_sequence")
    : [];
}

test.each([5, 100])(
  "T3 persists replay unavailability and pauses delivery with snapshot sequence %s",
  async (sequence) => {
    const f = await setup();
    await f.owe("still owed after snapshot fallback");
    const saved = f.reset();
    collect(
      saved,
      item(3, "queued", "Do not post this while replay is unavailable."),
      terminal(7, "queued"),
      event(10, "thread.updated", {}),
    );
    expect(f.states()).toEqual(["pending"]);
    const cursors: number[] = [];
    const reader: T3Reader = {
      source,
      async subscribe(_thread, after, _signal, receive) {
        cursors.push(after);
        const snapshot = { kind: "snapshot", sequence } as const;
        for (const change of [
          snapshot,
          snapshot,
          { kind: "synchronized" } as const,
          item(101, "later", "Must stay paused."),
          terminal(102, "later"),
        ])
          await receive(change).catch(() => undefined);
      },
    };
    for (const _restart of [1, 2]) {
      const close = startT3Readers(f.context, reader);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        await close();
      }
    }
    expect(replayIncidents(f)).toEqual([
      {
        kind: "replay_unavailable",
        requested_cursor: 10,
        snapshot_sequence: sequence,
      },
    ]);
    await f.reset().postPending();
    expect(cursors).toEqual([10]);
    expect(f.reset().cursor()).toBe(10);
    expect(f.dms.map(([userId]) => userId)).toEqual([slackA]);
    expect(f.dms[0]?.[1]).toMatch(/replay unavailable/i);
    expect(f.answered()).toEqual([0]);
    expect(f.states()).toEqual(["pending"]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test(
  "T3 pauses on a snapshot without alerting when the thread owes no reply",
  async () => {
    const f = await setup();
    const d = f.reset();
    d.accept({ kind: "snapshot", sequence: 18 });
    await d.postPending();
    expect(d.paused()).toBe(true);
    expect(d.cursor()).toBe(0);
    expect(replayIncidents(f)).toEqual([
      {
        kind: "replay_unavailable",
        requested_cursor: 0,
        snapshot_sequence: 18,
      },
    ]);
    expect(f.dms).toEqual([]);
  },
  timeout,
);

test(
  "T3 accepts sparse, increasing sequences and ignores synchronization and old events",
  async () => {
    const f = await setup();
    await f.owe("question");
    f.reset().accept(event(10, "thread.updated", {}));
    const resumed = f.reset();
    resumed.accept({ kind: "synchronized" });
    await resumed.postPending();
    expect(resumed.cursor()).toBe(10);
    expect(f.answered()).toEqual([0]);
    expect(f.posts()).toEqual([]);
    expect(replayIncidents(f)).toEqual([]);
    collect(
      resumed,
      item(8, "old", "Duplicate before the saved cursor."),
      terminal(10, "old"),
      item(20, "resumed", "Replayed answer."),
      event(35, "thread.updated", {}),
      terminal(50, "resumed"),
    );
    await resumed.postPending();
    expect(resumed.cursor()).toBe(50);
    expect(f.states()).toEqual(["posted"]);
    expect(f.posts()).toEqual([expect.stringContaining("Replayed answer.")]);
    expect(replayIncidents(f)).toEqual([]);
    expect(f.dms).toEqual([]);
  },
  timeout,
);

test.each(["unknown", "ambiguous origin"] as const)(
  "T3 asks the Slack owner to reconcile each ambiguous answer once (%s)",
  async (outcome) => {
    const f = await setup();
    await f.owe("question");
    if (outcome === "ambiguous origin")
      await f.owe("other question", "slack:C00000001:10.000002");
    const d = f.reset();
    const preview = "preview-" + "a".repeat(192);
    const tail = " beyond the preview";
    collect(
      d,
      item(1, "run-review", preview + tail),
      terminal(2, "run-review"),
    );
    if (outcome === "unknown") f.chat.nextWrite = { kind: "unknown" };
    await d.postPending();
    await d.postPending();
    const restarted = f.reset();
    restarted.recover();
    await restarted.postPending();
    expect(f.dms.map(([recipient]) => recipient)).toEqual([slackA]);
    const notice = f.dms[0]?.[1];
    expect(notice).toContain("https://app.slack.com/archives/C00000001/p");
    expect(notice).toContain("run-review");
    expect(notice).toContain(preview);
    expect(notice).not.toContain(tail);
    expect(f.states()).toEqual([
      outcome === "unknown" ? "ambiguous" : "ambiguous_origin",
    ]);
    expect(f.posts()).toHaveLength(outcome === "unknown" ? 1 : 0);
  },
  timeout,
);
test(
  "T3 keeps the recorded outbox and cursor when an owner DM fails",
  async () => {
    const f = await setup();
    await f.owe("question");
    const unavailable: [string, string][] = [];
    f.context.chat.postDirect = (userId, text) => {
      unavailable.push([userId, text]);
      return Promise.reject(new Error("Fixture DM unavailable"));
    };
    const d = f.reset();
    collect(
      d,
      item(1, "unknown-post", "Answer to reconcile."),
      terminal(2, "unknown-post"),
    );
    const before = d.cursor();
    f.chat.nextWrite = { kind: "unknown" };
    await d.postPending();
    expect(unavailable.map(([userId]) => userId)).toEqual([slackA]);
    expect(d.cursor()).toBe(before);
    expect(f.states()).toEqual(["ambiguous"]);
    expect(f.answered()).toEqual([0]);
    expect(f.col("reply_intents", "phase")).toEqual(["unknown"]);
    expect(f.posts()).toHaveLength(1);
  },
  timeout,
);

type ReplyFixture = Awaited<ReturnType<typeof setup>>;

function reopenDelivery(f: ReplyFixture) {
  closeDb(f.db);
  const db = openDb(f.path);
  const context = createCoreContext({ ...f.context.deps, db });
  return { db, delivery: createT3Delivery(context, bell, source) };
}

async function readerSession(
  f: ReplyFixture,
  reader: T3Reader,
  delay?: Parameters<typeof startT3Readers>[2],
) {
  const close = startT3Readers(f.context, reader, delay);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    await close();
  }
}

test.each(["JWT", "bound thread"] as const)(
  "T3 redacts the %s before taking the 200-character reconciliation preview",
  async (form) => {
    const threadId = "00000000-0000-4000-8000-000000000013";
    const f = await setup(threadId);
    await f.owe("question");
    await f.owe("other question", "slack:C00000001:10.000002");
    const encoded = (value: object) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const syntheticJwt = [
      encoded({ alg: "HS256" }),
      encoded({ sub: "fixture" }),
      "a".repeat(32),
    ].join(".");
    const sensitive = form === "JWT" ? syntheticJwt : threadId;
    const d = f.reset();
    collect(
      d,
      event(
        1,
        "turn-item.updated",
        {
          id: "item-review-private",
          type: "assistant_message",
          runId: "run-review-private",
          status: "completed",
          streaming: false,
          text: "Excerpt " + "a".repeat(171) + " " + sensitive + " safe ending",
        },
        undefined,
        threadId,
      ),
      event(
        2,
        "run.updated",
        { id: "run-review-private", status: "completed" },
        undefined,
        threadId,
      ),
    );
    await d.postPending();
    expect(f.states()).toEqual(["ambiguous_origin"]);
    expect(f.dms.map(([userId]) => userId)).toEqual([slackA]);
    const notice = f.dms[0]?.[1] ?? "";
    expect(notice.includes(sensitive.slice(0, 20))).toBe(false);
    expect(notice).toContain("Run run-review-private");
    expect(notice).toContain("https://app.slack.com/archives/C00000001/p");
    expect((notice.split("\n").at(-1) ?? "").length).toBeLessThanOrEqual(200);
  },
  timeout,
);

test(
  "T3 snapshot must durably pause without any cursor write, including after reopening",
  async () => {
    const f = await setup();
    await f.owe("question still owed after reopening");
    const d = f.reset();
    collect(
      d,
      item(4, "queued", "A saved but currently blocked answer."),
      terminal(10, "queued"),
    );
    d.beginReplay();
    const snapshot = { kind: "snapshot", sequence: 42 } as const;
    f.db
      .exec(`CREATE TRIGGER no_snapshot_cursor_insert BEFORE INSERT ON t3_cursor
      BEGIN SELECT RAISE(ABORT, 'unexpected cursor insert'); END;
      CREATE TRIGGER no_snapshot_cursor_update BEFORE UPDATE ON t3_cursor
      BEGIN SELECT RAISE(ABORT, 'unexpected cursor update'); END;
      CREATE TRIGGER reject_replay_incident BEFORE INSERT ON t3_incidents
      WHEN NEW.kind='replay_unavailable' BEGIN SELECT RAISE(ABORT, 'fixture incident refusal'); END;`);
    expect(() => d.accept(snapshot)).toThrow("fixture incident refusal");
    expect(d.paused()).toBe(false);
    expect(d.cursor()).toBe(10);
    expect(f.answered()).toEqual([0]);
    expect(f.dms).toEqual([]);
    f.db.exec("DROP TRIGGER reject_replay_incident");
    d.accept(snapshot);

    const { db, delivery } = reopenDelivery(f);
    expect(delivery.paused()).toBe(true);
    expect(delivery.cursor()).toBe(10);
    expect(
      db
        .prepare(
          "SELECT kind, requested_cursor, snapshot_sequence FROM t3_incidents",
        )
        .all(),
    ).toEqual([
      {
        kind: "replay_unavailable",
        requested_cursor: 10,
        snapshot_sequence: 42,
      },
    ]);
    delivery.accept(event(50, "thread.updated", {}));
    await delivery.postPending();
    expect(delivery.cursor()).toBe(10);
    expect(db.prepare("SELECT answered FROM reply_owed").all()).toEqual([
      { answered: 0 },
    ]);
    expect(db.prepare("SELECT state FROM t3_outbox").all()).toEqual([
      { state: "pending" },
    ]);
    expect(f.dms.map(([userId]) => userId)).toEqual([slackA]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test.each(["refused", "unknown"] as const)(
  "T3 retries only definitively refused reconciliation DMs across DB reopen (%s)",
  async (effect) => {
    const f = await setup();
    await f.owe("question");
    await f.owe("other question", "slack:C00000001:10.000002");
    const send = f.context.chat.postDirect.bind(f.context.chat);
    let attempts = 0;
    f.context.chat.postDirect = (userId, text) => {
      if (++attempts === 1)
        return Promise.reject(new ChatWriteFailure(effect, 1_000));
      return send(userId, text);
    };
    const d = f.reset();
    collect(
      d,
      item(1, "dm-retry", "Check this answer."),
      terminal(2, "dm-retry"),
    );
    await d.postPending();
    expect(attempts).toBe(1);
    expect(f.dms).toEqual([]);

    const { delivery } = reopenDelivery(f);
    f.advance(999);
    await delivery.postPending();
    expect(attempts).toBe(1);
    f.advance(1);
    await delivery.postPending();
    await delivery.postPending();
    expect(f.dms.map(([userId]) => userId)).toEqual(
      effect === "refused" ? [slackA] : [],
    );
    expect(attempts).toBe(effect === "refused" ? 2 : 1);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test(
  "T3 retries a refused incident DM on restart after Slack's delay",
  async () => {
    const f = await setup();
    const send = f.context.chat.postDirect.bind(f.context.chat);
    let attempts = 0;
    f.context.chat.postDirect = (userId, text) => {
      if (++attempts === 1)
        return Promise.reject(new ChatWriteFailure("refused", 1_000));
      return send(userId, text);
    };
    const reader: T3Reader = {
      source,
      subscribe: () => Promise.resolve("auth"),
    };
    await readerSession(f, reader);
    f.advance(999);
    await readerSession(f, reader);
    expect(attempts).toBe(1);
    f.advance(1);
    await readerSession(f, reader);
    await readerSession(f, reader);
    expect(f.dms.map(([userId]) => userId)).toEqual([slackA]);
    expect(attempts).toBe(2);
  },
  timeout,
);

test.each(["posting", "ambiguous_origin"] as const)(
  "T3 reconciles a recovered %s row even when the first subscription fails auth",
  async (state) => {
    const f = await setup();
    await f.owe("question");
    if (state === "ambiguous_origin")
      await f.owe("other question", "slack:C00000001:10.000002");
    const d = f.reset();
    collect(
      d,
      item(1, "recover-before-auth", "Check this answer."),
      terminal(2, "recover-before-auth"),
    );
    if (state === "posting")
      f.db.exec(
        "UPDATE reply_owed SET answered=1; UPDATE t3_outbox SET state='posting';",
      );
    const reader: T3Reader = {
      source,
      subscribe: () => Promise.resolve("auth"),
    };
    await readerSession(f, reader);
    await readerSession(f, reader);
    const body = f.dms.map(([, text]) => text);
    expect(
      body.filter((text) => text.includes("Run recover-before-auth")),
    ).toHaveLength(1);
    expect(body.filter((text) => /authenticate/i.test(text))).toHaveLength(1);
    expect(f.dms.map(([userId]) => userId)).toEqual([slackA, slackA]);
    expect(f.posts()).toEqual([]);
    expect(f.states()).toEqual([state === "posting" ? "ambiguous" : state]);
  },
  timeout,
);

test(
  "T3 alerts for a second disconnect after synchronization resolves the first outage",
  async () => {
    const f = await setup();
    let attempts = 0;
    const reader: T3Reader = {
      source,
      async subscribe(_thread, _cursor, signal, receive) {
        attempts++;
        if (attempts === 3) await receive({ kind: "synchronized" });
        if (attempts < 5) return "disconnect";
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
    };
    await readerSession(f, reader, () => {
      f.advance(120_000);
      return Promise.resolve();
    });
    expect(attempts).toBe(5);
    expect(f.dms.map(([userId]) => userId)).toEqual([slackA, slackA]);
    for (const [, notice] of f.dms) expect(notice).toMatch(/disconnect/i);
  },
  timeout,
);

test(
  "T3 sends one disconnect alert when the same open outage spans a restart",
  async () => {
    const f = await setup();
    for (const _startup of [1, 2]) {
      let attempts = 0;
      const reader: T3Reader = {
        source,
        async subscribe(_thread, _cursor, signal) {
          if (++attempts < 3) return "disconnect";
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
        },
      };
      await readerSession(f, reader, () => {
        f.advance(120_000);
        return Promise.resolve();
      });
      expect(attempts).toBe(3);
      expect(f.dms.map(([userId]) => userId)).toEqual([slackA]);
      expect(f.dms[0]?.[1]).toMatch(/disconnect/i);
    }
  },
  timeout,
);

const startWithNoticeScheduler: (
  context: ReplyFixture["context"],
  reader: T3Reader,
  delay: Parameters<typeof startT3Readers>[2],
  schedule: (tick: () => Promise<void>) => () => void,
) => ReturnType<typeof startT3Readers> = startT3Readers;

test.each(["auth", "snapshot", "startup reconciliation"] as const)(
  "T3 retries a refused %s notice after the reader stops in the running Hub",
  async (scenario) => {
    const f = await setup();
    if (scenario !== "auth") await f.owe("still awaiting the answer");
    if (scenario === "startup reconciliation") {
      await f.owe("second question", "slack:C00000001:10.000002");
      collect(
        f.reset(),
        item(1, "retry-while-stopped", "Check this reply."),
        terminal(2, "retry-while-stopped"),
      );
    }
    const matches =
      scenario === "auth"
        ? /authenticate/i
        : scenario === "snapshot"
          ? /replay unavailable/i
          : /Run retry-while-stopped/;
    const send = f.context.chat.postDirect.bind(f.context.chat);
    let attempts = 0;
    f.context.chat.postDirect = (userId, text) => {
      if (matches.test(text) && ++attempts === 1)
        return Promise.reject(new ChatWriteFailure("refused", 1_000));
      return send(userId, text);
    };
    let subscriptions = 0;
    const reader: T3Reader = {
      source,
      async subscribe(_thread, _after, _signal, receive) {
        subscriptions++;
        if (scenario !== "snapshot") return "auth";
        await receive({ kind: "snapshot", sequence: 40 });
      },
    };
    const scheduler: { tick?: () => Promise<void> } = {};
    const close = startWithNoticeScheduler(
      f.context,
      reader,
      undefined,
      (tick) => {
        scheduler.tick = tick;
        return () => {
          delete scheduler.tick;
        };
      },
    );
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(subscriptions).toBe(1);
      expect(attempts).toBe(1);
      expect(f.dms.filter(([, text]) => matches.test(text))).toEqual([]);
      const controls = ["pending", "sending", "sent", "unknown"];
      const insert = f.db.prepare(`INSERT INTO t3_outbox
        (source_instance,thread_id,run_id,destination,text,state,notice_state)
        VALUES (?,?,?,'','Control notice','ambiguous',?)`);
      for (const state of controls)
        insert.run(
          JSON.stringify([source, bell.personId, bell.projectId]),
          front,
          "control-" + state,
          state,
        );

      f.advance(999);
      await scheduler.tick?.();
      expect(attempts).toBe(1);
      f.advance(1);
      await scheduler.tick?.();
      await scheduler.tick?.();
      expect(
        f.dms.filter(([, text]) => matches.test(text)).map(([id]) => id),
      ).toEqual([slackA]);
      expect(f.dms.some(([, text]) => text.includes("Run control-"))).toBe(
        false,
      );
      expect(
        f.col(
          "t3_outbox WHERE run_id GLOB 'control-*' ORDER BY rowid",
          "notice_state",
        ),
      ).toEqual(controls);
      expect(attempts).toBe(2);
      expect(subscriptions).toBe(1);
      expect(f.posts()).toEqual([]);
    } finally {
      await close();
    }
    expect(scheduler.tick).toBeUndefined();
  },
  timeout,
);

test.each(["refused", "confirmed"] as const)(
  "T3 checks for owed work after a snapshot interrupts a drain waiting on Stop (%s)",
  async (outcome) => {
    const f = await setup();
    await f.owe("question claimed by Stop");
    const { entered, release, stop } = gatedStop(f, outcome);
    let close: (() => Promise<void>) | undefined;
    try {
      expect(
        await Promise.race([
          entered.promise.then(() => "entered"),
          stop.then(() => "settled"),
        ]),
      ).toBe("entered");
      close = startT3Readers(f.context, {
        source,
        async subscribe(_thread, _after, _signal, receive) {
          await receive(item(1, "snapshot-race", "Answer from T3."));
          await Promise.all([
            receive(terminal(2, "snapshot-race")),
            receive({ kind: "snapshot", sequence: 90 }),
          ]);
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.reset().paused()).toBe(true);
      expect(f.states()).toEqual(["pending"]);
      expect(f.dms).toEqual([]);
      release.resolve();
      const result = await stop;
      if (outcome === "refused") expect(refusal(result).retry).toBe("safe");
      else expect(value(result)).toEqual({ result: "posted" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.dms.map(([userId]) => userId)).toEqual(
        outcome === "refused" ? [slackA] : [],
      );
      if (outcome === "refused")
        expect(f.dms[0]?.[1]).toMatch(/replay unavailable/i);
      expect(f.answered()).toEqual([outcome === "refused" ? 0 : 1]);
      expect(f.states()).toEqual(["pending"]);
      expect(f.reset().cursor()).toBe(2);
      expect(f.posts()).toHaveLength(outcome === "refused" ? 0 : 1);
    } finally {
      release.resolve();
      await stop;
      await close?.();
    }
  },
  timeout,
);

test.each([true, false])(
  "T3 restores only an existing disconnect deadline before a subscription that never synchronizes (%s)",
  async (existing) => {
    const f = await setup();
    if (existing) f.reset().notices.open("disconnect");
    f.advance(120_000);
    let subscriptions = 0;
    const close = startT3Readers(f.context, {
      source,
      subscribe(_thread, _after, signal) {
        subscriptions++;
        return new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
    });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(subscriptions).toBe(1);
      expect(f.dms.map(([userId]) => userId)).toEqual(existing ? [slackA] : []);
      if (existing) expect(f.dms[0]?.[1]).toMatch(/disconnect/i);
      expect(f.col("t3_incidents", "kind")).toEqual(
        existing ? ["disconnect"] : [],
      );
    } finally {
      await close();
    }
  },
  timeout,
);
