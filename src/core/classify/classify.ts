import {
  atOrBelowClassification,
  classificationRank,
  DEFAULT_CLASSIFICATION_LABEL,
  joinClassifications,
  type ClassificationLabel,
} from "./labels.ts";
import { compileRules, SCAN_RULES, type CompiledRule } from "./rules.ts";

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
  readonly hasNonPiiFinding: boolean;
  readonly label: ClassificationLabel;
  readonly findings: readonly ClassifyFinding[];
  readonly rendered: string;
}

export const MAX_CLASSIFY_INPUT_LENGTH: number = 100_000;

export const MAX_DENYLIST_TERMS: number = 512;

export const REDACTED: string = "[redacted]";

const INVISIBLE_CHARS =
  /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\uFE00-\uFE0F]/g;
const MATCH_ONLY_REMOVALS = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const KEPT_CHARS = /[^\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const ESCAPE_DECODE = /(?:%[a-f\d]{2})+|\\(?:u([a-f\d]{4})|x([a-f\d]{2}))/gi;
const HAS_ESCAPE = new RegExp(ESCAPE_DECODE.source, "i");
const BASE64_BLOB = /[A-Za-z0-9+/_-]{20,}={0,2}/g;
const BASE64_FRAGMENT = /[A-Za-z0-9+/_-]+={0,2}/g;
const HEX_DIGEST = /^[0-9a-fA-F]{32,}$/;
const HEX_RUN = /[0-9a-fA-F]{20,}/g;
const DECODE_FACTOR = 64;
type Budget = { remaining: number; removals?: RegExp; rescan?: boolean };
const MIN_ENCODED_LENGTH: number = 20;
const HEX_ALIGNMENTS: number = 2;
const BASE64_ALIGNMENTS: number = 4;
const MIN_FRAGMENT_WIDTH: number = 8;
const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const COMPILED_RULES: readonly CompiledRule[] = compileRules(SCAN_RULES, "gd");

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

const unescapeText = (text: string): string =>
  text.replace(
    ESCAPE_DECODE,
    (match, unicode: string | undefined, hex: string | undefined) =>
      match.startsWith("%")
        ? bytesToLossyString(
            match
              .slice(1)
              .split("%")
              .map((byte: string) => Number.parseInt(byte, 16)),
          )
        : String.fromCharCode(Number.parseInt(unicode ?? hex ?? "", 16)),
  );

const digitEscapeAt = (text: string, at: number): boolean =>
  /^[%\\]/.test(text.slice(at, at + 1)) &&
  /^\d/.test(unescapeText(text.slice(at, at + 12)).normalize("NFKC"));

export function normalizeForClassification(text: string): string {
  return normalize(text, { remaining: DECODE_FACTOR * text.length });
}

export function removeInvisible(text: string): string {
  return text.replace(MATCH_ONLY_REMOVALS, "");
}

function mapBeforeToAfter(text: string, removals: RegExp): number[] {
  const map = new Array<number>(text.length + 1);
  let out = 0;
  let cursor = 0;
  removals.lastIndex = 0;
  for (let match = removals.exec(text); match; match = removals.exec(text)) {
    while (cursor < match.index) {
      map[cursor] = out;
      cursor += 1;
      out += 1;
    }
    const stop = match.index + match[0].length;
    while (cursor < stop) {
      map[cursor] = out;
      cursor += 1;
    }
  }
  while (cursor <= text.length) {
    map[cursor] = out;
    cursor += 1;
    out += 1;
  }
  return map;
}

function stripWithSeparated(
  input: string,
  removals: RegExp,
  separated?: RawFinding[],
  values?: (rule: string, value: string) => void,
): string {
  const before = input.normalize("NFKC");
  const after = before.replace(removals, "");
  if (separated) collectSeparatedTokens(before, removals, separated, values);
  return after;
}

function normalize(
  text: string,
  budget: Budget,
  prior?: RawFinding[],
  values?: (rule: string, value: string) => void,
): string {
  const removals = budget.removals ?? INVISIBLE_CHARS;
  const separated = prior ? [] : undefined;
  let result = stripWithSeparated(text, removals, separated, values);
  while ((budget.remaining -= result.length) >= 0) {
    const decoded = unescapeText(result);
    if (decoded === result) break;
    if (prior) {
      const matches: RawFinding[] = [];
      collectRuleFindings(result, COMPILED_RULES, matches);
      const affected = matches.filter(
        ({ rule, start, end, floor }) =>
          (floor === "secret-denied" &&
            HAS_ESCAPE.test(result.slice(start, end))) ||
          (rule === "pii/PHONE_NUMBER" && digitEscapeAt(result, end)),
      );
      capture(result, affected, values);
      prior.push(...affected, ...separated!);
      separated!.length = 0;
    }
    result = stripWithSeparated(decoded, removals, separated, values);
  }
  budget.rescan ||= result.search(MATCH_ONLY_REMOVALS) >= 0;
  if (prior) {
    for (const [index, finding] of prior.entries())
      prior[index] = { ...finding, start: 0, end: result.length };
    if (separated) prior.push(...separated);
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
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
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
    const cleaned = term.trim().replace(/\s+/g, " ");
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
  const bytes: number[] = [];
  for (let index = 0; index + 1 < blob.length; index += 2) {
    const byte = Number.parseInt(blob.slice(index, index + 2), 16);
    if (Number.isNaN(byte)) return undefined;
    bytes.push(byte);
  }
  return bytes.length >= 4 ? bytesToLossyString(bytes) : undefined;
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

const prefixRule = SCAN_RULES.find((rule) => rule.id === "forge/token-prefix")!;
const afterInvisible = new RegExp(
  prefixRule.source.replace("(?i)\\b", ""),
  "iy",
);

function collectSeparatedTokens(
  before: string,
  removals: RegExp,
  into: RawFinding[],
  values?: (rule: string, value: string) => void,
): void {
  const compact = removeInvisible(before);
  if (compact === before) return;
  const offsets = keptOffsets(before);
  const toAfter =
    removals === MATCH_ONLY_REMOVALS
      ? undefined
      : mapBeforeToAfter(before, removals);
  for (let i = 1; i < compact.length; i++) {
    if (offsets[i] === offsets[i - 1]! + 1) continue;
    afterInvisible.lastIndex = i;
    const match = afterInvisible.exec(compact);
    if (!match) continue;
    const end = afterInvisible.lastIndex;
    const startInBefore = offsets[i]!;
    const endInBefore = offsets[end - 1]! + 1;
    into.push({
      rule: prefixRule.id,
      floor: prefixRule.floor,
      start: toAfter ? toAfter[startInBefore]! : i,
      end: toAfter ? toAfter[endInBefore]! : end,
    });
    values?.(prefixRule.id, match[0]);
    i = end - 1;
  }
}

function scanText(
  decoded: string,
  denylist: readonly string[],
  budget: Budget,
  values?: (rule: string, value: string) => void,
): { normalized: string; raw: RawFinding[] } {
  const prior: RawFinding[] = [];
  const inner: RawFinding[] = [];
  const normalizedDecoded = normalize(decoded, budget, prior, values);
  collectRuleFindings(normalizedDecoded, COMPILED_RULES, inner);
  collectDenylistFindings(normalizedDecoded, denylist, inner);
  capture(normalizedDecoded, inner, values);
  inner.push(...prior);
  if (budget.remaining >= 0)
    collectEncodedFindings(normalizedDecoded, denylist, inner, budget, values);
  return { normalized: normalizedDecoded, raw: inner };
}

function keptOffsets(shown: string): number[] {
  return [...shown.matchAll(KEPT_CHARS)].flatMap(({ 0: kept, index }) =>
    kept.length === 1 ? [index] : [index, index + 1],
  );
}

function locateInShown(
  { normalized, raw }: ReturnType<typeof scanText>,
  shown: string,
): RawFinding[] {
  if (raw.length === 0) return raw;
  if (removeInvisible(shown) !== normalized)
    return raw.map((found) => ({ ...found, start: 0, end: shown.length }));
  const offsets = keptOffsets(shown);
  return raw.map((found) => ({
    ...found,
    start: offsets[found.start]!,
    end: offsets[found.end - 1]! + 1,
  }));
}

function scanAlignments(
  encoded: string,
  decode: (blob: string) => string | undefined,
  alignments: number,
  denylist: readonly string[],
  budget: Budget,
  values?: (rule: string, value: string) => void,
): ClassificationLabel | undefined {
  let floor: ClassificationLabel | undefined;
  for (let skipped = 0; skipped < alignments; skipped += 1) {
    if ((budget.remaining -= encoded.length) < 0) return "secret-denied";
    const decoded = decode(encoded.slice(skipped));
    if (decoded === undefined) continue;
    const found = joinFloors(scanText(decoded, denylist, budget, values).raw);
    if (found === undefined) continue;
    floor = floor === undefined ? found : joinClassifications(floor, found);
  }
  return floor;
}

function collectEncodedFindings(
  text: string,
  denylist: readonly string[],
  into: RawFinding[],
  budget: Budget,
  values?: (rule: string, value: string) => void,
): void {
  for (const match of text.matchAll(HEX_RUN)) {
    const floor = scanAlignments(
      match[0],
      decodeHexLossy,
      HEX_ALIGNMENTS,
      denylist,
      budget,
      values,
    );
    if (floor === undefined) continue;
    into.push({
      rule: "encoded/hex",
      start: match.index,
      end: match.index + match[0].length,
      floor,
    });
  }
  const candidates = fragmentedBase64Candidates(text);
  for (const match of text.matchAll(BASE64_BLOB)) {
    if (HEX_DIGEST.test(match[0])) continue;
    candidates.push({
      start: match.index,
      end: match.index + match[0].length,
      compact: match[0],
    });
  }
  for (const { start, end, compact } of candidates) {
    const floor = scanAlignments(
      compact,
      decodeBase64Url,
      BASE64_ALIGNMENTS,
      denylist,
      budget,
      values,
    );
    if (floor === undefined) continue;
    into.push({ rule: "encoded/base64", start, end, floor });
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
  const terms = options.projectDenylist ?? [];
  if (terms.length > MAX_DENYLIST_TERMS) {
    throw new RangeError(
      `classify denylist term count ${terms.length} exceeds ${MAX_DENYLIST_TERMS}`,
    );
  }
  const denylist = terms.map(normalizeForClassification);
  const budget: Budget = { remaining: DECODE_FACTOR * text.length };
  const { normalized, raw } = scanText(text, denylist, budget, values);
  if (budget.remaining >= 0 && budget.rescan) {
    budget.remaining = DECODE_FACTOR * text.length;
    budget.removals = MATCH_ONLY_REMOVALS;
    const matchTerms = denylist.map(removeInvisible);
    const matched = scanText(text, matchTerms, budget, values);
    for (const found of locateInShown(matched, normalized)) raw.push(found);
  }
  if (budget.remaining < 0) {
    return {
      label: "secret-denied",
      hasNonPiiFinding: true,
      findings: [{ rule: "encoded/budget", start: 0, end: text.length }],
      rendered: REDACTED,
    };
  }
  const hasNonPiiFinding = raw.some(
    ({ rule }) => rule !== "pii/EMAIL_ADDRESS" && rule !== "pii/PHONE_NUMBER",
  );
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
    hasNonPiiFinding,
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
