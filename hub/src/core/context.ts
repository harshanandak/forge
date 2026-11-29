import type { Conversation, InboxItem, Session } from "../contract/domain.ts";
import { redactSecretText } from "../contract/errors.ts";
import {
  LIMITS,
  THREAD_CONTEXT_NOTICE,
  type ThreadContext,
  type ThreadContextEntry,
} from "../contract/mcp.ts";
import type { CoreContext } from "./core.ts";
import { readStoredDisplayName } from "./directory.ts";
import { isUnconfirmedMessage, num, str } from "./thread.ts";

export function deliveryContext(
  ctx: CoreContext,
  chat: Conversation,
  item: InboxItem,
  session: Session,
  delivered: boolean,
): ThreadContext | undefined {
  const { db, now } = ctx.deps;
  if (!delivered)
    db.prepare(
      `INSERT INTO reply_owed(item_id,session_id,conversation_id,created_at)
      VALUES (?,?,?,?) ON CONFLICT(item_id) DO NOTHING`,
    ).run(item.itemId, session.sessionId, chat.conversationId, now());
  if (chat.isDirect || item.chatMessageId === undefined) return;
  const range = delivered
    ? db
        .prepare(
          "SELECT context_from_seq AS first, context_to_seq AS last FROM inbox_items WHERE item_id = ?",
        )
        .get(item.itemId)
    : db
        .prepare(
          `SELECT c.context_seq AS first, t.seq AS last FROM conversations c
        JOIN thread_messages t ON t.adapter = c.adapter AND t.chat_thread_id = c.chat_thread_id
        WHERE c.conversation_id = ? AND t.chat_message_id = ?`,
        )
        .get(chat.conversationId, item.chatMessageId);
  if (!range || range.first === null || range.last === null)
    return { entries: [] };
  const first = num(range.first);
  const last = num(range.last);
  const rows = db
    .prepare(
      `SELECT t.*,p.display_name,h.snapshot_text,count(*) OVER () AS eligible FROM thread_messages t
    LEFT JOIN people p ON p.person_id=t.person_id
    LEFT JOIN message_holds h ON h.hold_id=(
      SELECT approved.hold_id FROM message_holds approved
      WHERE approved.adapter=t.adapter AND approved.channel_id=t.channel_id
        AND ((approved.state='approved' AND approved.workspace_id IS ?)
          OR (approved.state='legacy' AND approved.workspace_id IS NULL))
        AND approved.chat_thread_id=t.chat_thread_id AND approved.chat_message_id=t.chat_message_id
        AND approved.owner_person_id=?
      ORDER BY approved.version DESC LIMIT 1
    )
    WHERE t.adapter = 'slack' AND t.chat_thread_id = ?
    AND t.seq > ? AND t.seq < ? AND t.deleted = 0 AND t.kind IN ('person','agent')
    AND ((t.kind = 'person' AND t.person_id = ?) OR h.hold_id IS NOT NULL)
    ORDER BY t.seq DESC LIMIT ?`,
    )
    .all(
      ctx.deps.config.slack.teamId ?? null,
      chat.personId,
      chat.chatThreadId,
      first,
      last,
      chat.personId,
      LIMITS.contextMessages,
    );
  const entries: ThreadContextEntry[] = [];
  let chars = 0;
  for (const row of rows) {
    const { kind } = row;
    if (kind !== "person" && kind !== "agent")
      throw new Error("Invalid context sender");
    const text = redactSecretText(str(row.snapshot_text ?? row.text));
    chars += text.length;
    if (chars > LIMITS.contextChars) break;
    const name = readStoredDisplayName(row.display_name);
    const suffix = isUnconfirmedMessage(row.chat_message_id)
      ? " (delivery unconfirmed)"
      : "";
    entries.push({
      from: (kind === "agent" ? name + "'s agent" : name) + suffix,
      senderKind: kind,
      text,
      notYourOwner: kind !== "person" || row.person_id !== chat.personId,
      at: new Date(num(row.created_at)).toISOString(),
      mentionedBot: num(row.mentioned_bot) === 1,
    });
  }
  if (!delivered) {
    const oldest = rows[entries.length - 1];
    const after = (oldest ? num(oldest.seq) : last) - 1;
    db.prepare(
      "UPDATE conversations SET context_seq = max(context_seq, ?) WHERE conversation_id = ?",
    ).run(last, chat.conversationId);
    db.prepare(
      "UPDATE inbox_items SET context_from_seq = ?,context_to_seq = ? WHERE item_id = ?",
    ).run(after, last, item.itemId);
  }
  const omitted = rows[0] ? num(rows[0].eligible) - entries.length : 0;
  return {
    entries: entries.reverse(),
    ...(omitted ? { omitted } : {}),
    ...(entries.length ? { notice: THREAD_CONTEXT_NOTICE } : {}),
  };
}
