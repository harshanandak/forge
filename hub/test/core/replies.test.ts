import { expect, test } from "bun:test";
import { TOOL_INPUT_SCHEMAS } from "../../src/contract/mcp.ts";
import type { T3Change, T3Fault, T3Reader } from "../../src/contract/t3.ts";
import { createT3Delivery, startT3Readers } from "../../src/core/replies.ts";
import { createHostReply } from "../../src/core/reply.ts";
import { createStop } from "../../src/core/stop.ts";
import { baseFixture, bellFor, front, thread } from "./base-fixture.ts";
import { refusal } from "./base-fakes.ts";
import { a, b, p1, p2, seedHost, value } from "./fixture.ts";
import { host } from "./fakes.ts";

const timeout = 30_000;
const source = "fixture-t3";
const bell = bellFor(a.personId);

function event(
  sequence: number,
  type: string,
  payload: Record<string, unknown>,
): T3Change {
  return { kind: "event", sequence, event: { type, threadId: front, payload } };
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

async function setup() {
  const f = await baseFixture({ bells: [bellFor(b.personId, "other-front")] });
  seedHost(f.db);
  const binding = {
    host: "claude",
    hostSessionId: "stop-fixture",
    threadId: front,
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
    postDirect: (id: string, text: string) => {
      dms.push([id, text]);
      return Promise.resolve();
    },
  });
  const context = {
    ...f.context,
    chat,
    deps: { ...f.deps, config: { ...f.config, doorbells: [bell] } },
  };
  const reset = () => createT3Delivery(context, bell, source);
  const stop = createStop(context, createHostReply(context));
  return {
    ...f,
    context,
    reset,
    owe,
    dms,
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
        expect(f.dms).toEqual([]);
      } else {
        expect(f.states()).toEqual([
          fault === "ambiguous origin" ? "ambiguous_origin" : "ambiguous",
        ]);
        expect(f.dms).toEqual([
          ["U00000001", expect.stringContaining("run-reconcile")],
        ]);
        expect(f.dms[0]?.[1]).toContain("Review the answer.");
        expect(f.dms[0]?.[1]).toContain(
          "https://app.slack.com/archives/C00000001/p",
        );
        expect(f.answered()).toEqual(
          fault === "ambiguous origin" ? [0, 0] : [1],
        );
      }
    },
    timeout,
  );
}

test(
  "T3 holds secret-shaped text before storage, posting or reconciliation",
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
    expect(f.dms).toHaveLength(1);
    const traces = JSON.stringify([
      f.rows("t3_outbox"),
      f.chat.calls,
      f.dms,
      f.logged,
    ]);
    expect(traces).not.toContain(secret);
    expect(traces).not.toContain("Private answer");
  },
  timeout,
);

test(
  "T3 snapshot records a retention gap before advancing and preserves owed work",
  async () => {
    const f = await setup();
    await f.owe("question");
    const d = f.reset();
    d.accept(item(1, "old-run", "Cannot prove this answer."));
    expect(d.cursor()).toBe(1);
    f.db.exec(`CREATE TRIGGER refuse_gap BEFORE UPDATE ON t3_cursor
    BEGIN SELECT RAISE(ABORT, 'fixture gap rollback'); END`);
    expect(() => d.accept({ kind: "snapshot", sequence: 20 })).toThrow(
      "fixture gap rollback",
    );
    expect(d.cursor()).toBe(1);
    expect(f.states()).toEqual([]);
    f.db.exec("DROP TRIGGER refuse_gap");
    d.accept({ kind: "snapshot", sequence: 20 });
    d.accept({ kind: "snapshot", sequence: 20 });
    await d.postPending();
    expect(d.cursor()).toBe(20);
    expect(f.states()).toEqual(["gap"]);
    expect(f.rows("t3_outbox", "gap_from, gap_to")).toEqual([
      { gap_from: 2, gap_to: 20 },
    ]);
    expect(f.answered()).toEqual([0]);
    expect(f.dms).toEqual([["U00000001", expect.stringContaining("gap")]]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test(
  "T3 reconnects from the cursor after a partial run, with one DM after grace",
  async () => {
    const f = await setup();
    await f.owe("question");
    const cursors: number[] = [];
    const delays: number[] = [];
    const parked = Promise.withResolvers<void>();
    const reader: T3Reader = {
      source,
      async subscribe(_thread, after, signal, receive) {
        cursors.push(after);
        if (cursors.length === 1) {
          await receive(item(1, "answer", "Partial.", { streaming: true }));
          expect(f.posts()).toEqual([]);
          return "disconnect";
        }
        if (cursors.length < 4) return "disconnect";
        await receive(item(5, "answer", "Reconnected answer."));
        await receive(terminal(8, "answer"));
        await receive({ kind: "synchronized" });
        parked.resolve();
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        return "disconnect";
      },
    };
    const close = startT3Readers(f.context, reader, (ms) => {
      delays.push(ms);
      if (delays.length === 2) f.advance(120_000);
      return Promise.resolve();
    });
    try {
      expect(cursors).toEqual([0]);
      await parked.promise;
    } finally {
      await close();
    }
    expect(cursors).toEqual([0, 1, 1, 1]);
    expect(delays).toEqual([1000, 2000, 4000]);
    expect(f.posts()).toEqual([expect.stringContaining("Reconnected answer.")]);
    expect(f.dms).toEqual([
      ["U00000001", expect.stringContaining("disconnect")],
    ]);
  },
  timeout,
);

test.each(["auth", "protocol"] as const)(
  "T3 %s halts retries and alerts the owner once across restart",
  async (fault) => {
    const f = await setup();
    await f.owe("question");
    let attempts = 0;
    const reader: T3Reader = {
      source,
      subscribe: (): Promise<T3Fault> => {
        attempts++;
        return Promise.resolve(fault);
      },
    };
    for (let restart = 0; restart < 2; restart++) {
      const close = startT3Readers(f.context, reader, () => {
        throw new Error("Fatal failure must not sleep");
      });
      await Promise.resolve();
      await Promise.resolve();
      await close();
    }
    expect(attempts).toBe(2);
    expect(f.dms).toEqual([
      [
        "U00000001",
        expect.stringContaining(fault === "protocol" ? "protocol 2" : "auth"),
      ],
    ]);
    expect(f.reset().cursor()).toBe(0);
    expect(f.answered()).toEqual([0]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);
