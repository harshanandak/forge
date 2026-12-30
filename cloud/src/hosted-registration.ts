import type { HostedRecordFamily } from "../../src/contract/hosted-records.ts";
import { hostedBlocks } from "../../src/blocks/cloud/hosted.ts";
import { hostedMemory } from "../../src/blocks/memory/hosted.ts";
import type { BlockFamily, MemoryFamily } from "../../src/hosted/families.ts";
const families: { memory?: MemoryFamily; block?: BlockFamily } = {
  memory: hostedMemory,
  block: hostedBlocks,
};
export const ORIENT_AND_CLAIM_OP = "cloud.orient-and-claim";
import * as routing from "../../src/blocks/routing/hosted.ts";
import * as report from "../../src/blocks/report/hosted.ts";
import { routingStorage } from "./hosted-routing-store.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";

export const createSqliteHostedRoutingStore = (
  db: SqlDatabase,
  epoch: string,
) =>
  routingStorage(
    db,
    epoch,
    routing.canonicalHostedRoutingJson,
    routing.HOSTED_ROUTING_BODY_BYTES,
  );

export type SubmitFeedbackRequest = Omit<
  report.SubmitFeedbackRequest,
  "fetchFn"
> & { readonly fetchFn?: typeof fetch };
export const submitFeedback = (
  input: unknown,
  request: SubmitFeedbackRequest,
) =>
  report.submitFeedback(input, {
    ...request,
    fetchFn: request.fetchFn ?? fetch,
  });
export const FEEDBACK_TOOL = report.FEEDBACK_TOOL;

export function registerHosted(enabled: {
  readonly memory?: boolean;
  readonly blocks?: boolean;
  readonly routing: boolean;
  readonly feedback: boolean;
}) {
  const feedback = enabled.feedback
    ? {
        tool: FEEDBACK_TOOL,
        run: async (input: unknown, request: SubmitFeedbackRequest) =>
          report.feedbackResponse(await submitFeedback(input, request)),
      }
    : undefined;
  const memoryCommands = families.memory?.commands ?? [];
  const blockCommands = families.block?.commands ?? [];
  const actions = Object.values(families).flatMap(
    (family: HostedRecordFamily) => Object.entries(family.actions),
  );
  const cloudTools = families.block?.tools ?? [];
  return {
    records<K extends keyof typeof families>(
      key: K,
    ): NonNullable<(typeof families)[K]> {
      const family = families[key];
      if (!family) throw new Error("Unavailable record family");
      return family;
    },
    outcomeCheck: (op: string | undefined) =>
      actions.find(([name]) => name === op)?.[1].outcomeValid,
    outcomeOperation: (result: unknown) =>
      actions.find(([, action]) => action.outcomeValid(result))?.[0],
    operation: (op: string) =>
      families.memory?.operations[op] ?? families.block?.operations[op],
    memoryCommands: enabled.memory ? memoryCommands : [],
    memoryTools: enabled.memory ? (families.memory?.tools ?? []) : [],
    blocks: families.block !== undefined && enabled.blocks === true,
    blockCommands: enabled.blocks ? blockCommands : [],
    blockTools: cloudTools.filter(
      (tool) =>
        (enabled.blocks && blockCommands.includes(tool.op)) ||
        (enabled.memory && memoryCommands.includes(tool.op)) ||
        families.block?.sharedCommands.includes(tool.op),
    ),
    routingRecords: createSqliteHostedRoutingStore,
    routing: enabled.routing
      ? {
          resolve: routing.resolveHostedRoute,
          refresh: routing.refreshHostedRoutingInput,
        }
      : undefined,
    submission: feedback,
    structuredError: (op: string) => op === feedback?.tool.op,
    reserved: [
      FEEDBACK_TOOL,
      ...cloudTools,
      ...(families.memory?.tools ?? []),
    ].flatMap((tool) => [tool.name, tool.op]),
    tools: feedback ? [feedback.tool] : [],
  };
}

export const hosted = registerHosted({
  routing: true,
  feedback: true,
  blocks: true,
  memory: true,
});
export const BLOCK_TOOLS = hosted.blockTools;
export const MEMORY_TOOLS = hosted.memoryTools;
