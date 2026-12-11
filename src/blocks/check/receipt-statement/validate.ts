import {
  CLASSIFICATIONS,
  DIGEST_ALGORITHMS,
  GIT_HEX_PATTERN,
  SHA256_DIGEST_PATTERN,
  SHA256_HEX_PATTERN,
  isClassification,
  isRecord,
  isTimestamp,
  isVerdict,
} from "./rules.ts";
import { PREDICATE_TYPE, STATEMENT_TYPE } from "./types.ts";
import type { ReceiptStatement } from "./types.ts";

export type StatementValidation =
  | { readonly ok: true; readonly value: ReceiptStatement }
  | { readonly ok: false; readonly errors: readonly string[] };

const STATEMENT_KEYS: readonly string[] = [
  "_type",
  "subject",
  "predicateType",
  "predicate",
];

const SUBJECT_KEYS: readonly string[] = ["name", "digest"];

const CHECK_KEYS: readonly string[] = ["name", "status"];

const REQUIRED_PREDICATE_KEYS: readonly string[] = [
  "verdict",
  "checks",
  "classification",
  "verifiedAt",
  "receiptId",
  "reason",
  "inputsDigest",
];

const PREDICATE_KEYS: readonly string[] = [
  "verdict",
  "checks",
  "policyDigest",
  "producerPins",
  "actor",
  "model",
  "riskTier",
  "classification",
  "issueId",
  "verifiedAt",
  "receiptId",
  "reason",
  "inputsDigest",
];

function checkKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  required: readonly string[],
  label: string,
  errors: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) errors.push(`${label}.${key} is not allowed`);
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      errors.push(`${label}.${key} is required`);
    }
  }
}

function checkText(value: unknown, label: string, errors: string[]): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push(`${label} must be a non-empty string`);
  }
}

const MAX_SUBJECTS = 256;
const MAX_SUBJECT_NAME_LENGTH = 500;
const MAX_PRODUCER_PINS = 256;
const MAX_PRODUCER_PIN_LENGTH = 500;

function validateSubjects(value: unknown, errors: string[]): void {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push("subject must be a non-empty array");
    return;
  }
  if (value.length > MAX_SUBJECTS) {
    errors.push("subject exceeds the subject limit");
    return;
  }
  const names = new Set<string>();
  for (const [index, entry] of value.entries()) {
    const label = `subject[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    checkKeys(entry, SUBJECT_KEYS, SUBJECT_KEYS, label, errors);
    checkText(entry.name, `${label}.name`, errors);
    if (
      typeof entry.name === "string" &&
      entry.name.length > MAX_SUBJECT_NAME_LENGTH
    ) {
      errors.push(`${label}.name exceeds the schema limit`);
    }
    if (typeof entry.name === "string") {
      if (names.has(entry.name)) {
        errors.push(`${label}.name is duplicated: ${entry.name}`);
      }
      names.add(entry.name);
    }
    if (!isRecord(entry.digest)) {
      errors.push(`${label}.digest must be an object`);
      continue;
    }
    const digestKeys = Object.keys(entry.digest);
    if (digestKeys.length === 0) {
      errors.push(`${label}.digest must name an algorithm`);
    }
    for (const key of digestKeys) {
      if (!(DIGEST_ALGORITHMS as readonly string[]).includes(key)) {
        errors.push(`${label}.digest.${key} algorithm is not allowed`);
        continue;
      }
      const digestValue: unknown = entry.digest[key];
      const valid =
        typeof digestValue === "string" &&
        (key === "sha256"
          ? SHA256_HEX_PATTERN.test(digestValue)
          : GIT_HEX_PATTERN.test(digestValue));
      if (!valid) {
        errors.push(`${label}.digest.${key} must be lowercase hex`);
      }
    }
  }
}

function validateChecks(
  predicate: Readonly<Record<string, unknown>>,
  errors: string[],
): void {
  const value: unknown = predicate.checks;
  if (!Array.isArray(value)) {
    errors.push("predicate.checks must be an array");
    return;
  }
  if (value.length > 256) {
    errors.push("predicate.checks exceeds the limit");
  }
  for (const [index, entry] of value.entries()) {
    const label = `predicate.checks[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`);
      continue;
    }
    checkKeys(entry, CHECK_KEYS, CHECK_KEYS, label, errors);
    checkText(entry.name, `${label}.name`, errors);
    if (!isVerdict(entry.status)) {
      errors.push(`${label}.status is not a known verdict`);
    }
  }
  if (
    predicate.verdict === "PASS" &&
    (value.length === 0 ||
      value.some(
        (entry: unknown) => !isRecord(entry) || entry.status !== "PASS",
      ))
  ) {
    errors.push("predicate.checks: all checks must pass for PASS");
  }
}

function validatePredicate(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push("predicate must be an object");
    return;
  }
  checkKeys(
    value,
    PREDICATE_KEYS,
    REQUIRED_PREDICATE_KEYS,
    "predicate",
    errors,
  );
  if (Object.hasOwn(value, "verdict") && !isVerdict(value.verdict)) {
    errors.push("predicate.verdict is not a known verdict");
  }
  if (Object.hasOwn(value, "checks")) validateChecks(value, errors);
  if (
    Object.hasOwn(value, "classification") &&
    !isClassification(value.classification)
  ) {
    errors.push(
      `predicate.classification must be one of: ${CLASSIFICATIONS.join(", ")}`,
    );
  }
  if (Object.hasOwn(value, "verifiedAt") && !isTimestamp(value.verifiedAt)) {
    errors.push("predicate.verifiedAt must be an RFC 3339 timestamp");
  }
  if (Object.hasOwn(value, "receiptId")) {
    checkText(value.receiptId, "predicate.receiptId", errors);
  }
  if (Object.hasOwn(value, "reason")) {
    checkText(value.reason, "predicate.reason", errors);
  }
  if (
    Object.hasOwn(value, "inputsDigest") &&
    !(
      typeof value.inputsDigest === "string" &&
      SHA256_DIGEST_PATTERN.test(value.inputsDigest)
    )
  ) {
    errors.push("predicate.inputsDigest must be a sha256 digest");
  }
  if (
    Object.hasOwn(value, "policyDigest") &&
    !(
      typeof value.policyDigest === "string" &&
      SHA256_DIGEST_PATTERN.test(value.policyDigest)
    )
  ) {
    errors.push("predicate.policyDigest must be a sha256 digest");
  }
  if (Object.hasOwn(value, "producerPins")) {
    const pins: unknown = value.producerPins;
    if (!Array.isArray(pins) || pins.length === 0) {
      errors.push("predicate.producerPins must be a non-empty array");
    } else {
      if (pins.length > MAX_PRODUCER_PINS) {
        errors.push("predicate.producerPins exceeds the limit");
      }
      for (const [index, pin] of pins.entries()) {
        checkText(pin, `predicate.producerPins[${index}]`, errors);
        if (typeof pin === "string" && pin.length > MAX_PRODUCER_PIN_LENGTH) {
          errors.push(
            `predicate.producerPins[${index}] exceeds the length limit`,
          );
        }
      }
    }
  }
  for (const key of ["actor", "model", "issueId"] as const) {
    if (Object.hasOwn(value, key)) {
      checkText(value[key], `predicate.${key}`, errors);
    }
  }
  if (
    Object.hasOwn(value, "riskTier") &&
    value.riskTier !== 0 &&
    value.riskTier !== 1 &&
    value.riskTier !== 2
  ) {
    errors.push("predicate.riskTier must be 0, 1 or 2");
  }
}

export function validateStatement(value: unknown): StatementValidation {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: ["statement must be an object"] };
  }
  checkKeys(value, STATEMENT_KEYS, STATEMENT_KEYS, "statement", errors);
  if (value._type !== STATEMENT_TYPE) {
    errors.push(`statement._type must be ${STATEMENT_TYPE}`);
  }
  if (value.predicateType !== PREDICATE_TYPE) {
    errors.push(`statement.predicateType must be ${PREDICATE_TYPE}`);
  }
  if (Object.hasOwn(value, "subject")) {
    validateSubjects(value.subject, errors);
  }
  if (Object.hasOwn(value, "predicate")) {
    validatePredicate(value.predicate, errors);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: value as unknown as ReceiptStatement };
}

export function isReceiptStatement(value: unknown): value is ReceiptStatement {
  return validateStatement(value).ok;
}
