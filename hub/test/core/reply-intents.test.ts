import { expect, test } from "bun:test";
import { LIMITS } from "../../src/contract/mcp.ts";
import { createEffectWorker } from "../../src/core/effects.ts";
import { createOwed } from "../../src/core/owed.ts";
import { createReplyIntents } from "../../src/core/reply-intents.ts";
import { readSchemaVersion } from "../../src/core/schema.ts";
import { baseFixture, thread } from "./base-fixture.ts";
import { replySchemaFixture } from "./ddl.ts";
import { a, p1 } from "./fixture.ts";

const timeout = 30_000;

async function setup(direct = false) {
  const f = await baseFixture();
  if (readSchemaVersion(f.db) === 5) f.db.exec(replySchemaFixture);
  const { sessionId } = f.bind();
  if (direct) {
    await f.dm("root");
    await f.dm("project-picker", p1);
  } else {
    await f.emit("root");
  }
  const first = f.read(sessionId).items[0];
  if (!first?.conversationId) throw new Error("Expected a delivered chat item");
  const { conversationId, itemId } = first;
  f.ack(sessionId, [itemId]);
  const conversation = f.rows(
    "conversations WHERE conversation_id = ?",
    "*",
    conversationId,
  )[0];
  const chatThreadId = String(conversation?.chat_thread_id);
  expect(conversation?.is_direct).toBe(Number(direct));
  const input = {
    intentId: "intent",
    personId: a.personId,
    sessionId,
    conversationId,
    itemIds: [itemId],
    text: "Saved answer",
    kind: "stop",
  } as const;
  const addLater = async () => {
    await (direct
      ? f.dm("later", "later", undefined, "root")
      : f.follow("later"));
    const later = f.read(sessionId).items.find(({ text }) => text === "later");
    if (!later) throw new Error("Expected a later owed item");
    expect(later.conversationId).toBe(conversationId);
    return later.itemId;
  };
  const owed = () => f.col("reply_owed ORDER BY rowid", "answered");
  const journal = () => f.rows("reply_intents ORDER BY rowid");
  const obligations = createOwed(f.db);
  const claim = (ids: string[]) =>
    obligations.claim(sessionId, conversationId, JSON.stringify(ids));
  const ref = {
    chatThreadId,
    channelId: String(conversation?.channel_id),
    chatMessageId: "answer",
  };
  const intents = createReplyIntents(f.context);
  return { ...f, input, itemId, addLater, owed, journal, claim, ref, intents };
}

test.each([false, true])(
  "persists and confirms an exact intent in shared threads and DMs (direct: %s)",
  async (direct) => {
    const { intents, input, itemId, addLater, owed, journal, ref } =
      await setup(direct);
    expect(intents.prepare(input)).toEqual({
      status: "prepared",
      itemIds: [itemId],
    });
    expect(journal()).toMatchObject([
      { phase: "prepared", text: input.text, items: JSON.stringify([itemId]) },
    ]);
    expect(owed()).toEqual([1]);
    expect(intents.confirm(input.intentId, ref)).toBe(false);
    expect(intents.markUnknown(input.intentId)).toBe(false);
    expect(intents.markSending(input.intentId)).toBe(true);
    expect(intents.markSending(input.intentId)).toBe(false);
    expect(journal()).toMatchObject([{ phase: "sending" }]);
    await addLater();
    expect(intents.confirm(input.intentId, ref)).toBe(true);
    expect(intents.refuse(input.intentId)).toBe(false);
    expect(journal()).toMatchObject([
      { phase: "confirmed", chat_ref: JSON.stringify(ref) },
    ]);
    expect(intents.unresolved({ chatThreadId: ref.chatThreadId })).toEqual([]);
    expect(owed()).toEqual([1, 0]);
    expect(intents.prepare({ ...input, intentId: "unused" })).toEqual({
      status: "already_answered",
    });
    expect(journal()).toHaveLength(1);
  },
  timeout,
);

test(
  "writes the prepared intent before claiming and rolls both changes back on abort",
  async () => {
    const { db, intents, input, owed, journal } = await setup();
    db.exec(`
      CREATE TRIGGER stop_claim AFTER UPDATE OF answered ON reply_owed
      WHEN NEW.answered=1 BEGIN
        SELECT CASE WHEN EXISTS (SELECT 1 FROM reply_intents
          WHERE intent_id='intent' AND phase='prepared'
            AND NEW.item_id IN (SELECT value FROM json_each(items)))
          THEN RAISE(ABORT,'intent existed before claim')
          ELSE RAISE(ABORT,'claim preceded intent') END;
      END;
    `);
    expect(() => intents.prepare(input)).toThrow("intent existed before claim");
    expect(journal()).toEqual([]);
    expect(owed()).toEqual([0]);
  },
  timeout,
);

test.each([false, true])(
  "refusal restores the captured rows once (sending: %s)",
  async (sending) => {
    const { intents, input, itemId, addLater, owed, journal, claim } =
      await setup();
    const later = await addLater();
    expect(claim([later])).toEqual([later]);
    expect(intents.prepare({ ...input, itemIds: [itemId, later] })).toEqual({
      status: "prepared",
      itemIds: [itemId],
    });
    if (sending) expect(intents.markSending(input.intentId)).toBe(true);
    expect(intents.refuse(input.intentId)).toBe(true);
    expect(journal()).toMatchObject([
      { phase: "refused", items: JSON.stringify([itemId]) },
    ]);
    expect(owed()).toEqual([0, 1]);
    expect(claim([itemId])).toEqual([itemId]);
    expect(intents.refuse(input.intentId)).toBe(false);
    expect(owed()).toEqual([1, 1]);
  },
  timeout,
);

test(
  "an unknown T3 outcome preserves exact owed work under the active thread guard",
  async () => {
    const { db, intents, input, itemId, addLater, owed, journal, claim, ref } =
      await setup();
    expect(
      intents.prepare({
        ...input,
        kind: "t3",
        origin: { sourceInstance: "source", threadId: "front", runId: "run" },
      }),
    ).toEqual({ status: "prepared", itemIds: [itemId] });
    expect(intents.markSending(input.intentId)).toBe(true);
    expect(intents.markUnknown(input.intentId)).toBe(true);
    expect(intents.markUnknown(input.intentId)).toBe(false);
    expect(owed()).toEqual([0]);
    expect(journal()).toMatchObject([
      {
        phase: "unknown",
        source_instance: "source",
        thread_id: "front",
        run_id: "run",
      },
    ]);
    expect(intents.unresolved({ chatThreadId: thread })).toMatchObject([
      { intentId: input.intentId },
    ]);
    expect(intents.unresolved({ itemId })).toMatchObject([
      { intentId: input.intentId },
    ]);
    const later = await addLater();
    expect(intents.unresolved({ itemId: later })).toEqual([]);
    expect(claim([itemId])).toEqual([]);
    expect(
      intents.prepare({ ...input, intentId: "competing", itemIds: [later] }),
    ).toEqual({ status: "blocked" });
    expect(owed()).toEqual([0, 0]);
    db.exec(`CREATE TRIGGER stop_settle AFTER UPDATE OF answered ON reply_owed
      WHEN NEW.answered=1 BEGIN SELECT RAISE(ABORT,'settlement fault'); END;`);
    expect(() => intents.confirm(input.intentId, ref)).toThrow(
      "settlement fault",
    );
    expect(journal()).toMatchObject([{ phase: "unknown", chat_ref: null }]);
    expect(owed()).toEqual([0, 0]);
    db.exec("DROP TRIGGER stop_settle");
    expect(intents.confirm(input.intentId, ref)).toBe(true);
    expect(owed()).toEqual([1, 0]);
    expect(intents.unresolved({ itemId })).toEqual([]);
  },
  timeout,
);

test.each(["prepared", "sending", "unknown"] as const)(
  "retention preserves only the captured old item of a %s intent",
  async (phase) => {
    const f = await setup();
    const { intents, input, itemId } = f;
    await f.addLater();
    expect(f.owed()).toEqual([0, 0]);
    f.advance(LIMITS.threadKeepDays * 86_400_000 - 1);
    expect(intents.prepare(input)).toEqual({
      status: "prepared",
      itemIds: [itemId],
    });
    expect(f.journal()).toMatchObject([{ items: JSON.stringify([itemId]) }]);
    expect(f.owed()).toEqual([1, 0]);
    if (phase !== "prepared")
      expect(intents.markSending(input.intentId)).toBe(true);
    if (phase === "unknown")
      expect(intents.markUnknown(input.intentId)).toBe(true);
    f.advance(2);
    const worker = createEffectWorker(f.context, () => () => {});
    try {
      await worker.start();
      expect(f.rows("reply_owed", "item_id, answered")).toEqual([
        { item_id: itemId, answered: Number(phase !== "unknown") },
      ]);
      if (phase === "unknown") {
        expect(intents.unresolved({ itemId })).toMatchObject([
          { phase: "unknown" },
        ]);
        expect(f.claim([itemId])).toEqual([]);
      } else {
        expect(intents.refuse(input.intentId)).toBe(true);
        expect(f.claim([itemId])).toEqual([itemId]);
      }
    } finally {
      await worker.close();
    }
  },
  timeout,
);

test.each(["sending", "unknown"] as const)(
  "confirmation in %s binds the receipt to the saved thread and conversation channel",
  async (phase) => {
    const { intents, input, itemId, owed, journal, ref } = await setup();
    expect(intents.prepare(input)).toEqual({
      status: "prepared",
      itemIds: [itemId],
    });
    expect(intents.markSending(input.intentId)).toBe(true);
    if (phase === "unknown")
      expect(intents.markUnknown(input.intentId)).toBe(true);
    expect([
      intents.confirm(input.intentId, { ...ref, chatThreadId: "other-thread" }),
      intents.confirm(input.intentId, { ...ref, channelId: "other-channel" }),
    ]).toEqual([false, false]);
    expect(journal()).toMatchObject([{ phase, chat_ref: null }]);
    expect(owed()).toEqual([Number(phase === "sending")]);
    expect(intents.confirm(input.intentId, ref)).toBe(true);
    expect(owed()).toEqual([1]);
  },
  timeout,
);
