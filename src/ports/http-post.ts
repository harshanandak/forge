export const REPORT_POST_TIMEOUT_MS = 5_000;
export const REPORT_POST_MAX_RESPONSE_BYTES = 2_048;

export interface ReportPostInput {
  readonly body: string;
  readonly day: string;
  readonly digest: string;
  readonly signal?: AbortSignal;
}

export type ReportPostOutcome =
  | {
      readonly kind: "acknowledged";
      readonly day: string;
      readonly digest: string;
    }
  | { readonly kind: "retryable" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "quota_exceeded"; readonly retryAfter: string | null }
  | { readonly kind: "invalid_batch" }
  | { readonly kind: "payload_too_large" }
  | { readonly kind: "batch_conflict" }
  | { readonly kind: "unsupported_media_type" }
  | { readonly kind: "not_found" }
  | { readonly kind: "method_not_allowed" }
  | { readonly kind: "protocol" };

export interface HttpPost {
  post(input: ReportPostInput): Promise<ReportPostOutcome>;
}
