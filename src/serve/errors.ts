import { isCloudRefusalReasonId } from "../blocks/work/cloud-refusal.ts";
import { ForgeFailure } from "../contract/failure.ts";

export const STATUS: Readonly<Record<string, number>> = {
  INPUT_INVALID: 400,
  CONTEXT_MISSING: 400,
  NOT_FOUND: 404,
  UNKNOWN_COMMAND: 404,
  INTERNAL: 500,
  UNAVAILABLE: 503,
  QUOTA_EXHAUSTED: 503,
  STORAGE_LIMIT_EXCEEDED: 503,
  INPUT_CONFLICT: 409,
  APPROVAL_REQUIRED: 409,
  REVISION_CONFLICT: 409,
  DUMP_TOO_LARGE: 413,
  DUMP_CHANGED: 409,
  RESTORE_INVALID_ROW: 400,
  RESTORE_TARGET_NOT_EMPTY: 409,
  RESTORE_TOO_LARGE: 413,
  AUTH_REQUIRED: 401,
  AUTH_INVALID: 401,
  AUTH_REVOKED: 401,
  AUTH_EXPIRED: 401,
  AUTH_DEVICE_MISMATCH: 403,
  AUTH_FORBIDDEN: 403,
  AUTH_CONFIG_UNAVAILABLE: 503,
  RECEIPT_REQUIRED: 400,
  RECEIPT_INVALID: 400,
  RECEIPT_HEAD_MISMATCH: 409,
  PR_NOT_MERGED: 409,
  CLAIM_BLOCKED: 409,
  LEASE_HELD: 409,
  LEASE_STALE: 409,
  LEASE_NOT_HELD: 409,
  LEASE_EXPIRED: 409,
};

export interface ServeReply {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly stream?: ReadableStream<Uint8Array>;
}

export const fail = (code: string, message: string): ForgeFailure =>
  new ForgeFailure({ code, message, retry: "never" });

export const statusOf = (code: string): number => STATUS[code] ?? 500;

export function refusal(
  code: string,
  message: string,
  state = false,
): ServeReply {
  const error = { code, message, retry: "never" };
  return {
    status: statusOf(code),
    body: state
      ? { ok: false, status: "FAIL", error, warnings: [] }
      : { ok: false, error },
  };
}

export const unknownCommand = (state = false): ServeReply =>
  refusal("UNKNOWN_COMMAND", "Routes are /p/<projectId>/<route>", state);

export const fromFailure = (
  error: ForgeFailure,
  state = false,
): ServeReply => ({
  status: statusOf(error.error.code),
  body: state
    ? { ok: false, status: "FAIL", error: error.error, warnings: [] }
    : {
        ok: false,
        error: isCloudRefusalReasonId(error.reasonId)
          ? { ...error.error, reasonId: error.reasonId }
          : error.error,
      },
});

export class RenewalUnavailable extends ForgeFailure {
  constructor() {
    console.error('{"event":"serve.renewal_unavailable"}');
    super({
      code: "UNAVAILABLE",
      message: "Renewal temporarily unavailable",
      retry: "safe",
    });
  }
}
