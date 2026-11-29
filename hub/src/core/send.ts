import { ChatWriteFailure } from "../contract/chat.ts";
import type { Caller, HubCore, HubResult } from "../contract/core.ts";
import type { Conversation, Person, Session } from "../contract/domain.ts";
import { redactSecretText } from "../contract/errors.ts";
import { LIMITS, type SendInput, type SendOutput } from "../contract/mcp.ts";
import { AgentPostOutcomeError, recoverAgentPosts } from "./agent-posts.ts";
import type { CoreContext } from "./core.ts";
import { createCallerCurrent } from "./credentials.ts";
import {
  approvalWorkspace,
  bindHoldSource,
  postPendingPrompts,
} from "./holds.ts";
import { refused } from "./inbox.ts";
import { postAgentText } from "./reply.ts";
import { frontSession, insertItem } from "./routing.ts";
import {
  byConversation,
  channelBindingRefusal,
  enterThread,
  paused,
  postLoopPause,
} from "./thread.ts";

type SendTransaction = <T>(work: () => HubResult<T>) => HubResult<T>;

export function createSend(ctx: CoreContext): HubCore["send"] {
  const send = createMessageSend(ctx, "agent", ctx.store.tx);
  return (caller, input) => send(caller.person, input, caller);
}

export function createPrivateSend(
  ctx: CoreContext,
  tx: SendTransaction,
): HubCore["cliSend"] {
  return createMessageSend(ctx, "cli", tx);
}

function createMessageSend(
  ctx: CoreContext,
  kind: "agent" | "cli",
  tx: SendTransaction,
): (
  person: Person,
  input: SendInput,
  caller?: Caller,
) => ReturnType<HubCore["send"]> {
  const current = createCallerCurrent(ctx.deps);
  return async (person, input, caller) => {
    const { config, db, people } = ctx.deps;
    const { guards, sessions } = ctx.store;
    const { projectId, toPersonId, sessionId, targetSessionId, text } = input;
    const conversationId = kind === "agent" ? input.conversationId : undefined;
    const storeItem = (owner: Person, target?: Session, chat?: Conversation) =>
      insertItem(ctx, {
        owner,
        sender: person,
        senderSession: { kind, sessionId },
        projectId,
        target,
        ...(chat && { holdSource: chat }),
        text: guards.storedText(text),
      });
    const result = tx(() => {
      if (caller && !current(caller)) return refused("UNAUTHENTICATED");
      const own = sessions.session(sessionId);
      if (!own) return refused("SESSION_UNKNOWN");
      if (own.personId !== person.personId) return refused("SESSION_NOT_YOURS");
      if (!config.projects.some((p) => p.projectId === projectId))
        return refused("PROJECT_UNKNOWN");
      const owner = people.byPersonId(toPersonId);
      if (!owner) return refused("PERSON_UNKNOWN");
      if (
        !sessions.isMember(projectId, person.personId) ||
        !sessions.isMember(projectId, owner.personId)
      )
        return refused("NOT_PROJECT_MEMBER");
      if (kind === "cli" && own.projectId !== projectId)
        return refused("INPUT_INVALID", "/projectId");
      const chat =
        conversationId === undefined
          ? undefined
          : byConversation(db, conversationId);
      if (conversationId !== undefined) {
        if (!chat) return refused("CONVERSATION_UNKNOWN");
        if (chat.personId !== person.personId)
          return refused("CONVERSATION_NOT_YOURS");
        const binding = channelBindingRefusal(db, chat, projectId);
        if (binding) return binding;
      }
      if (!text.length || text.length > LIMITS.sendText)
        return refused("INPUT_INVALID", "/text");
      const error = guards.outboundText(text, "/text");
      if (error) return { ok: false, error } as const;
      const target =
        targetSessionId === undefined
          ? frontSession(ctx, owner.personId, projectId)
          : sessions.session(targetSessionId);
      if (
        targetSessionId !== undefined &&
        (!target ||
          target.personId !== owner.personId ||
          (target.projectId !== projectId &&
            (kind === "cli" || target.projectId !== undefined)))
      )
        return refused("SESSION_UNKNOWN");
      if (person.personId !== toPersonId && !approvalWorkspace(ctx, toPersonId))
        return refused("CHAT_UNAVAILABLE");
      sessions.requireOwnSession(person, sessionId);
      const record = () =>
        storeItem(owner, target, chat?.isDirect ? undefined : chat);
      const recorded = kind === "cli" ? record() : undefined;
      return { ok: true, value: { owner, chat, record, recorded } } as const;
    });
    if (!result.ok) return result;
    const { owner, chat, record, recorded } = result.value;
    const commitItem = () =>
      ctx.store.tx(() =>
        caller && !current(caller)
          ? refused("UNAUTHENTICATED")
          : ({ ok: true, value: record() } as const),
      );
    const deliver = async (item: ReturnType<typeof storeItem>) => {
      if (item.hold) return postPendingPrompts(ctx, [item.hold]);
      await ctx.notify({
        person: owner,
        projectId,
        items: [item.id],
        answers: [],
        ...(item.session === undefined ? {} : { session: item.session }),
      });
    };
    let approvalStateUnsaved: true | undefined;
    const finish = async (value: SendOutput, ...steps: (() => unknown)[]) => {
      for (const step of steps) {
        try {
          await step();
        } catch {
          approvalStateUnsaved = true;
        }
      }
      if (!approvalStateUnsaved) return { ok: true, value } as const;
      ctx.deps.log.warn("send_state_unsaved", { itemId: value.itemId });
      return { ok: true, value: { ...value, approvalStateUnsaved } } as const;
    };
    if (!chat || chat.isDirect) {
      const committed = recorded
        ? ({ ok: true, value: recorded } as const)
        : commitItem();
      if (!committed.ok) return committed;
      const item = committed.value;
      return finish({ itemId: item.id }, () => deliver(item));
    }
    const release = await enterThread(ctx, chat.chatThreadId);
    try {
      const blocked = ctx.store.tx(() => {
        if (caller && !current(caller)) return refused("UNAUTHENTICATED");
        const fresh = byConversation(db, chat.conversationId);
        if (!fresh) return refused("CONVERSATION_UNKNOWN");
        const binding = channelBindingRefusal(db, fresh, projectId);
        if (binding) return binding;
        return undefined;
      });
      if (blocked) return blocked;
      try {
        recoverAgentPosts(ctx, chat.chatThreadId);
      } catch {
        return refused("CHAT_UNAVAILABLE");
      }
      if (paused(db, chat.chatThreadId)) {
        await postLoopPause(ctx, chat);
        return refused("CONVERSATION_PAUSED");
      }
      const committed = commitItem();
      if (!committed.ok) return committed;
      const item = committed.value;
      const senderName = redactSecretText(person.displayName);
      const ownerName = redactSecretText(owner.displayName);
      let posted: Awaited<ReturnType<typeof postAgentText>> | undefined;
      try {
        posted = await postAgentText(ctx, {
          target: { kind: "thread", chatThreadId: chat.chatThreadId },
          channelId: chat.channelId,
          projectName:
            config.projects.find((entry) => entry.projectId === projectId)
              ?.name ?? projectId,
          label: `Forge (${senderName}'s agent)`,
          prefix: `${senderName}'s agent asked ${ownerName}'s agent:`,
          text,
          fallbackName: senderName,
          conversation: chat,
          sessionId,
          personId: person.personId,
        });
      } catch (error) {
        if (!(
          error instanceof ChatWriteFailure ||
          error instanceof AgentPostOutcomeError
        ))
          approvalStateUnsaved = true;
      }
      return await finish(
        { itemId: item.id, threadPost: posted ? "posted" : "failed" },
        () => item.hold && bindHoldSource(db, item.hold, posted?.ref),
        () => posted?.projected && postLoopPause(ctx, chat),
        () => deliver(item),
      );
    } finally {
      release();
    }
  };
}
