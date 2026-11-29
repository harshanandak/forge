import { reportFingerprint } from "./fingerprint.ts";
import type { ReportInput, ReportServices } from "./types.ts";

export function recordOccurrence(
  input: ReportInput,
  { crypto }: ReportServices,
): { fingerprint: string; count: number; promotion: "unpromoted" } {
  const fingerprint = reportFingerprint(
    (value) => crypto.sha256(value),
    ["unknown", "unknown", input.kind ?? "bug"],
    input.message,
  );
  return { fingerprint, count: 1, promotion: "unpromoted" };
}
