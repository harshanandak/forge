import type { HubDb } from "../contract/runtime.ts";
import { str } from "./thread.ts";

export const unresolvedIntentForOwedItem = `
  SELECT 1 FROM reply_intents AS intent CROSS JOIN json_each(intent.items) AS item
  WHERE intent.phase IN ('prepared','sending','unknown')
  AND item.value = reply_owed.item_id`;

export function createOwed(db: HubDb) {
  const claim = db.prepare(
    `UPDATE reply_owed SET answered = 1
     WHERE session_id = ? AND conversation_id = ? AND answered = 0
     AND (? IS NULL OR item_id IN (SELECT value FROM json_each(?)))
     AND NOT EXISTS (
       ${unresolvedIntentForOwedItem}
       AND (intent.intent_id IS NOT ? OR intent.phase <> 'prepared')
     )
     RETURNING item_id`,
  );
  const restore = db.prepare(
    `UPDATE reply_owed SET answered = 0
     WHERE session_id = ? AND conversation_id = ?
     AND item_id IN (SELECT value FROM json_each(?))`,
  );
  return {
    conversations: db.prepare(`SELECT DISTINCT conversation_id, chat_thread_id
      FROM reply_owed JOIN conversations USING (conversation_id)
      WHERE reply_owed.session_id = ? AND answered = 0 LIMIT 2`),
    claim: (
      session: string,
      conversation: string,
      items: string | null = null,
      preparedIntentId: string | null = null,
    ) =>
      claim
        .all(session, conversation, items, items, preparedIntentId)
        .map((row) => str(row.item_id)),
    restore: (session: string, conversation: string, items: string[]) =>
      restore.run(session, conversation, JSON.stringify(items)),
  };
}
