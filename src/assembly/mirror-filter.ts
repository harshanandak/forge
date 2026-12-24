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

export const MIRROR_FILTER_VERSION = 5;
const MIN_DERIVED_SECRET_LENGTH = 4;
const WINDOW_OVERLAP = 2048;
const SURROUNDING_PUNCT = /^[`"'([{<]+|[`"')\]}>,;.!?]+$/g;
const AUTH_SCHEME = /^[A-Za-z][A-Za-z0-9_-]*\s+(\S+)/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]{4,}={0,2}$/;
const policy = hash([MIRROR_FILTER_VERSION, DETECTOR_RULES, secretShapePolicy]);
type Source = {
  records: ReadonlyMap<string, MirrorRecord>;
  sourceInventory: MirrorInventory;
};
type Reason = "suspicious" | "tooLong" | "repeated" | "dependent";
type ExtraScan = (text: string) => boolean;

function decodeBasicPassword(token: string): string | undefined {
  if (!BASE64_PATTERN.test(token)) return undefined;
  const decoded = Buffer.from(token, "base64").toString("utf8");
  if (decoded.includes("\uFFFD")) return undefined;
  const colon = decoded.indexOf(":");
  if (colon < 0) return undefined;
  const password = decoded.slice(colon + 1);
  return password.length > 0 ? password : undefined;
}

function expandSecretValues(rule: string, raw: string): string[] {
  const candidates = new Set<string>();
  if (raw) candidates.add(raw);
  const add = (value: string) => {
    const trimmed = value.replace(SURROUNDING_PUNCT, "");
    for (const item of [value, trimmed]) {
      if (!item) continue;
      if (item === raw || [...item].length >= MIN_DERIVED_SECRET_LENGTH)
        candidates.add(item);
      const normalized = normalizeForClassification(item);
      if (
        normalized &&
        (normalized === raw ||
          [...normalized].length >= MIN_DERIVED_SECRET_LENGTH)
      )
        candidates.add(normalized);
      const beforeSep = item.split(/[&,]/, 1)[0] ?? "";
      const cleaned = beforeSep.replace(SURROUNDING_PUNCT, "");
      if (cleaned) {
        if (cleaned === raw || [...cleaned].length >= MIN_DERIVED_SECRET_LENGTH)
          candidates.add(cleaned);
        const normCleaned = normalizeForClassification(cleaned);
        if (
          normCleaned &&
          (normCleaned === raw ||
            [...normCleaned].length >= MIN_DERIVED_SECRET_LENGTH)
        )
          candidates.add(normCleaned);
      }
    }
  };
  add(raw);
  if (rule === "forge/authorization-header") {
    const trimmed = raw.replace(SURROUNDING_PUNCT, "");
    const scheme = AUTH_SCHEME.exec(trimmed);
    if (scheme?.[1]) {
      add(scheme[1]);
      if (/^basic\s/i.test(trimmed)) {
        const password = decodeBasicPassword(scheme[1]);
        if (password) add(password);
      }
    }
  }
  if (rule === "forge/basic-credentials") {
    const password = decodeBasicPassword(raw);
    if (password) add(password);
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
          const normalized = normalizeForClassification(chunk);
          secretShape(chunk, false, secrets);
          if (normalized !== chunk) secretShape(normalized, false, secrets);
          classify(chunk, {}, secrets);
        });
      }
      return "tooLong";
    }
    let flagged = false;
    const seen = new Map<string, number>();
    function scan(text: string, randomness = false, capture = true) {
      const level = (capture ? 2 : 0) | (randomness ? 1 : 0);
      const prev = seen.get(text) ?? -1;
      if (prev >= level && (prev & level) === level) return;
      seen.set(text, Math.max(prev, 0) | level);
      const sink = capture ? secrets : undefined;
      const normalized = normalizeForClassification(text);
      if (secretShape(text, randomness, sink)) flagged = true;
      if (normalized !== text && secretShape(normalized, randomness, sink))
        flagged = true;
      if (classify(text, {}, sink).findings.length || extra?.(text))
        flagged = true;
    }
    scan(json, false, true);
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
  const byReason = { repeated: 0, suspicious: 0, tooLong: 0, dependent: 0 };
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
        for (const variant of expandSecretValues(rule, part))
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
      const texts = strings.flatMap((s) => {
        const normalized = normalizeForClassification(s);
        return normalized === s ? [s] : [s, normalized];
      });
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
    if (localKeys.has(key)) continue;
    const stamp = source.sourceInventory.get(key)!;
    records.set(key, value);
    inventory.set(key, {
      revision: stamp.revision,
      digest: hash([policy, value]),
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
