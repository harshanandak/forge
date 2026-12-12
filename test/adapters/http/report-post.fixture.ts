import type { ReportPostRequest } from "../../../src/adapters/http/report-post.ts";
import type {
  HttpPost,
  ReportPostInput,
  ReportPostOutcome,
} from "../../../src/ports/http-post.ts";

export class FakeReportPost implements HttpPost {
  readonly calls: ReportPostInput[] = [];
  readonly outcomes: ReportPostOutcome[];
  constructor(outcomes: ReportPostOutcome[]) {
    this.outcomes = [...outcomes];
  }
  post(input: ReportPostInput): Promise<ReportPostOutcome> {
    this.calls.push(input);
    const outcome = this.outcomes.shift();
    if (outcome === undefined) throw new Error("unscripted report post");
    return Promise.resolve(outcome);
  }
}
export interface RecordedReportRequest {
  readonly url: string;
  readonly init: Parameters<ReportPostRequest>[1];
}

export function scriptedRequest(
  handler: (
    call: RecordedReportRequest,
    index: number,
  ) => Response | Promise<Response>,
) {
  const calls: RecordedReportRequest[] = [];
  const request: ReportPostRequest = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { calls, request };
}
export function chunkStream(
  chunks: readonly Uint8Array[],
  onCancel?: () => void,
  onPull?: () => void,
) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.();
      const chunk = chunks[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() {
      onCancel?.();
    },
  });
}

export const neverResponse = (call: RecordedReportRequest) =>
  new Promise<Response>((_resolve, reject) => {
    call.init.signal.addEventListener("abort", () =>
      reject(new Error("aborted")),
    );
  });

export function stalledBody(onCancel: () => void, onStart?: () => void) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"day":'));
      onStart?.();
    },
    cancel: onCancel,
  });
}

export const enc = (text: string) => new TextEncoder().encode(text);
export const receiptBody = (day: string, digest: string) =>
  JSON.stringify({ day, digest });
export const errorBody = (error: string) => JSON.stringify({ error });
export function receiptResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
) {
  const all = { "x-forge-field-reports": "forge.field-reports/1", ...headers };
  return new Response(body, { status, headers: all });
}
