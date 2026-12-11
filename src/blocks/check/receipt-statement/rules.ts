import type { Classification, SubjectDigestAlgorithm } from "./types.ts";
import type { CheckStatus } from "../types.ts";
import { isRfc3339DateTime } from "../../../contract/schema.ts";

export const VERDICTS: readonly CheckStatus[] = [
  "PASS",
  "FAIL",
  "INCOMPLETE",
  "NOT_EXECUTED",
];

export const CLASSIFICATIONS: readonly Classification[] = [
  "public",
  "team",
  "internal",
  "secret-denied",
];

export const DIGEST_ALGORITHMS: readonly SubjectDigestAlgorithm[] = [
  "sha256",
  "gitCommit",
  "gitTree",
];

export const SHA256_DIGEST_PATTERN: RegExp = /^sha256:[0-9a-f]{64}$/;

export const SHA256_HEX_PATTERN: RegExp = /^[0-9a-f]{64}$/;

export const GIT_HEX_PATTERN: RegExp = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const TIMESTAMP_PATTERN: RegExp =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

export function isRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isVerdict(value: unknown): value is CheckStatus {
  return (
    typeof value === "string" && (VERDICTS as readonly string[]).includes(value)
  );
}

export function isClassification(value: unknown): value is Classification {
  return (
    typeof value === "string" &&
    (CLASSIFICATIONS as readonly string[]).includes(value)
  );
}

export function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    TIMESTAMP_PATTERN.test(value) &&
    isRfc3339DateTime(value)
  );
}

export function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
