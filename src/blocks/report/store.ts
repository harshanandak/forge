import type { BatchEntry } from "../../ports/state.ts";
import { FINGERPRINT_VERSION, reportFingerprint } from "./fingerprint.ts";
import { redactReport } from "./redact.ts";
import {
  detailKeys,
  type ReportDetail,
  type ReportInput,
  type ReportServices,
} from "./types.ts";

const SUMMARY_LIMIT = 300;
const UNKNOWN = "unknown";
const AUTO_RATE_CAP_MS = 60_000;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const OS = /^(linux|darwin|win32|freebsd|aix|openbsd|sunos|android)$/;
const HARNESS = /^(cli|mcp)$/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const OPERATION_NAME_LIMIT = 43;
const ERROR_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
const OPERATION_NAME =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const CORE_ERROR_CODES: ReadonlySet<string> = new Set([
  "INPUT_INVALID",
  "INPUT_CONFLICT",
  "OUTPUT_INVALID",
  "UNKNOWN_COMMAND",
  "CONTEXT_MISSING",
  "REVISION_CONFLICT",
  "LEASE_HELD",
  "LEASE_STALE",
  "LEASE_NOT_HELD",
  "LEASE_EXPIRED",
  "ADMISSION_REQUIRED",
  "GRANT_REQUIRED",
  "NOUN_COLLISION",
  "NAME_RESERVED",
  "PROVIDER_MISSING",
  "BINDING_AMBIGUOUS",
  "INTERFACE_INCOMPATIBLE",
  "BLOCK_EXECUTION_FAILED",
  "INVOCATION_TIMEOUT",
  "INVOCATION_CANCELLED",
  "SERVICE_EXPIRED",
  "PROCESS_CLEANUP_FAILED",
  "CONTAINMENT_UNAVAILABLE",
  "PROCESS_LIMIT_EXCEEDED",
  "EFFECT_UNCERTAIN",
  "RESULT_UNKNOWN",
  "LIMIT_EXCEEDED",
  "STORE_NEWER",
  "UNAVAILABLE",
  "INTERNAL",
]);

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value;
}

function previousOccurrence(
  value: unknown,
  expectedFingerprint: string,
): {
  count: number;
  firstSeen: string;
  lastSeen: string;
} {
  const fields = value as {
    fingerprint?: unknown;
    count?: unknown;
    firstSeen?: unknown;
    lastSeen?: unknown;
  } | null;
  const { fingerprint, count, firstSeen, lastSeen } = fields ?? {};
  if (fingerprint !== undefined && fingerprint !== expectedFingerprint)
    throw new Error("Report fingerprint does not match key");
  if (
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count === Number.MAX_SAFE_INTEGER ||
    !validTimestamp(firstSeen) ||
    !validTimestamp(lastSeen) ||
    lastSeen < firstSeen
  )
    throw new Error("Report count or timestamps are invalid");
  return { count, firstSeen, lastSeen };
}

export interface PreparedOccurrence extends BatchEntry {
  value: ReturnType<typeof previousOccurrence> &
    ReportDetail & {
      v: 1;
      fingerprintVersion: typeof FINGERPRINT_VERSION;
      fingerprint: string;
      kind: NonNullable<ReportInput["kind"]>;
      op: string;
      code: string;
      summary: string;
      context: Record<"forgeVersion" | "os" | "harness", string>;
    };
}

type PreparedCapture = PreparedOccurrence & { readonly capped: boolean };

export class DetailLimit extends Error {}

function privateFields(
  input: ReportInput,
  state: ReportServices["state"],
  fingerprint: string,
  saved: unknown,
) {
  const fields: ReportDetail = {};
  if (!detailKeys.some((key) => input[key] !== undefined)) {
    for (const key of detailKeys) {
      const value = (saved as ReportDetail | null)?.[key];
      if (typeof value === "string") fields[key] = value;
    }
    return fields;
  }
  let total = 0;
  let rawTotal = 0;
  for (const key of detailKeys) {
    const raw = input[key];
    if (raw === undefined) continue;
    if (!raw.isWellFormed() || Array.from(raw).length > 8192)
      throw new DetailLimit();
    const masked = redactReport(raw, state.host.labels, true);
    rawTotal += Array.from(raw).length;
    const size = Array.from(masked).length;
    total += size;
    if (size > 8192 || rawTotal > 16384 || total > 16384)
      throw new DetailLimit();
    fields[key] = masked;
  }
  if (total) {
    for (const row of state.list!("fp1:")) {
      if (row.key === fingerprint) continue;
      for (const key of detailKeys) {
        const value = (row.value as ReportDetail | null)?.[key];
        if (typeof value === "string") total += Array.from(value).length;
      }
      if (total > 1_048_576) throw new DetailLimit();
    }
  }
  return fields;
}

function prepareOccurrence(
  input: ReportInput,
  { state, crypto }: ReportServices,
  prefetched?: { readonly record: ReturnType<ReportServices["state"]["get"]> },
): PreparedCapture {
  const { labels, context } = state.host;
  const { forgeVersion = "", os = "", harness = "" } = context;
  const kind = input.kind ?? "bug";
  const op =
    input.op !== undefined &&
    input.op.length <= OPERATION_NAME_LIMIT &&
    OPERATION_NAME.test(input.op)
      ? input.op
      : UNKNOWN;
  const code =
    input.code !== undefined &&
    (CORE_ERROR_CODES.has(input.code) ||
      (kind === "friction" &&
        input.code.length <= 64 &&
        ERROR_CODE.test(input.code)))
      ? input.code
      : UNKNOWN;
  const redacted = redactReport(input.message, labels);
  const fingerprint = reportFingerprint(
    (value) => crypto.sha256(value),
    [op, code, kind],
    redacted,
  );
  const now = state.host.now();
  const at = new Date(now).toISOString();
  if (!TIMESTAMP.test(at)) throw new Error("Report timestamp is invalid");
  const previous = prefetched ? prefetched.record : state.get(fingerprint);
  const validated = previous && previousOccurrence(previous.value, fingerprint);
  const capped =
    input.auto === true &&
    validated !== undefined &&
    Math.abs(now - Date.parse(validated.lastSeen)) < AUTO_RATE_CAP_MS;
  const count = (validated?.count ?? 0) + (capped ? 0 : 1);
  return {
    key: fingerprint,
    value: {
      v: 1,
      fingerprintVersion: FINGERPRINT_VERSION,
      fingerprint,
      kind,
      op,
      code,
      ...privateFields(input, state, fingerprint, validated && previous?.value),
      summary: Array.from(redacted).slice(0, SUMMARY_LIMIT).join(""),
      context: {
        forgeVersion: VERSION.test(forgeVersion) ? forgeVersion : UNKNOWN,
        os: OS.test(os) ? os : UNKNOWN,
        harness: HARNESS.test(harness) ? harness : UNKNOWN,
      },
      count,
      firstSeen:
        validated && validated.firstSeen < at ? validated.firstSeen : at,
      lastSeen:
        input.auto === true
          ? at
          : validated && validated.lastSeen > at
            ? validated.lastSeen
            : at,
    },
    expectRevision: previous?.revision ?? 0,
    capped,
  };
}

function isRevisionConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const detail = (error as { error?: { code?: unknown } }).error;
  return detail?.code === "REVISION_CONFLICT";
}

function writeOccurrence(
  input: ReportInput,
  services: ReportServices,
  write: (prepared: PreparedCapture) => void,
  canRetry: () => boolean = () => true,
): { fingerprint: string; count: number; promotion: "unpromoted" } {
  let prefetched:
    { readonly record: ReturnType<ReportServices["state"]["get"]> } | undefined;
  for (let attempt = 0; ; attempt += 1) {
    const prepared = prepareOccurrence(input, services, prefetched);
    const { key, value, expectRevision, capped } = prepared;
    try {
      write(prepared);
      return { fingerprint: key, count: value.count, promotion: "unpromoted" };
    } catch (error) {
      if (attempt > 0 || capped || !canRetry() || !isRevisionConflict(error))
        throw error;
      const latest = services.state.get(key);
      if ((latest?.revision ?? 0) === expectRevision) throw error;
      prefetched = { record: latest };
    }
  }
}

export function recordOccurrence(
  input: ReportInput,
  services: ReportServices,
): { fingerprint: string; count: number; promotion: "unpromoted" } {
  let retry = false;
  return writeOccurrence(
    input,
    services,
    ({ capped, ...occurrence }) => {
      if (capped) return;
      retry = false;
      const outcome = services.state.host.saveDebug?.(occurrence);
      if (outcome === "saved") return;
      retry = outcome === undefined || outcome === "not-attempted";
      services.state.put(occurrence.key, occurrence.value, {
        expectRevision: occurrence.expectRevision,
      });
    },
    () => retry,
  );
}

export function recordOccurrenceWith(
  input: ReportInput,
  services: ReportServices,
  extra: readonly BatchEntry[],
): { fingerprint: string; count: number; promotion: "unpromoted" } {
  return writeOccurrence(input, services, ({ capped, ...occurrence }) => {
    const entries = capped ? extra : [occurrence, ...extra];
    services.state.putMany?.(entries);
  });
}
