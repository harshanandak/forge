import { createHash } from "node:crypto";
import {
  secretShape,
  secretShapePolicy,
} from "../blocks/agent-config/secrets.ts";
import {
  classify,
  MAX_CLASSIFY_INPUT_LENGTH,
  normalizeForClassification,
} from "../core/classify/classify.ts";
import { DETECTOR_RULES } from "../core/classify/rules.ts";
import { canonicalJson, isObject } from "../core/config/pointer.ts";
import type { MirrorInventory, MirrorRecord } from "./mirror-source.ts";

export const MIRROR_FILTER_VERSION = 7;
const ISSUE_KEY_PREFIX = "forge/work/issue:";
const ISSUE_ID = /^work-\d+$/;
const TIMESTAMP =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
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
const policy = hash([MIRROR_FILTER_VERSION, DETECTOR_RULES, secretShapePolicy]);
type Source = {
  records: ReadonlyMap<string, MirrorRecord>;
  sourceInventory: MirrorInventory;
};
type Reason = "suspicious" | "tooLong" | "repeated" | "dependent" | "invalid";
type ExtraScan = (text: string) => boolean;

const exact = (pattern: RegExp, value: string) =>
  pattern.exec(value)?.[0] === value;
const isIssueId = (value: unknown): value is string =>
  typeof value === "string" && exact(ISSUE_ID, value);
const isTimestamp = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 40 &&
  exact(TIMESTAMP, value) &&
  Number.isFinite(Date.parse(value));

function projectIssue(
  key: string,
  record: MirrorRecord,
): MirrorRecord | undefined {
  if ("subject" in record || !isTimestamp(record.updatedAt)) return undefined;
  const { value } = record;
  if (!isObject(value)) return undefined;
  const { id, title, status, labels, parent, dependsOn, createdAt } = value;
  if (
    !isIssueId(id) ||
    key !== ISSUE_KEY_PREFIX + id ||
    typeof title !== "string" ||
    title.length < 1 ||
    title.length > 500 ||
    (status !== "open" && status !== "closed") ||
    !Array.isArray(labels) ||
    labels.length > 64 ||
    !labels.every(
      (item): item is string =>
        typeof item === "string" && item.length >= 1 && item.length <= 100,
    ) ||
    new Set(labels).size !== labels.length ||
    !Array.isArray(dependsOn) ||
    dependsOn.length > 256 ||
    !dependsOn.every(isIssueId) ||
    new Set(dependsOn).size !== dependsOn.length ||
    !isTimestamp(createdAt) ||
    (parent !== undefined && !isIssueId(parent))
  )
    return undefined;
  const projected: Record<string, unknown> = {
    id,
    title,
    status,
    labels: [...labels],
    dependsOn: [...dependsOn],
    createdAt,
  };
  if (parent !== undefined) projected.parent = parent;
  return { value: projected, updatedAt: record.updatedAt };
}

function views(text: string): string[] {
  const unescaped = text.replace(
    UNESCAPE,
    (_, ch: string) => BACKSLASH_ESCAPES[ch]!,
  );
  const normalized = normalizeForClassification(unescaped);
  const out = [text];
  if (unescaped !== text) out.push(unescaped);
  if (normalized !== unescaped && normalized !== text) out.push(normalized);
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

function extractRepeatValues(rule: string, raw: string): string[] {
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
  if (decoded !== unescaped && decoded !== raw) addRuns(decoded);
  if (
    rule === "forge/basic-credentials" ||
    (rule === "forge/authorization-header" && /\bbasic\b/i.test(raw))
  ) {
    for (const match of raw.matchAll(BASE64_TOKEN)) {
      const password = decodeBasicPassword(match[0]);
      if (password) addRuns(password);
    }
  }
  return [...candidates];
}

function scanLong(text: string, scan: (chunk: string) => void): void {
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

function hash(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function collect(
  value: unknown,
  keys: string[],
  values: string[],
  all: string[],
): void {
  if (typeof value === "string") {
    values.push(value);
    all.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collect(item, keys, values, all);
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key);
      all.push(key);
      collect(item, keys, values, all);
    }
  } else if (
    value !== null &&
    typeof value !== "boolean" &&
    !Number.isFinite(value)
  ) {
    throw new Error("Invalid record");
  }
}

function inspect(
  key: string,
  value: MirrorRecord,
  secrets: (rule: string, value: string) => void,
  extra?: ExtraScan,
): Reason | undefined {
  try {
    const json = JSON.stringify([key, value]);
    const keys: string[] = [],
      values: string[] = [],
      all = [key];
    collect(value, keys, values, all);
    if (json.length > MAX_CLASSIFY_INPUT_LENGTH) {
      for (const text of all) {
        scanLong(text, (chunk) => {
          for (const view of views(chunk)) {
            secretShape(view, false, secrets);
            classify(view, {}, secrets);
          }
        });
      }
      return "tooLong";
    }
    let flagged = false;
    function scan(
      text: string,
      randomness = false,
      capture = true,
      isJson = false,
    ) {
      const sink = capture
        ? isJson
          ? (rule: string, part: string) => {
              if (rule !== "forge/authorization-header") secrets(rule, part);
            }
          : secrets
        : undefined;
      for (const view of views(text)) {
        if (secretShape(view, randomness, sink)) flagged = true;
        if (classify(view, {}, sink).findings.length) flagged = true;
      }
      if (extra?.(text)) flagged = true;
    }
    scan(json, false, true, true);
    for (const text of all) scan(text, true, true);
    for (const parts of [keys, values, all]) {
      for (let i = 0; i + 1 < parts.length; i++) {
        scan(parts[i]! + parts[i + 1]!, false, false);
        if (parts === values) scan(parts[i] + " " + parts[i + 1], false, false);
      }
      if (parts.length > 2) scan(parts.join(""), false, false);
    }
    return flagged ? "suspicious" : undefined;
  } catch {
    return "suspicious";
  }
}

function familyOf(key: string) {
  const family =
    /^forge\/(?:work\/(?:(issue):work-\d+|(comment|link):work-\d+:[1-9]\d*|(lease)\/issue:work-[1-9]\d*)|memory\/(note|decision)\/\d{9,})$/.exec(
      key,
    );
  const name = family?.slice(1).find(Boolean);
  if (!name) throw new Error("Invalid family");
  return name;
}

function filter(source: Source, extra?: ExtraScan) {
  const records = new Map<string, MirrorRecord>();
  const inventory = new Map<string, { revision: number; digest: string }>();
  const byFamily = new Map<string, number>();
  const byDetector = new Map<
    string,
    { detected: number; repeated: number; omitted: number }
  >();
  const secrets = new Map<string, Set<string>>();
  function counts(rule: string) {
    const entry = byDetector.get(rule) ?? {
      detected: 0,
      repeated: 0,
      omitted: 0,
    };
    byDetector.set(rule, entry);
    return entry;
  }
  const byReason = {
    repeated: 0,
    suspicious: 0,
    tooLong: 0,
    dependent: 0,
    invalid: 0,
  };
  const localKeys = new Map<string, Reason>();
  const privateText = new Set<string>();
  if (source.records.size !== source.sourceInventory.size)
    throw new Error("Invalid inventory");
  function hold(key: string, reason: Reason) {
    const family = familyOf(key);
    byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
    byReason[reason]++;
    localKeys.set(key, reason);
  }
  for (const [key, value] of source.records) {
    familyOf(key);
    if (!source.sourceInventory.has(key)) throw new Error("Missing stamp");
    const detected = new Set<string>();
    const reason = inspect(
      key,
      value,
      (rule, part) => {
        detected.add(rule);
        const parts = secrets.get(rule) ?? new Set<string>();
        for (const variant of extractRepeatValues(rule, part))
          parts.add(variant);
        secrets.set(rule, parts);
      },
      extra,
    );
    if (reason) {
      hold(key, reason);
      if (reason === "suspicious" && !detected.size) detected.add("other");
      for (const rule of detected) counts(rule).detected++;
    }
  }
  const patterns = new Map<string, { pattern: RegExp; lower: string }>();
  for (const [rule, parts] of secrets)
    for (const part of parts) {
      if (
        /^\p{L}+$/u.test(part) ||
        (!/\d/u.test(part) && [...part].length < 8)
      ) {
        counts(rule).omitted++;
        parts.delete(part);
      } else
        patterns.set(part, {
          pattern: new RegExp(
            "(?<![\\p{L}\\p{N}_])" +
              RegExp.escape(part) +
              "(?![\\p{L}\\p{N}_])",
            "iu",
          ),
          lower: part.toLowerCase(),
        });
    }
  if (patterns.size)
    for (const [key, record] of source.records) {
      if (localKeys.has(key)) continue;
      const strings = [key];
      collect(record, [], [], strings);
      const texts = strings.flatMap(views);
      const lowerTexts = texts.map((t) => t.toLowerCase());
      for (const [rule, parts] of secrets) {
        for (const part of parts) {
          const entry = patterns.get(part)!;
          if (
            !texts.some(
              (text, index) =>
                lowerTexts[index]!.includes(entry.lower) &&
                entry.pattern.test(text),
            )
          )
            continue;
          counts(rule).repeated++;
          if (!localKeys.has(key)) hold(key, "repeated");
          break;
        }
      }
    }
  function remember(record: MirrorRecord) {
    if ("subject" in record) return;
    const { value } = record;
    for (const field of ["title", "body", "text"]) {
      const text = value[field];
      if (typeof text === "string" && text.trim().length >= 12)
        privateText.add(text.trim());
    }
  }
  function dependent(key: string) {
    const owner =
      /^forge\/work\/(?:comment:|link:|lease\/issue:)(work-\d+)(?::|$)/.exec(
        key,
      );
    if (!owner) return false;
    const issue = "forge/work/issue:" + owner[1];
    return !source.records.has(issue) || localKeys.has(issue);
  }
  for (const key of localKeys.keys()) remember(source.records.get(key)!);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [key, value] of source.records) {
      if (localKeys.has(key)) continue;
      const strings: string[] = [];
      if (privateText.size) collect(value, [], [], strings);
      if (
        dependent(key) ||
        strings.some((s) => {
          for (const text of privateText) if (s.includes(text)) return true;
          return false;
        })
      ) {
        hold(key, "dependent");
        remember(value);
        changed = true;
      }
    }
  }
  for (const [key, value] of source.records) {
    if (localKeys.has(key) || familyOf(key) !== "issue") continue;
    const projected = projectIssue(key, value);
    if (!projected) {
      hold(key, "invalid");
      continue;
    }
    const stamp = source.sourceInventory.get(key)!;
    records.set(key, projected);
    inventory.set(key, {
      revision: stamp.revision,
      digest: hash([policy, projected]),
    });
  }
  const digest = hash([
    policy,
    [...inventory.keys()].sort().map((key) => [key, inventory.get(key)]),
  ]);
  const result = {
    records,
    inventory,
    digest,
    report: { byFamily, byReason, byDetector },
  };
  return result;
}

export function filterMirrorSource(
  source: Source,
  extra?: ExtraScan,
): {
  records: ReadonlyMap<string, MirrorRecord>;
  inventory: MirrorInventory;
  digest: string;
  report: {
    byFamily: Map<string, number>;
    byReason: Record<Reason, number>;
    byDetector: Map<
      string,
      { detected: number; repeated: number; omitted: number }
    >;
  };
} {
  try {
    return filter(source, extra);
  } catch {
    throw new Error("Mirror filtering failed");
  }
}
