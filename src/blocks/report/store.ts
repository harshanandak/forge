import errorSchema from "../../../schemas/error.json" with { type: "json" };
import { parseOperationName } from "../../contract/naming.ts";
import type { BatchEntry } from "../../ports/state.ts";
import { FINGERPRINT_VERSION, reportFingerprint } from "./fingerprint.ts";
import { redactReport } from "./redact.ts";
import type { ReportInput, ReportServices } from "./types.ts";

const SUMMARY_LIMIT = 300;
const UNKNOWN = "unknown";
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const OS = /^(linux|darwin|win32|freebsd|aix|openbsd|sunos|android)$/;
const HARNESS = /^(cli|mcp)$/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const CODES = new Set<string>(errorSchema.$defs.CoreErrorCode.enum);

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value;
}

function previousOccurrence(value: unknown): {
  count: number;
  firstSeen: string;
  lastSeen: string;
} {
  const fields = value as {
    count?: unknown;
    firstSeen?: unknown;
    lastSeen?: unknown;
  } | null;
  const { count, firstSeen, lastSeen } = fields ?? {};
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
  value: ReturnType<typeof previousOccurrence> & {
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

function prepareOccurrence(
  input: ReportInput,
  { state, crypto }: ReportServices,
): PreparedOccurrence {
  const { labels, context } = state.host;
  const { forgeVersion = "", os = "", harness = "" } = context;
  const kind = input.kind ?? "bug";
  const op =
    input.op !== undefined && parseOperationName(input.op) ? input.op : UNKNOWN;
  const code =
    input.code !== undefined && CODES.has(input.code) ? input.code : UNKNOWN;
  const redacted = redactReport(input.message, labels);
  const fingerprint = reportFingerprint(
    (value) => crypto.sha256(value),
    [op, code, kind],
    redacted,
  );
  const at = new Date(state.host.now()).toISOString();
  if (!TIMESTAMP.test(at)) throw new Error("Report timestamp is invalid");
  const previous = state.get(fingerprint);
  const validated = previous && previousOccurrence(previous.value);
  const count = (validated?.count ?? 0) + 1;
  return {
    key: fingerprint,
    value: {
      v: 1,
      fingerprintVersion: FINGERPRINT_VERSION,
      fingerprint,
      kind,
      op,
      code,
      summary: Array.from(redacted).slice(0, SUMMARY_LIMIT).join(""),
      context: {
        forgeVersion: VERSION.test(forgeVersion) ? forgeVersion : UNKNOWN,
        os: OS.test(os) ? os : UNKNOWN,
        harness: HARNESS.test(harness) ? harness : UNKNOWN,
      },
      count,
      firstSeen: validated?.firstSeen ?? at,
      lastSeen: validated && validated.lastSeen > at ? validated.lastSeen : at,
    },
    expectRevision: previous?.revision ?? 0,
  };
}

export function recordOccurrence(
  input: ReportInput,
  services: ReportServices,
): { fingerprint: string; count: number; promotion: "unpromoted" } {
  const occurrence = prepareOccurrence(input, services);
  const { key, value, expectRevision } = occurrence;
  if (!services.state.host.saveDebug?.(occurrence))
    services.state.put(key, value, { expectRevision });
  return { fingerprint: key, count: value.count, promotion: "unpromoted" };
}
