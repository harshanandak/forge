import type { ChatMessageRef } from "../contract/chat.ts";
import type { CoreContext } from "./core.ts";

interface IntentInput {
  readonly intentId: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly itemIds: readonly string[];
  readonly text: string;
}

type PrepareReplyIntent = IntentInput &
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

export function createReplyIntents(_ctx: CoreContext) {
  return {
    prepare: (_input: PrepareReplyIntent): PrepareResult => ({
      status: "already_answered",
    }),
    markSending: (_id: string) => false,
    confirm: (_id: string, _ref: ChatMessageRef) => false,
    refuse: (_id: string) => false,
    markUnknown: (_id: string) => false,
    unresolved: (
      _scope: { chatThreadId: string } | { itemId: string },
    ): unknown[] => [],
  };
}
