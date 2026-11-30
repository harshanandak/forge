import { randomUUID } from "node:crypto";
import type { ChatMessageRef } from "../contract/chat.ts";
import { redactSecretText } from "../contract/errors.ts";
import type { CoreContext } from "./core.ts";
import { createOwed } from "./owed.ts";
import { UNCONFIRMED_MESSAGE_PREFIX } from "./thread.ts";

export const REPLY_INTENT_POST_PREFIX = UNCONFIRMED_MESSAGE_PREFIX + "intent:";
export const newReplyIntentId = () => REPLY_INTENT_POST_PREFIX + randomUUID();

interface IntentInput {
  readonly intentId: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly itemIds: readonly string[] | string;
  readonly text: string;
  readonly inTransaction?: true;
}

export type PrepareReplyIntent = IntentInput &
  (
    | { readonly kind: "stop" }
    | {
        readonly kind: "t3";
        readonly origin: {
          readonly sourceInstance: string;
          readonly threadId: string;
          readonly runId: string;
        };
      }
  );

type PrepareResult =
  | { status: "prepared"; itemIds: string[] }
  | { status: "blocked" | "already_answered" };

export function createReplyIntents({ deps: { db }, store }: CoreContext) {
  const owed = createOwed(db);
  const insert = db.prepare(`
    INSERT INTO reply_intents (intent_id,kind,person_id,session_id,conversation_id,
      adapter,chat_thread_id,items,text,source_instance,thread_id,run_id,phase)
    SELECT ?,?,c.person_id,s.session_id,c.conversation_id,
      c.adapter,c.chat_thread_id,?,?,?,?,?,'prepared'
    FROM conversations c JOIN sessions s ON s.person_id=c.person_id
    WHERE s.session_id=? AND c.conversation_id=? AND c.person_id=?
    ON CONFLICT(adapter,chat_thread_id) WHERE phase IN ('prepared','sending','unknown')
    DO NOTHING`);
  const discard = db.prepare("DELETE FROM reply_intents WHERE intent_id=?");
  const saveItems = db.prepare(
    "UPDATE reply_intents SET items=? WHERE intent_id=?",
  );
  const replayPaused = `SELECT 1 FROM t3_incidents WHERE kind='replay_unavailable'
    AND source_instance=reply_intents.source_instance AND thread_id=reply_intents.thread_id`;
  const sending = db.prepare(`UPDATE reply_intents SET phase='sending'
    WHERE intent_id=? AND phase='prepared' AND NOT EXISTS (${replayPaused}) AND NOT EXISTS (
      SELECT 1 FROM json_each(items) AS item WHERE NOT EXISTS (
        SELECT 1 FROM reply_owed AS owed WHERE owed.item_id=item.value
        AND owed.session_id=reply_intents.session_id
        AND owed.conversation_id=reply_intents.conversation_id AND owed.answered=1))`);
  const confirmed =
    db.prepare(`UPDATE reply_intents SET phase='confirmed', chat_ref=?
    WHERE intent_id=? AND phase IN ('sending','unknown') AND chat_thread_id=?
      AND EXISTS (SELECT 1 FROM conversations AS c
        WHERE c.conversation_id=reply_intents.conversation_id
        AND c.adapter=reply_intents.adapter AND c.chat_thread_id=reply_intents.chat_thread_id
        AND c.channel_id=?)`);
  const refused = db.prepare(`UPDATE reply_intents SET phase='refused'
    WHERE intent_id=? AND (phase IN ('prepared','sending') OR (? AND phase='unknown'))`);
  const unknown = db.prepare(`UPDATE reply_intents SET phase='unknown'
    WHERE intent_id=? AND phase='sending'`);
  const settleItems = db.prepare(`
    UPDATE reply_owed AS owed SET answered=?
    FROM reply_intents AS intent CROSS JOIN json_each(intent.items) AS item
    WHERE intent.intent_id=? AND intent.session_id=owed.session_id
    AND intent.conversation_id=owed.conversation_id AND item.value=owed.item_id`);
  const inspect = `SELECT intent_id AS intentId, kind, person_id AS personId,
    session_id AS sessionId, conversation_id AS conversationId, adapter,
    chat_thread_id AS chatThreadId, items, text, source_instance AS sourceInstance,
    thread_id AS threadId, run_id AS runId, phase,
    EXISTS (${replayPaused}) AS replayPaused FROM reply_intents
    WHERE phase IN ('prepared','sending','unknown') AND`;
  const byThread = db.prepare(`${inspect} chat_thread_id=?`);
  const byItem = db.prepare(
    `${inspect} ? IN (SELECT value FROM json_each(items))`,
  );
  const recovering = db.prepare(
    `${inspect} phase IN ('sending','prepared') ORDER BY rowid`,
  );
  const settleOutbox = db.prepare(`UPDATE t3_outbox SET state=?
    WHERE state IN ('posting','ambiguous') AND
      (source_instance,thread_id,run_id,destination,session_id) = (
        SELECT source_instance,thread_id,run_id,conversation_id,session_id
        FROM reply_intents WHERE intent_id=? AND kind='t3')`);

  const finish = (id: string, state: string, move: () => number | bigint) =>
    store.tx(() => {
      if (!Number(move())) return false;
      settleItems.run(Number(state === "posted"), id);
      settleOutbox.run(state, id);
      return true;
    });

  return {
    prepare: (input: PrepareReplyIntent): PrepareResult => {
      const write = (): PrepareResult => {
        const { intentId, kind, personId, sessionId, conversationId } = input;
        const origin = kind === "t3" ? input.origin : undefined;
        const items =
          typeof input.itemIds === "string"
            ? input.itemIds
            : JSON.stringify(input.itemIds);
        const inserted = insert.run(
          intentId,
          kind,
          items,
          redactSecretText(input.text),
          origin?.sourceInstance ?? null,
          origin?.threadId ?? null,
          origin?.runId ?? null,
          sessionId,
          conversationId,
          personId,
        );
        if (!Number(inserted.changes)) return { status: "blocked" };
        const itemIds = owed.claim(sessionId, conversationId, items, intentId);
        if (!itemIds.length) {
          discard.run(intentId);
          return { status: "already_answered" };
        }
        saveItems.run(JSON.stringify(itemIds), intentId);
        return { status: "prepared", itemIds };
      };
      return input.inTransaction ? write() : store.tx(write);
    },
    markSending: (id: string) => Number(sending.run(id).changes) === 1,
    confirm: (id: string, ref: ChatMessageRef) => {
      const { chatThreadId, channelId } = ref;
      const receipt = JSON.stringify(ref);
      return finish(
        id,
        "posted",
        () => confirmed.run(receipt, id, chatThreadId, channelId).changes,
      );
    },
    refuse: (id: string, retry = false) =>
      finish(
        id,
        retry ? "pending" : "failed",
        () => refused.run(id, 0).changes,
      ),
    refuseFromJournal: (id: string) =>
      finish(id, "pending", () => refused.run(id, 1).changes),
    markUnknown: (id: string) =>
      finish(id, "ambiguous", () => unknown.run(id).changes),
    recovering: () => recovering.all(),
    unresolved: (scope: { chatThreadId: string } | { itemId: string }) =>
      "chatThreadId" in scope
        ? byThread.all(scope.chatThreadId)
        : byItem.all(scope.itemId),
  };
}
