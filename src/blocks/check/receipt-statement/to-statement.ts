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
  nonEmptyText,
} from "./rules.ts";
import { PREDICATE_TYPE, STATEMENT_TYPE } from "./types.ts";
import type {
  Classification,
  ReceiptCheck,
  ReceiptPredicate,
  ReceiptStatement,
  ReceiptStatementContext,
  ReceiptSubject,
  RiskTier,
  SubjectDigestAlgorithm,
} from "./types.ts";
import type { CheckReceipt, CheckStatus } from "../types.ts";

const MAX_CHECKS = 256;
const MAX_SUBJECTS = 256;
const MAX_TEXT_LENGTH = 500;
const MAX_PRODUCER_PINS = 256;

function fail(message: string): never {
  throw new Error(message);
}

function requiredText(value: unknown, label: string): string {
  const text = nonEmptyText(value);
  if (text === undefined || text.length > MAX_TEXT_LENGTH) {
    fail(`${label} must be a non-empty string`);
  }
  return text;
}

function optionalText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  const text = nonEmptyText(value);
  if (text === undefined || text.length > MAX_TEXT_LENGTH) {
    fail(`${label} must be a non-empty string`);
  }
  return text;
}

function normalizeDigestValue(
  algorithm: SubjectDigestAlgorithm,
  value: unknown,
): string {
  if (typeof value !== "string") {
    fail(`subject digest ${algorithm} must be a string`);
  }
  const lower = value.toLowerCase();
  const valid =
    algorithm === "sha256"
      ? SHA256_HEX_PATTERN.test(lower)
      : GIT_HEX_PATTERN.test(lower);
  if (!valid) {
    fail(`subject digest ${algorithm} must be lowercase hex`);
  }
  return lower;
}

function normalizeSubject(value: unknown): ReceiptSubject {
  if (!isRecord(value)) fail("subject entry must be an object");
  const name = requiredText(value.name, "subject name");
  if (!isRecord(value.digest)) fail("subject digest must be an object");
  const keys = Object.keys(value.digest);
  if (keys.length === 0) fail("subject digest must name an algorithm");
  const digest: { -readonly [key in SubjectDigestAlgorithm]?: string } = {};
  for (const key of keys) {
    if (!(DIGEST_ALGORITHMS as readonly string[]).includes(key)) {
      fail(`subject digest algorithm is not allowed: ${key}`);
    }
    const algorithm = key as SubjectDigestAlgorithm;
    digest[algorithm] = normalizeDigestValue(algorithm, value.digest[key]);
  }
  const subject: ReceiptSubject = { name, digest };
  return subject;
}

function normalizeSubjects(
  value: unknown,
): readonly ReceiptSubject[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    fail("subjects must be a non-empty array");
  }
  if (value.length > MAX_SUBJECTS) {
    fail("subjects exceeds the subject limit");
  }
  const subjects: ReceiptSubject[] = [];
  for (let index = 0; index < value.length; index += 1) {
    subjects.push(normalizeSubject(value[index]));
  }
  const names = new Set<string>();
  for (const subject of subjects) {
    if (names.has(subject.name)) {
      fail(`duplicate subject name: ${subject.name}`);
    }
    names.add(subject.name);
  }
  return subjects;
}

function deriveSubject(subject: unknown): ReceiptSubject {
  if (typeof subject !== "string" || subject.length === 0) {
    fail("receipt subject cannot be mapped to a subject digest");
  }
  const prefixed = /^sha256:([0-9a-f]{64})$/i.exec(subject);
  if (prefixed?.[1] !== undefined) {
    return {
      name: "subject",
      digest: { sha256: prefixed[1].toLowerCase() },
    };
  }
  if (/^[0-9a-f]{40}$/i.test(subject)) {
    return {
      name: "commit",
      digest: { gitCommit: subject.toLowerCase() },
    };
  }
  if (/^[0-9a-f]{64}$/i.test(subject)) {
    return {
      name: "subject",
      digest: { sha256: subject.toLowerCase() },
    };
  }
  return fail("receipt subject cannot be mapped to a subject digest");
}

function carriesDigest(
  subject: ReceiptSubject,
  derived: ReceiptSubject,
): boolean {
  return (
    (derived.digest.sha256 !== undefined &&
      subject.digest.sha256 === derived.digest.sha256) ||
    (derived.digest.gitCommit !== undefined &&
      subject.digest.gitCommit === derived.digest.gitCommit) ||
    (derived.digest.gitTree !== undefined &&
      subject.digest.gitTree === derived.digest.gitTree)
  );
}

function treeSubject(value: unknown): ReceiptSubject | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail("treeDigest must be a string");
  const lower = value.toLowerCase();
  if (!GIT_HEX_PATTERN.test(lower)) {
    fail("treeDigest must be a git tree hex digest");
  }
  return { name: "tree", digest: { gitTree: lower } };
}

function normalizePolicyDigest(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail("policyDigest must be a string");
  const trimmed = value.trim().toLowerCase();
  if (SHA256_HEX_PATTERN.test(trimmed)) return `sha256:${trimmed}`;
  if (SHA256_DIGEST_PATTERN.test(trimmed)) return trimmed;
  return fail("policyDigest must be a sha256 digest");
}

function normalizeProducerPins(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail("producerPins must be an array");
  if (value.length > MAX_PRODUCER_PINS) {
    fail("producerPins exceeds the limit");
  }
  const pins: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = value[index];
    const pin = nonEmptyText(entry);
    if (pin === undefined) fail("producerPins entries must be non-empty");
    if (pin.length > MAX_TEXT_LENGTH) {
      fail("producerPins entries exceed the length limit");
    }
    if (!seen.has(pin)) {
      seen.add(pin);
      pins.push(pin);
    }
  }
  return pins.length > 0 ? pins : undefined;
}

function normalizeRiskTier(value: unknown): RiskTier | undefined {
  if (value === undefined) return undefined;
  if (value !== 0 && value !== 1 && value !== 2) {
    fail("riskTier must be 0, 1 or 2");
  }
  return value;
}

function normalizeClassification(value: unknown): Classification {
  if (value === undefined) return "internal";
  if (!isClassification(value)) {
    fail(`classification must be one of: ${CLASSIFICATIONS.join(", ")}`);
  }
  return value;
}

function normalizeChecks(value: unknown): readonly ReceiptCheck[] {
  if (!Array.isArray(value)) fail("receipt checked must be an array");
  if (value.length > MAX_CHECKS) fail("receipt checked exceeds the limit");
  const checks: ReceiptCheck[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = value[index];
    if (!isRecord(entry)) fail("receipt checked entry must be an object");
    const name = requiredText(entry.name, "check name");
    if (!isVerdict(entry.status)) {
      fail(`unknown check status: ${String(entry.status)}`);
    }
    const status: CheckStatus = entry.status;
    checks.push({ name, status });
  }
  return checks;
}

function normalizeInputsDigest(value: unknown): string {
  if (typeof value !== "string") fail("inputsDigest must be a sha256 digest");
  const lower = value.trim().toLowerCase();
  if (!SHA256_DIGEST_PATTERN.test(lower)) {
    fail("inputsDigest must be a sha256 digest");
  }
  return lower;
}

export function toStatement(
  checkReceipt: CheckReceipt,
  context: ReceiptStatementContext = {},
): ReceiptStatement {
  const receipt: unknown = checkReceipt;
  if (!isRecord(receipt)) fail("check receipt must be an object");
  const options: unknown = context;
  const ctx: Readonly<Record<string, unknown>> =
    options === undefined
      ? {}
      : isRecord(options)
        ? options
        : fail("receipt statement context must be an object");

  if (!isVerdict(receipt.status)) {
    fail(`unknown receipt verdict: ${String(receipt.status)}`);
  }
  const verdict: CheckStatus = receipt.status;
  const checks = normalizeChecks(receipt.checked);
  if (
    verdict === "PASS" &&
    (checks.length === 0 || checks.some((check) => check.status !== "PASS"))
  ) {
    fail("PASS receipt must list at least one passed check");
  }
  const receiptId = requiredText(receipt.id, "receipt id");
  const reasonText = nonEmptyText(receipt.reason);
  if (reasonText === undefined) {
    fail("receipt reason must be a non-empty string");
  }
  const reason: string = reasonText;
  const inputsDigest = normalizeInputsDigest(receipt.inputsDigest);
  if (!isTimestamp(receipt.checkedAt)) {
    fail("receipt checkedAt must be an RFC 3339 timestamp");
  }
  const checkedAt: string = receipt.checkedAt;

  const suppliedSubjects = normalizeSubjects(ctx.subjects);
  const derivedSubject = deriveSubject(receipt.subject);
  if (
    suppliedSubjects !== undefined &&
    !suppliedSubjects.some((subject) => carriesDigest(subject, derivedSubject))
  ) {
    fail("subjects must include the receipt subject digest");
  }
  const baseSubjects: readonly ReceiptSubject[] = suppliedSubjects ?? [
    derivedSubject,
  ];
  const tree = treeSubject(ctx.treeDigest);
  if (baseSubjects.length + (tree === undefined ? 0 : 1) > MAX_SUBJECTS) {
    fail("subjects exceeds the subject limit");
  }
  const subjects: ReceiptSubject[] = [...baseSubjects];
  if (tree !== undefined) {
    if (subjects.some((subject) => subject.name === tree.name)) {
      fail(`duplicate subject name: ${tree.name}`);
    }
    subjects.push(tree);
  }

  const verifiedAtRaw =
    ctx.verifiedAt === undefined ? checkedAt : ctx.verifiedAt;
  if (!isTimestamp(verifiedAtRaw)) {
    fail("verifiedAt must be an RFC 3339 timestamp");
  }
  const verifiedAt: string = verifiedAtRaw;
  if (Date.parse(verifiedAt) < Date.parse(checkedAt)) {
    fail("verifiedAt must be at or after checkedAt");
  }

  const policyDigest = normalizePolicyDigest(ctx.policyDigest);
  const producerPins = normalizeProducerPins(ctx.producerPins);
  const actor = optionalText(ctx.actor, "actor");
  const model = optionalText(ctx.model, "model");
  const issueId = optionalText(ctx.issueId, "issueId");
  const riskTier = normalizeRiskTier(ctx.riskTier);
  const classification = normalizeClassification(ctx.classification);

  const predicate: ReceiptPredicate = {
    verdict,
    checks,
    ...(policyDigest === undefined ? {} : { policyDigest }),
    ...(producerPins === undefined ? {} : { producerPins }),
    ...(actor === undefined ? {} : { actor }),
    ...(model === undefined ? {} : { model }),
    ...(riskTier === undefined ? {} : { riskTier }),
    classification,
    ...(issueId === undefined ? {} : { issueId }),
    verifiedAt,
    receiptId,
    reason,
    inputsDigest,
  };

  return {
    _type: STATEMENT_TYPE,
    subject: subjects,
    predicateType: PREDICATE_TYPE,
    predicate,
  };
}
