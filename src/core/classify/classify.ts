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
const ESCAPE_DECODE = /%([0-7][a-f\d])|\\(?:u00|x)([0-7][a-f\d])|\\(["\\/])/gi;
const BASE64_BLOB = /[A-Za-z0-9+/_-]{20,}={0,2}/g;
const BASE64_FRAGMENT = /[A-Za-z0-9+/_-]+={0,2}/g;
const HEX_DIGEST = /^[0-9a-fA-F]{32,}$/;
const HEX_BLOB = /^[0-9a-fA-F]+$/;
const MAX_ESCAPE_DECODE_ITERATIONS: number = 3;
const MIN_ENCODED_LENGTH: number = 20;
const MIN_FRAGMENT_WIDTH: number = 8;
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
  let result = text.normalize("NFKC").replace(INVISIBLE_CHARS, "");
  for (
    let iteration = 0;
    iteration < MAX_ESCAPE_DECODE_ITERATIONS;
    iteration += 1
  ) {
    const decoded = result.replace(
      ESCAPE_DECODE,
      (
        _match,
        percent: string | undefined,
        escape: string | undefined,
        literal: string | undefined,
      ) =>
        literal ??
        String.fromCharCode(Number.parseInt(percent ?? escape ?? "", 16)),
    );
    if (decoded === result) break;
    result = decoded.normalize("NFKC").replace(INVISIBLE_CHARS, "");
  }
  return result;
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

function bytesToLossyString(bytes: readonly number[]): string {
  return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
}

function decodeBase64Url(blob: string): string | undefined {
  const normalized = blob
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .replace(/=+$/, "");
  if (normalized.length % 4 === 1) return undefined;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of normalized) {
    const value = BASE64_ALPHABET.indexOf(character);
    if (value < 0) return undefined;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    bytes.push((buffer >> bits) & 255);
  }
  return bytes.length >= 4 ? bytesToLossyString(bytes) : undefined;
}

function decodeHexLossy(blob: string): string | undefined {
  if (blob.length % 2 !== 0) return undefined;
  const bytes: number[] = [];
  for (let index = 0; index < blob.length; index += 2) {
    const byte = Number.parseInt(blob.slice(index, index + 2), 16);
    if (Number.isNaN(byte)) return undefined;
    bytes.push(byte);
  }
  return bytes.length >= 4 ? bytesToLossyString(bytes) : undefined;
}

function isHexCandidate(blob: string): boolean {
  return (
    blob.length >= MIN_ENCODED_LENGTH &&
    blob.length % 2 === 0 &&
    HEX_BLOB.test(blob)
  );
}

interface FragmentToken {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly coreLength: number;
}

interface FragmentedCandidate {
  readonly start: number;
  readonly end: number;
  readonly compact: string;
}

function coreOfFragment(text: string): string {
  return text.replace(/=+$/, "");
}

function separatorKind(gap: string): string {
  return gap.includes("\n") || gap.includes("\r") ? "newline" : "space";
}

function fragmentedBase64Candidates(text: string): FragmentedCandidate[] {
  const tokens: FragmentToken[] = [];
  for (const match of text.matchAll(BASE64_FRAGMENT)) {
    tokens.push({
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
      coreLength: coreOfFragment(match[0]).length,
    });
  }
  const candidates: FragmentedCandidate[] = [];
  let index = 0;
  while (index < tokens.length) {
    const first = tokens[index]!;
    if (first.coreLength < MIN_FRAGMENT_WIDTH || first.text.includes("=")) {
      index += 1;
      continue;
    }
    const width = first.coreLength;
    const fragments: FragmentToken[] = [first];
    let cursor = index;
    let firstKind: string | undefined;
    while (cursor + 1 < tokens.length) {
      const current = fragments[fragments.length - 1]!;
      const next = tokens[cursor + 1]!;
      const gap = text.slice(current.end, next.start);
      if (!/^\s+$/.test(gap)) break;
      const kind = separatorKind(gap);
      if (firstKind === undefined) firstKind = kind;
      else if (kind !== firstKind) break;
      if (next.coreLength > width) break;
      fragments.push(next);
      cursor += 1;
      if (next.text.includes("=") || next.coreLength < width) break;
    }
    if (fragments.length >= 2) {
      const compact = fragments
        .map((fragment) => coreOfFragment(fragment.text))
        .join("");
      const last = fragments[fragments.length - 1]!;
      const widthCount = fragments.filter(
        (fragment) => fragment.coreLength === width,
      ).length;
      const acceptFragmented =
        widthCount >= 2 || firstKind === "newline" || last.text.includes("=");
      if (compact.length >= MIN_ENCODED_LENGTH && acceptFragmented) {
        candidates.push({ start: first.start, end: last.end, compact });
        index = cursor + 1;
        continue;
      }
    }
    index += 1;
  }
  return candidates;
}

function joinFloors(
  findings: readonly RawFinding[],
): ClassificationLabel | undefined {
  let floor: ClassificationLabel | undefined;
  for (const finding of findings) {
    floor =
      floor === undefined
        ? finding.floor
        : joinClassifications(floor, finding.floor);
  }
  return floor;
}

function scanDecodedText(
  decoded: string,
  denylist: readonly string[],
  allowEncodedRescan: boolean,
  values?: (rule: string, value: string) => void,
): ClassificationLabel | undefined {
  const normalizedDecoded = normalizeForClassification(decoded);
  const inner: RawFinding[] = [];
  collectRuleFindings(normalizedDecoded, COMPILED_RULES, inner);
  collectDenylistFindings(normalizedDecoded, denylist, inner);
  capture(normalizedDecoded, inner, values);
  let floor = joinFloors(inner);
  if (!allowEncodedRescan) return floor;
  const joinFloor = (candidate: ClassificationLabel | undefined): void => {
    if (candidate === undefined) return;
    floor =
      floor === undefined ? candidate : joinClassifications(floor, candidate);
  };
  for (const match of normalizedDecoded.matchAll(BASE64_BLOB)) {
    const blob = match[0];
    if (isHexCandidate(blob)) {
      const hexDecoded = decodeHexLossy(blob);
      const hexFloor =
        hexDecoded === undefined
          ? undefined
          : scanDecodedText(hexDecoded, denylist, false, values);
      if (hexFloor !== undefined) {
        joinFloor(hexFloor);
        continue;
      }
      if (HEX_DIGEST.test(blob)) continue;
    } else if (HEX_DIGEST.test(blob)) {
      continue;
    }
    const decodedText = decodeBase64Url(blob);
    if (decodedText === undefined) continue;
    joinFloor(scanDecodedText(decodedText, denylist, false, values));
  }
  for (const candidate of fragmentedBase64Candidates(normalizedDecoded)) {
    const decodedText = decodeBase64Url(candidate.compact);
    if (decodedText === undefined) continue;
    joinFloor(scanDecodedText(decodedText, denylist, false, values));
  }
  return floor;
}

function collectEncodedFindings(
  text: string,
  denylist: readonly string[],
  into: RawFinding[],
  values?: (rule: string, value: string) => void,
): void {
  for (const match of text.matchAll(BASE64_BLOB)) {
    const blob = match[0];
    if (isHexCandidate(blob)) {
      const hexDecoded = decodeHexLossy(blob);
      const floor =
        hexDecoded === undefined
          ? undefined
          : scanDecodedText(hexDecoded, denylist, true, values);
      if (floor !== undefined) {
        into.push({
          rule: "encoded/hex",
          start: match.index,
          end: match.index + blob.length,
          floor,
        });
        continue;
      }
      if (HEX_DIGEST.test(blob)) continue;
    } else if (HEX_DIGEST.test(blob)) {
      continue;
    }
    const decoded = decodeBase64Url(blob);
    if (decoded === undefined) continue;
    const floor = scanDecodedText(decoded, denylist, true, values);
    if (floor === undefined) continue;
    into.push({
      rule: "encoded/base64",
      start: match.index,
      end: match.index + blob.length,
      floor,
    });
  }
  for (const candidate of fragmentedBase64Candidates(text)) {
    const decoded = decodeBase64Url(candidate.compact);
    if (decoded === undefined) continue;
    const floor = scanDecodedText(decoded, denylist, true, values);
    if (floor === undefined) continue;
    into.push({
      rule: "encoded/base64",
      start: candidate.start,
      end: candidate.end,
      floor,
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

function capture(
  text: string,
  raw: RawFinding[],
  values?: (rule: string, value: string) => void,
) {
  if (!values) return;
  for (const { start, end, rule } of raw) {
    const part = text.slice(start, end);
    values(
      rule,
      rule === "url-password"
        ? part.slice(part.indexOf(":", part.indexOf("//") + 2) + 1, -1)
        : part,
    );
  }
}

export function classify(
  text: string,
  options: ClassifyOptions = {},
  values?: (rule: string, value: string) => void,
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
  capture(normalized, raw, values);
  collectEncodedFindings(normalized, denylist, raw, values);
  const merged = mergeFindings(raw);
  const declaredLabel: ClassificationLabel =
    options.declaredLabel ?? DEFAULT_CLASSIFICATION_LABEL;
  let label: ClassificationLabel = declaredLabel;
  for (const finding of merged)
    label = joinClassifications(label, finding.floor);
  const ceiling = options.sink ?? DEFAULT_CLASSIFICATION_LABEL;
  const redactWhole =
    declaredLabel === "secret-denied" ||
    !atOrBelowClassification(declaredLabel, ceiling);
  return {
    label,
    findings: merged.map((finding) => ({
      rule: finding.rule,
      start: finding.start,
      end: finding.end,
    })),
    rendered: redactWhole
      ? normalized.length === 0
        ? ""
        : REDACTED
      : renderForCeiling(normalized, merged, ceiling),
  };
}
