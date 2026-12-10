import { FIELD_REPORT_SCHEMA, publicLine } from "../src/contract.ts";

export const DAY = "2026-11-30";
export const NOW = Date.parse("2026-12-01T01:00:00Z");
export const IP = "192.0.2.23";
export const KEYRING = JSON.stringify({
  "2026-01-01": "synthetic key for unit tests only",
});

export function id(n: number): string {
  return "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
}

export function fingerprint(n: number): string {
  return "fp1:" + n.toString(16).padStart(64, "0");
}

export function payload(
  install = 1,
  fingerprints = [1],
  day = DAY,
  count = 1,
  opCounts?: Record<string, number>,
) {
  const midnight = day + "T00:00:00.000Z";
  return {
    schemaVersion: FIELD_REPORT_SCHEMA,
    installId: id(install),
    day,
    reports: fingerprints.map((fp) => ({
      fingerprint: fingerprint(fp),
      kind: "bug",
      count,
      firstSeen: midnight,
      lastSeen: midnight,
      forgeVersion: "1.2.3",
      os: "win32",
      harness: "cli",
      op: "unknown",
      code: "unknown",
      line: publicLine("bug"),
    })),
    ...(opCounts ? { usage: { day, opCounts } } : {}),
  };
}

export function request(
  body: NonNullable<RequestInit["body"]>,
  headers: Record<string, string> = {},
) {
  return new Request("https://example.invalid/v1/batches", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "CF-Connecting-IP": IP,
      ...headers,
    },
    body,
  });
}
