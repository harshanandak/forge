import { FINGERPRINT_VERSION, reportFingerprint } from "./fingerprint.ts";
import { redactReport } from "./redact.ts";
import type { ReportInput, ReportServices } from "./types.ts";

const SUMMARY_LIMIT = 300;
const UNKNOWN = "unknown";
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const OS = /^(linux|darwin|win32|freebsd|aix|openbsd|sunos|android)$/;
const HARNESS = /^(cli|mcp)$/;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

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

export function recordOccurrence(
  input: ReportInput,
  { state, crypto }: ReportServices,
): { fingerprint: string; count: number; promotion: "unpromoted" } {
  const { labels, context } = state.host;
  const { forgeVersion = "", os = "", harness = "" } = context;
  const kind = input.kind ?? "bug";
  const redacted = redactReport(input.message, labels);
  const fingerprint = reportFingerprint(
    (value) => crypto.sha256(value),
    [UNKNOWN, UNKNOWN, kind],
    redacted,
  );
  const at = new Date(state.host.now()).toISOString();
  if (!TIMESTAMP.test(at)) throw new Error("Report timestamp is invalid");
  const previous = state.get(fingerprint);
  const validated = previous && previousOccurrence(previous.value);
  const count = (validated?.count ?? 0) + 1;
  state.put(
    fingerprint,
    {
      v: 1,
      fingerprintVersion: FINGERPRINT_VERSION,
      fingerprint,
      kind,
      op: UNKNOWN,
      code: UNKNOWN,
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
    { expectRevision: previous?.revision ?? 0 },
  );
  return { fingerprint, count, promotion: "unpromoted" };
}
