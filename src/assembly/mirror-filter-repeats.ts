import {
  MAX_CLASSIFY_INPUT_LENGTH,
  normalizeForClassification,
  removeInvisible,
} from "../core/classify/classify.ts";
import { isObject } from "../core/config/pointer.ts";

const WINDOW_OVERLAP = 2048;
const BACKSLASH_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "/": "/",
  "\\": "\\",
  n: "\n",
  r: "\r",
  t: "\t",
};
const UNESCAPE = /\\(["'/\\nrt])/g;
const RUN = /[A-Za-z0-9_-]{6,}/g;
const SKIP_RUN = /^(?:[A-Za-z]+-\d+|\d{4}-\d{2}-\d{2}(?:T\d{2})?|\d{1,7})$/;
const BASE64_TOKEN = /[A-Za-z0-9+/]{4,}={0,2}/g;

function matchForm(text: string, normalized: string): string {
  const bare = removeInvisible(text);
  return removeInvisible(
    bare === text ? normalized : normalizeForClassification(bare),
  );
}

export function views(text: string): string[] {
  const unescaped = text.replace(
    UNESCAPE,
    (_, ch: string) => BACKSLASH_ESCAPES[ch]!,
  );
  const normalized = normalizeForClassification(unescaped);
  const matched = matchForm(unescaped, normalized);
  const out = [text];
  if (unescaped !== text) out.push(unescaped);
  if (normalized !== unescaped && normalized !== text) out.push(normalized);
  if (matched !== normalized) out.push(matched);
  return out;
}

function decodeBasicPassword(token: string): string | undefined {
  const decoded = Buffer.from(token, "base64").toString("utf8");
  if (decoded.includes("\uFFFD")) return undefined;
  const colon = decoded.indexOf(":");
  if (colon < 0) return undefined;
  const password = decoded.slice(colon + 1);
  return password.length > 0 ? password : undefined;
}

export function extractRepeatValues(rule: string, raw: string): string[] {
  const candidates = new Set<string>();
  if (raw) candidates.add(raw);
  const addRuns = (text: string) => {
    for (const match of text.matchAll(RUN)) {
      const run = match[0];
      if (/\d/.test(run) && !SKIP_RUN.test(run)) candidates.add(run);
    }
  };
  addRuns(raw);
  const unescaped = raw.replace(
    UNESCAPE,
    (_, ch: string) => BACKSLASH_ESCAPES[ch]!,
  );
  if (unescaped !== raw) {
    if (/\d/.test(unescaped) && [...unescaped].length >= 6)
      candidates.add(unescaped);
    addRuns(unescaped);
  }
  const decoded = normalizeForClassification(unescaped);
  if (decoded !== unescaped && decoded !== raw) {
    candidates.add(decoded);
    addRuns(decoded);
  }
  const matched = matchForm(unescaped, decoded);
  if (matched !== decoded) {
    candidates.add(matched);
    addRuns(matched);
  }
  if (
    rule === "forge/basic-credentials" ||
    (rule === "forge/authorization-header" && /\bbasic\b/i.test(raw))
  ) {
    for (const match of raw.matchAll(BASE64_TOKEN)) {
      const password = decodeBasicPassword(match[0]);
      if (!password) continue;
      for (const value of [...views(password), removeInvisible(password)]) {
        if (value) candidates.add(value);
        addRuns(value);
      }
    }
  }
  return [...candidates];
}

export function scanLong(text: string, scan: (chunk: string) => void): void {
  if (text.length <= MAX_CLASSIFY_INPUT_LENGTH) {
    scan(text);
    return;
  }
  const step = MAX_CLASSIFY_INPUT_LENGTH - WINDOW_OVERLAP;
  for (let start = 0; start < text.length; start += step) {
    const end = Math.min(start + MAX_CLASSIFY_INPUT_LENGTH, text.length);
    scan(text.slice(start, end));
    if (end === text.length) break;
  }
}

export function collectStrings(
  value: unknown,
  keys: string[],
  values: string[],
  all: string[],
): void {
  if (typeof value === "string") {
    values.push(value);
    all.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, keys, values, all);
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key);
      all.push(key);
      collectStrings(item, keys, values, all);
    }
  } else if (
    value !== null &&
    typeof value !== "boolean" &&
    !Number.isFinite(value)
  ) {
    throw new Error("Invalid record");
  }
}

export function joinedLabels(labels: unknown): string[] {
  const joined: string[] = [];
  if (Array.isArray(labels)) {
    for (let i = 1; i < labels.length; i++) {
      const left: unknown = labels[i - 1];
      const right: unknown = labels[i];
      if (typeof left === "string" && typeof right === "string")
        joined.push(left + right, left + " " + right);
    }
  }
  return joined;
}

const ascii = (text: string) => !/[^\p{ASCII}]/u.test(text);

export function repeatMatcher(
  part: string,
): ((text: string) => boolean) | undefined {
  if ([...part].length < 4 || /^[a-z]+$/.test(part)) return undefined;
  const pattern = new RegExp(
    "(?<![\\p{L}\\p{N}])" + RegExp.escape(part) + "(?![\\p{L}\\p{N}])",
    "iu",
  );
  const lower = ascii(part) ? part.toLowerCase() : undefined;
  return (text: string) =>
    (lower === undefined ||
      !ascii(text) ||
      text.toLowerCase().includes(lower)) &&
    pattern.test(text);
}
