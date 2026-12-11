import {
  atOrBelowClassification,
  classificationRank,
  DEFAULT_CLASSIFICATION_LABEL,
  joinClassifications,
  type ClassificationLabel,
} from "./labels.ts";
import { compileRules, DETECTOR_RULES, type CompiledRule } from "./rules.ts";

export interface ClassifyFinding {
  readonly rule: string;
  readonly start: number;
  readonly end: number;
}

export interface ClassifyOptions {
  readonly sink?: ClassificationLabel;
  readonly declaredLabel?: ClassificationLabel;
  readonly projectDenylist?: readonly string[];
}

export interface ClassifyResult {
  readonly label: ClassificationLabel;
  readonly findings: readonly ClassifyFinding[];
  readonly rendered: string;
}

export const MAX_CLASSIFY_INPUT_LENGTH: number = 100_000;

export const MAX_DENYLIST_TERMS: number = 512;

export const REDACTED: string = "[redacted]";

const INVISIBLE_CHARS =
  /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g;
const ESCAPE_DECODE = /%([0-7][a-f\d])|\\(?:u00|x)([0-7][a-f\d])/gi;
const BASE64_BLOB = /[A-Za-z0-9+/_-]{20,}={0,2}/g;
const HEX_DIGEST = /^[0-9a-fA-F]{32,}$/;
const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const COMPILED_RULES: readonly CompiledRule[] = compileRules(
  DETECTOR_RULES,
  "gd",
);

interface RawFinding {
  readonly rule: string;
  readonly start: number;
  readonly end: number;
  readonly floor: ClassificationLabel;
}

interface MergedFinding {
  rule: string;
  start: number;
  end: number;
  floor: ClassificationLabel;
  ruleLength: number;
}

export function normalizeForClassification(text: string): string {
  return text
    .normalize("NFKC")
    .replace(INVISIBLE_CHARS, "")
    .replace(
      ESCAPE_DECODE,
      (_match, percent: string | undefined, escape: string | undefined) =>
        String.fromCharCode(Number.parseInt(percent ?? escape ?? "", 16)),
    )
    .normalize("NFKC")
    .replace(INVISIBLE_CHARS, "");
}

function trimSpanEnd(text: string, start: number, end: number): number {
  let result = end;
  while (result > start && /\s/.test(text[result - 1] ?? "")) result -= 1;
  return result;
}

function collectRuleFindings(
  text: string,
  rules: readonly CompiledRule[],
  into: RawFinding[],
): void {
  for (const compiled of rules) {
    const { definition, pattern } = compiled;
    for (const match of text.matchAll(pattern)) {
      const indices = match.indices;
      if (indices === undefined) continue;
      let span: readonly [number, number] | undefined;
      for (const group of [...definition.secretGroups, 0]) {
        const candidate = indices[group];
        if (candidate !== undefined && candidate[1] > candidate[0]) {
          span = candidate;
          break;
        }
      }
      if (span === undefined) continue;
      const end = trimSpanEnd(text, span[0], span[1]);
      if (end <= span[0]) continue;
      into.push({
        rule: definition.id,
        start: span[0],
        end,
        floor: definition.floor,
      });
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectDenylistFindings(
  text: string,
  terms: readonly string[],
  into: RawFinding[],
): void {
  for (const term of terms) {
    const cleaned = normalizeForClassification(term)
      .trim()
      .replace(/\s+/g, " ");
    if (cleaned.length < 2) continue;
    const body = cleaned.split(" ").map(escapeRegExp).join("\\s+");
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`,
      "giu",
    );
    for (const match of text.matchAll(pattern)) {
      into.push({
        rule: "project-denylist",
        start: match.index,
        end: match.index + match[0].length,
        floor: "internal",
      });
    }
  }
}

function decodeBase64Url(blob: string): string | undefined {
  const normalized = blob
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .replace(/=+$/, "");
  if (normalized.length % 4 === 1) return undefined;
  let decoded = "";
  let buffer = 0;
  let bits = 0;
  for (const character of normalized) {
    const value = BASE64_ALPHABET.indexOf(character);
    if (value < 0) return undefined;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    const byte = (buffer >> bits) & 255;
    const printable =
      byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte <= 126);
    if (!printable) return undefined;
    decoded += String.fromCharCode(byte);
  }
  return decoded.length >= 4 ? decoded : undefined;
}

const CREDENTIAL_RULES: readonly CompiledRule[] = COMPILED_RULES.filter(
  (compiled) =>
    compiled.definition.floor === "secret-denied" &&
    compiled.definition.origin !== "pii",
);

function collectEncodedFindings(text: string, into: RawFinding[]): void {
  for (const match of text.matchAll(BASE64_BLOB)) {
    const blob = match[0];
    if (HEX_DIGEST.test(blob)) continue;
    const decoded = decodeBase64Url(blob);
    if (decoded === undefined) continue;
    const inner: RawFinding[] = [];
    collectRuleFindings(decoded, CREDENTIAL_RULES, inner);
    if (inner.length === 0) continue;
    into.push({
      rule: "encoded/base64",
      start: match.index,
      end: match.index + blob.length,
      floor: "secret-denied",
    });
  }
}

function mergeFindings(raw: readonly RawFinding[]): MergedFinding[] {
  const sorted = [...raw].sort((left, right) => {
    if (left.start !== right.start) return left.start - right.start;
    if (left.end !== right.end) return right.end - left.end;
    return classificationRank(right.floor) - classificationRank(left.floor);
  });
  const merged: MergedFinding[] = [];
  for (const finding of sorted) {
    const last = merged[merged.length - 1];
    if (last === undefined || finding.start > last.end) {
      merged.push({
        rule: finding.rule,
        start: finding.start,
        end: finding.end,
        floor: finding.floor,
        ruleLength: finding.end - finding.start,
      });
      continue;
    }
    const length = finding.end - finding.start;
    if (
      length > last.ruleLength ||
      (length === last.ruleLength &&
        classificationRank(finding.floor) > classificationRank(last.floor))
    ) {
      last.rule = finding.rule;
      last.ruleLength = length;
    }
    last.end = Math.max(last.end, finding.end);
    last.floor = joinClassifications(last.floor, finding.floor);
  }
  return merged;
}

function renderForCeiling(
  text: string,
  findings: readonly MergedFinding[],
  ceiling: ClassificationLabel,
): string {
  let rendered = "";
  let cursor = 0;
  for (const finding of findings) {
    rendered += text.slice(cursor, finding.start);
    const redact =
      finding.floor === "secret-denied" ||
      !atOrBelowClassification(finding.floor, ceiling);
    rendered += redact ? REDACTED : text.slice(finding.start, finding.end);
    cursor = finding.end;
  }
  return rendered + text.slice(cursor);
}

export function classify(
  text: string,
  options: ClassifyOptions = {},
): ClassifyResult {
  if (text.length > MAX_CLASSIFY_INPUT_LENGTH) {
    throw new RangeError(
      `classify input length ${text.length} exceeds ${MAX_CLASSIFY_INPUT_LENGTH}`,
    );
  }
  const denylist = options.projectDenylist ?? [];
  if (denylist.length > MAX_DENYLIST_TERMS) {
    throw new RangeError(
      `classify denylist term count ${denylist.length} exceeds ${MAX_DENYLIST_TERMS}`,
    );
  }
  const normalized = normalizeForClassification(text);
  const raw: RawFinding[] = [];
  collectRuleFindings(normalized, COMPILED_RULES, raw);
  collectDenylistFindings(normalized, denylist, raw);
  collectEncodedFindings(normalized, raw);
  const merged = mergeFindings(raw);
  let label: ClassificationLabel =
    options.declaredLabel ?? DEFAULT_CLASSIFICATION_LABEL;
  for (const finding of merged)
    label = joinClassifications(label, finding.floor);
  const ceiling = options.sink ?? DEFAULT_CLASSIFICATION_LABEL;
  return {
    label,
    findings: merged.map((finding) => ({
      rule: finding.rule,
      start: finding.start,
      end: finding.end,
    })),
    rendered: renderForCeiling(normalized, merged, ceiling),
  };
}
