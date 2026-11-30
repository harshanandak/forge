import type { ChatMessageRef } from "../contract/chat.ts";
import { redactSecretText } from "../contract/errors.ts";
import type { CoreContext } from "./core.ts";
import { createOwed } from "./owed.ts";

interface IntentInput {
  readonly intentId: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly itemIds: readonly string[];
  readonly text: string;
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
  const sending = db.prepare(`UPDATE reply_intents SET phase='sending'
    WHERE intent_id=? AND phase='prepared'`);
  const confirmed =
    db.prepare(`UPDATE reply_intents SET phase='confirmed', chat_ref=?
    WHERE intent_id=? AND phase IN ('sending','unknown') AND chat_thread_id=?
      AND EXISTS (SELECT 1 FROM conversations AS c
        WHERE c.conversation_id=reply_intents.conversation_id
        AND c.adapter=reply_intents.adapter AND c.chat_thread_id=reply_intents.chat_thread_id
        AND c.channel_id=?)`);
  const refused = db.prepare(`UPDATE reply_intents SET phase='refused'
    WHERE intent_id=? AND phase IN ('prepared','sending')`);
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
    thread_id AS threadId, run_id AS runId, phase FROM reply_intents
    WHERE phase IN ('prepared','sending','unknown') AND`;
  const byThread = db.prepare(`${inspect} chat_thread_id=?`);
  const byItem = db.prepare(
    `${inspect} ? IN (SELECT value FROM json_each(items))`,
  );

  const finish = (id: string, answered: 0 | 1, move: () => number | bigint) =>
    store.tx(() => {
      if (!Number(move())) return false;
      settleItems.run(answered, id);
      return true;
    });

  return {
    prepare: (input: PrepareReplyIntent): PrepareResult =>
      store.tx(() => {
        const { intentId, kind, personId, sessionId, conversationId } = input;
        const origin = kind === "t3" ? input.origin : undefined;
        const items = JSON.stringify(input.itemIds);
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
      }),
    markSending: (id: string) => Number(sending.run(id).changes) === 1,
    confirm: (id: string, ref: ChatMessageRef) => {
      const { chatThreadId, channelId } = ref;
      const receipt = JSON.stringify(ref);
      return finish(
        id,
        1,
        () => confirmed.run(receipt, id, chatThreadId, channelId).changes,
      );
    },
    refuse: (id: string) => finish(id, 0, () => refused.run(id).changes),
    markUnknown: (id: string) => finish(id, 0, () => unknown.run(id).changes),
    unresolved: (scope: { chatThreadId: string } | { itemId: string }) =>
      "chatThreadId" in scope
        ? byThread.all(scope.chatThreadId)
        : byItem.all(scope.itemId),
  };
}
