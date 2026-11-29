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
