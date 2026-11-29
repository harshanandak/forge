import { expect } from "bun:test";
import {
  HOLD_ACTION_PREFIX,
  type ChatActionEvent,
} from "../../src/contract/chat.ts";
import {
  baseFixture,
  channel,
  thread,
  type BaseFixture,
} from "./base-fixture.ts";
import { slackB } from "./fakes.ts";

type Prompt = BaseFixture["chat"]["holdDms"][number];

export function prompt(f: BaseFixture, index = 0) {
  const entry = f.chat.holdDms[index];
  expect(entry?.card.state.kind).toBe("held");
  if (entry?.card.state.kind !== "held")
    throw new Error("Expected a hold prompt");
  return { ...entry, token: entry.card.state.token };
}

export function click(
  f: BaseFixture,
  entry: Prompt & { readonly token: string },
  decision = "approve",
  patch: Partial<ChatActionEvent> = {},
) {
  return f.chat.emitAction({
    workspaceId: f.chat.teamId,
    eventKey: decision + "-" + entry.ref.chatMessageId,
    slackUserId: entry.userId,
    actionId: HOLD_ACTION_PREFIX + decision,
    message: entry.ref,
    value: entry.token,
    ...patch,
  });
}

export async function approveHolds(f: Pick<BaseFixture, "chat">) {
  for (const { userId, card, ref } of f.chat.holdDms.splice(0)) {
    if (card.state.kind !== "held") continue;
    await f.chat.emitAction({
      workspaceId: f.chat.teamId,
      eventKey: "approve-" + ref.chatMessageId,
      slackUserId: userId,
      actionId: HOLD_ACTION_PREFIX + "approve",
      message: ref,
      value: card.state.token,
    });
  }
}

export function seedApprovedContext(f: BaseFixture, messageId: string) {
  const itemId = "fixture-approved-" + messageId;
  f.db
    .prepare(
      `INSERT INTO inbox_items
    (item_id,dedupe_key,owner_person_id,kind,sender_kind,sender_person_id,sender_name,
      not_your_owner,text,received_at,acked_at)
    SELECT ?,?,'per_a',kind || '_message',kind,person_id,'Fixture Beta',1,text,created_at,created_at
    FROM thread_messages WHERE chat_message_id=? AND kind='agent'
    UNION ALL SELECT ?,?,'per_a','chat_message',kind,person_id,'Fixture Beta',1,text,created_at,created_at
    FROM thread_messages WHERE chat_message_id=? AND kind='person'
  `,
    )
    .run(itemId, itemId, messageId, itemId, itemId, messageId);
  f.db
    .prepare(
      `INSERT INTO message_holds
    (hold_id,item_id,version,state,owner_person_id,adapter,workspace_id,channel_id,chat_thread_id,chat_message_id,
     sender_person_id,snapshot_text,snapshot_files_json,prompt_state,created_at,expires_at)
    SELECT ?,?,1,'approved','per_a','slack',?,channel_id,chat_thread_id,chat_message_id,
      person_id,text,'[]','posted',created_at,created_at+86400000 FROM thread_messages WHERE chat_message_id=?
  `,
    )
    .run(itemId, itemId, f.chat.teamId, messageId);
}

export async function heldFixture() {
  const f = await baseFixture({ ring: true });
  const { sessionId } = f.bind();
  const caller = f.caller();
  const incoming = (
    id = "root",
    text = id,
    fileNames: readonly string[] = [],
  ) =>
    f.emit(id, {
      slackUserId: slackB,
      text,
      fileNames,
      ...(id === "root" ? {} : { threadRootMessageId: "root" }),
    });
  const change = (
    kind: "edited" | "deleted",
    text = "",
    chatMessageId = "root",
  ) =>
    f.chat.emitMessageChange({
      kind,
      text,
      chatMessageId,
      channelId: channel,
      chatThreadId: thread,
      fileNames: [],
    });
  return { ...f, sessionId, incoming, change, owner: caller };
}
