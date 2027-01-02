import { FIELD_REPORT_SCHEMA } from "../../../field-reports/src/contract.ts";
import { onAbort } from "../../contract/abort.ts";
import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import {
  REPORT_POST_MAX_RESPONSE_BYTES,
  REPORT_POST_TIMEOUT_MS,
  type HttpPost,
  type ReportPostInput,
  type ReportPostOutcome,
} from "../../ports/http-post.ts";
import { record } from "../../surface/dispatch.ts";
import { defaultCloudFetch } from "./index.ts";
import { invalid, validateOrigin } from "./origin.ts";

export interface ReportPostRequestInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly redirect: "manual";
  readonly signal: AbortSignal;
}

export type ReportPostRequest = (
  url: string,
  init: ReportPostRequestInit,
) => Promise<Response>;

export interface ReportPostOptions {
  readonly origin: string;
  readonly request?: ReportPostRequest;
  readonly timeoutMs?: number;
}

const defaultRequest: ReportPostRequest = (url, init) =>
  defaultCloudFetch(url, { ...init, redirect: "manual" });

const ERROR_KIND: Readonly<Record<number, string>> = {
  400: "invalid_batch",
  404: "not_found",
  405: "method_not_allowed",
  409: "batch_conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  429: "quota_exceeded",
};

type ReadResult =
  | { readonly done: true; readonly value?: undefined }
  | { readonly done: false; readonly value: Uint8Array };

async function readBounded(
  response: Response,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
  const offAbort = onAbort(signal, cancel);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new Error("aborted");
      const chunk: ReadResult = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > REPORT_POST_MAX_RESPONSE_BYTES) return null;
      chunks.push(chunk.value);
    }
  } finally {
    offAbort();
    cancel();
  }
  if (signal.aborted) throw new Error("aborted");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function parseBounded(bytes: Uint8Array) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return record(parseJsonWithUniqueNames(text));
  } catch {
    return undefined;
  }
}

function boundedRetryAfter(response: Response): string | null {
  const raw = response.headers.get("retry-after")?.trim();
  return raw && raw.length <= 64 && /^[ -~]+$/u.test(raw) ? raw : null;
}

export function createReportPost(options: ReportPostOptions): HttpPost {
  const origin = validateOrigin(options.origin);
  const send = options.request ?? defaultRequest;
  const timeoutMs = options.timeoutMs ?? REPORT_POST_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw invalid("report post timeout must be positive");
  const post = async (input: ReportPostInput): Promise<ReportPostOutcome> => {
    if (
      typeof input.body !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(input.day) ||
      !/^[0-9a-f]{64}$/u.test(input.digest)
    )
      return { kind: "protocol" };
    if (input.signal?.aborted) return { kind: "cancelled" };
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal =
      input.signal === undefined
        ? deadline
        : AbortSignal.any([input.signal, deadline]);
    try {
      signal.throwIfAborted();
      const response = await send(`${origin}/v1/batches`, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          accept: "application/json",
        },
        body: input.body,
        redirect: "manual",
        signal,
      });
      const status = response.status;
      if (status >= 300 && status < 400) {
        void response.body?.cancel().catch(() => undefined);
        return { kind: "protocol" };
      }
      const bytes = await readBounded(response, signal);
      if (status >= 500 && status < 600) return { kind: "retryable" };
      if (bytes === null) return { kind: "protocol" };
      const parsed = parseBounded(bytes);
      if (status === 200) {
        if (
          response.headers.get("x-forge-field-reports") !==
            FIELD_REPORT_SCHEMA ||
          parsed === undefined ||
          Object.keys(parsed).length !== 2 ||
          parsed.day !== input.day ||
          parsed.digest !== input.digest
        )
          return { kind: "protocol" };
        return { kind: "acknowledged", day: input.day, digest: input.digest };
      }
      const kind = ERROR_KIND[status];
      if (
        kind === undefined ||
        parsed === undefined ||
        Object.keys(parsed).length !== 1 ||
        parsed.error !== kind
      )
        return { kind: "protocol" };
      if (status === 429)
        return {
          kind: "quota_exceeded",
          retryAfter: boundedRetryAfter(response),
        };
      return { kind } as ReportPostOutcome;
    } catch {
      return input.signal?.aborted
        ? { kind: "cancelled" }
        : { kind: "retryable" };
    }
  };
  return { post };
}
