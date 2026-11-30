import { expect, test } from "bun:test";
import { ID_PATTERN } from "../../src/contract/ids.ts";
import { LIMITS } from "../../src/contract/mcp.ts";
import { baseFixture, bellFor } from "./base-fixture.ts";
import {
  failQueueNoticeThreadRecord,
  refusal,
  refuseNextChatPost,
  unknownNextChatPost,
  until,
} from "./base-fakes.ts";
import { a, b, p1, value } from "./fixture.ts";
import { slackB } from "./fakes.ts";

const timeout = 30_000;

test(
  "DB1 send IDs only, debounce from rows, and suppress a ring for a pending wait",
  async () => {
    const f = await baseFixture({ ring: true });
    const { sessionId } = f.bind();
    await f.emit("first");
    await until(() => f.rings.length === 1, timeout);
    const first = f.read(sessionId).items[0]!;
    const ring = f.rings[0]!;
    expect(ring.ring).toMatch(ID_PATTERN);
    expect(ring.conversation).toMatch(ID_PATTERN);
    expect(ring).toEqual({
      v: 1,
      ring: ring.ring,
      person: a.personId,
      project: p1,
      session: sessionId,
      conversation: ring.conversation!,
      items: [first.itemId],
      answers: [],
    });
    const fields = "ring_id,person_id,project_id,session_id,outcome";
    const rows = f.rows("doorbell_rings", fields);
    expect(rows).toEqual([
      {
        ring_id: ring.ring,
        person_id: a.personId,
        project_id: p1,
        session_id: sessionId,
        outcome: "sent",
      },
    ]);
    f.advance(LIMITS.doorbellDebounceMs - 1);
    await f.emit("inside-debounce", { threadRootMessageId: "first" });
    const itemIds = f.read(sessionId).items.map((item) => item.itemId);
    f.ack(sessionId, itemIds);
    f.advance(LIMITS.doorbellDebounceMs);
    const waiting = f.wait(sessionId, 20_000);
    await f.emit("with-waiter", { threadRootMessageId: "first" });
    expect(value(await waiting)).toMatchObject({
      status: "ready",
      items: [{ text: "with-waiter" }],
    });
    expect(f.rings).toHaveLength(1);
    expect(f.rows("doorbell_rings", fields)).toEqual(rows);
  },
  timeout,
);

test(
  "DB2 queue notice names an offline recipient once per conversation",
  async () => {
    const f = await baseFixture();
    await f.dm("queued-first", "First", slackB);
    await f.dm("queued-second", "Second", slackB, "queued-first");
    expect(f.posts()).toEqual(["Queued for Fixture Beta's agent."]);
    expect(f.rows("conversations")).toHaveLength(1);
    expect(f.rows("inbox_items")).toHaveLength(2);
    expect(f.rings).toEqual([]);
  },
  timeout,
);

test(
  "B1B-DB1 targeted stale session notifies despite another live session",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const stale = f.bind(b, "stale", "beta");
    f.advance(1);
    f.bind(b, "live", "live-thread");
    f.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE session_id = ?")
      .run(f.now() - LIMITS.liveSessionMs - 1, stale.sessionId);
    await f.emit("b1b-stale", { slackUserId: slackB });
    expect(f.rows("inbox_items", "target_session_id")).toEqual([
      { target_session_id: stale.sessionId },
    ]);
    expect(f.posts()).toEqual([
      "Queued for Fixture Beta's agent. It is offline and will see this when it reconnects.",
    ]);
  },
  timeout,
);

test(
  "a revoked parked waiter allows one offline notice and delivery on reconnect",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const { sessionId } = f.bind(b, "parked", "beta");
    f.advance(LIMITS.liveSessionMs + 1);
    const waiting = f.wait(sessionId, LIMITS.waitMinMs, undefined, b);
    const credentials = f.context.store.credentials;
    expect(credentials.revokeToken(f.caller(b).tokenId)).toBe(true);

    const notice =
      "Queued for Fixture Beta's agent. It is offline and will see this when it reconnects.";
    await f.emit("revoked-waiter-first", { slackUserId: slackB });
    expect(f.posts()).toEqual([notice]);
    f.advance(1);
    await f.emit("revoked-waiter-second", {
      slackUserId: slackB,
      threadRootMessageId: "revoked-waiter-first",
    });
    expect(f.posts()).toEqual([notice]);
    expect(refusal(await waiting).code).toBe("UNAUTHENTICATED");

    const replacement = credentials.createToken(
      b.personId,
      "replacement",
      "1".repeat(64),
    );
    if (!replacement) throw new Error("Missing replacement token");
    const reconnected = await f.core.wait(
      { person: b, tokenId: replacement.tokenId },
      { sessionId, timeoutMs: LIMITS.waitMinMs },
      new AbortController().signal,
    );
    expect(value(reconnected)).toMatchObject({
      status: "ready",
      items: [
        { text: "revoked-waiter-first", redelivered: false },
        { text: "revoked-waiter-second", redelivered: false },
      ],
    });
  },
  timeout,
);

test(
  "a current parked waiter receives the item without an offline notice",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const { sessionId } = f.bind(b, "parked", "beta");
    f.advance(LIMITS.liveSessionMs + 1);
    const waiting = f.wait(sessionId, LIMITS.waitMinMs, undefined, b);

    await f.emit("current-waiter", { slackUserId: slackB });
    expect(f.posts()).toEqual([]);
    expect(value(await waiting)).toMatchObject({
      status: "ready",
      items: [{ text: "current-waiter" }],
    });
  },
  timeout,
);

test(
  "B1B-DB2 targeted live session produces no notice",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const live = f.bind(b, "live", "beta");
    await f.emit("b1b-live", { slackUserId: slackB });
    expect(f.rows("inbox_items", "target_session_id")).toEqual([
      { target_session_id: live.sessionId },
    ]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test(
  "B1B-DB3 untargeted item with a live session produces no notice",
  async () => {
    const f = await baseFixture();
    f.bind(b, "live", "live-thread");
    await f.dm("b1b-untargeted", "Help", slackB);
    expect(f.rows("inbox_items", "target_session_id")).toEqual([
      { target_session_id: null },
    ]);
    expect(f.posts()).toEqual([]);
  },
  timeout,
);

test(
  "B1B-DB4 second targeted-stale item within the hour adds no notice",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const stale = f.bind(b, "stale", "beta");
    f.advance(1);
    f.bind(b, "live", "live-thread");
    f.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE session_id = ?")
      .run(f.now() - LIMITS.liveSessionMs - 1, stale.sessionId);
    await f.emit("b1b-first", { slackUserId: slackB });
    const afterFirst = f.posts().length;
    await f.emit("b1b-second", { slackUserId: slackB });
    expect(f.rows("inbox_items")).toHaveLength(2);
    expect(f.posts()).toHaveLength(afterFirst);
  },
  timeout,
);

test(
  "B1B-DB2 refused queue notice releases its claim",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const stale = f.bind(b, "stale", "beta");
    f.advance(1);
    f.bind(b, "live", "live-thread");
    f.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE session_id = ?")
      .run(f.now() - LIMITS.liveSessionMs - 1, stale.sessionId);
    refuseNextChatPost(f.chat);
    await f.emit("b1b-db2-first", { slackUserId: slackB });
    expect(f.posts()).toEqual([]);
    await f.emit("b1b-db2-second", { slackUserId: slackB });
    expect(
      f.chat.calls.filter((call) => call.name === "postText"),
    ).toHaveLength(2);
    expect(f.posts()).toEqual([
      "Queued for Fixture Beta's agent. It is offline and will see this when it reconnects.",
    ]);
  },
  timeout,
);

test(
  "B1B-DB2 uncertain queue post keeps its claim",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const stale = f.bind(b, "stale", "beta");
    f.advance(1);
    f.bind(b, "live", "live-thread");
    f.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE session_id = ?")
      .run(f.now() - LIMITS.liveSessionMs - 1, stale.sessionId);
    unknownNextChatPost(f.chat);
    await f.emit("b1b-db2-unknown-first", {
      slackUserId: slackB,
    });
    expect(f.posts()).toHaveLength(1);
    await f.emit("b1b-db2-unknown-second", {
      slackUserId: slackB,
    });
    expect(f.posts()).toHaveLength(1);
    expect(
      f.chat.calls.filter((call) => call.name === "postText"),
    ).toHaveLength(1);
  },
  timeout,
);

test(
  "B1B-DB2 confirmed post with thread-record failure keeps its claim",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const stale = f.bind(b, "stale", "beta");
    f.advance(1);
    f.bind(b, "live", "live-thread");
    f.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE session_id = ?")
      .run(f.now() - LIMITS.liveSessionMs - 1, stale.sessionId);
    failQueueNoticeThreadRecord(f.db);
    await f.emit("b1b-db2-thread-first", {
      slackUserId: slackB,
    });
    expect(f.posts()).toHaveLength(1);
    await f.emit("b1b-db2-thread-second", {
      slackUserId: slackB,
    });
    expect(f.posts()).toHaveLength(1);
    expect(
      f.chat.calls.filter((call) => call.name === "postText"),
    ).toHaveLength(1);
  },
  timeout,
);

test(
  "B1B-DB2 refused queue notice makes no automatic retry",
  async () => {
    const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
    const stale = f.bind(b, "stale", "beta");
    f.advance(1);
    f.bind(b, "live", "live-thread");
    f.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE session_id = ?")
      .run(f.now() - LIMITS.liveSessionMs - 1, stale.sessionId);
    refuseNextChatPost(f.chat);
    await f.emit("b1b-db2-noretry", { slackUserId: slackB });
    expect(f.posts()).toEqual([]);
    expect(
      f.chat.calls.filter((call) => call.name === "postText"),
    ).toHaveLength(1);
  },
  timeout,
);

test(
  "B1B-DB2 queue-notice failures log only the event key",
  async () => {
    const setup = async () => {
      const f = await baseFixture({ bells: [bellFor(b.personId, "beta")] });
      const stale = f.bind(b, "stale", "beta");
      f.advance(1);
      f.bind(b, "live", "live-thread");
      f.db
        .prepare("UPDATE sessions SET last_seen_at = ? WHERE session_id = ?")
        .run(f.now() - LIMITS.liveSessionMs - 1, stale.sessionId);
      return f;
    };
    const check = (logged: unknown[]) => {
      expect(
        logged.some(
          (entry) => Array.isArray(entry) && entry[0] === "chat_notice_failed",
        ),
      ).toBe(true);
      const output = JSON.stringify(logged);
      expect(output).not.toContain("CHAT_UNAVAILABLE");
      expect(output).not.toContain("injected queue-notice thread failure");
    };
    const refused = await setup();
    refuseNextChatPost(refused.chat);
    await refused.emit("b1b-db2-log-refused", {
      slackUserId: slackB,
    });
    check(refused.logged);
    const uncertain = await setup();
    unknownNextChatPost(uncertain.chat);
    await uncertain.emit("b1b-db2-log-unknown", {
      slackUserId: slackB,
    });
    check(uncertain.logged);
    const thread = await setup();
    failQueueNoticeThreadRecord(thread.db);
    await thread.emit("b1b-db2-log-thread", {
      slackUserId: slackB,
    });
    check(thread.logged);
  },
  timeout,
);
