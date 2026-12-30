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
  return {
    routingRecords: createSqliteHostedRoutingStore,
    routing: enabled.routing
      ? {
          resolve: routing.resolveHostedRoute,
          refresh: routing.refreshHostedRoutingInput,
        }
      : undefined,
    submission: feedback,
    structuredError: (op: string) => op === feedback?.tool.op,
    reserved: [FEEDBACK_TOOL].flatMap((tool) => [tool.name, tool.op]),
    tools: feedback ? [feedback.tool] : [],
  };
}

export const hosted = registerHosted({ routing: true, feedback: true });
