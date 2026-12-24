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

export const MIRROR_FILTER_VERSION = 4;
const policy = hash([MIRROR_FILTER_VERSION, DETECTOR_RULES, secretShapePolicy]);
type Source = {
  records: ReadonlyMap<string, MirrorRecord>;
  inventory: MirrorInventory;
};
type Reason = "suspicious" | "tooLong" | "repeated" | "dependent";
type ExtraScan = (text: string) => boolean;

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
    if (json.length > MAX_CLASSIFY_INPUT_LENGTH) return "tooLong";
    const keys: string[] = [],
      values: string[] = [],
      all = [key];
    collect(value, keys, values, all);
    let flagged = false;
    function scan(text: string, randomness = false) {
      const normalized = normalizeForClassification(text);
      if (secretShape(text, randomness, secrets)) flagged = true;
      if (normalized !== text && secretShape(normalized, randomness, secrets))
        flagged = true;
      if (classify(text, {}, secrets).findings.length || extra?.(text))
        flagged = true;
    }
    scan(json);
    for (const text of all) scan(text, true);
    for (const parts of [keys, values, all]) {
      for (let i = 0; i + 1 < parts.length; i++) {
        scan(parts[i]! + parts[i + 1]!);
        if (parts === values) scan(parts[i] + " " + parts[i + 1]);
      }
      if (parts.length > 2) scan(parts.join(""));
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
  const loose = new Set([
    "forge/bearer-token",
    "forge/basic-credentials",
    "bearer token",
    "random-looking value",
    "pii/EMAIL_ADDRESS",
    "pii/PHONE_NUMBER",
  ]);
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
  if (source.records.size !== source.inventory.size)
    throw new Error("Invalid inventory");
  function hold(key: string, reason: Reason) {
    const family = familyOf(key);
    byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
    byReason[reason]++;
    localKeys.set(key, reason);
  }
  for (const [key, value] of source.records) {
    familyOf(key);
    if (!source.inventory.has(key)) throw new Error("Missing stamp");
    const detected = new Set<string>();
    const reason = inspect(
      key,
      value,
      (rule, part) => {
        detected.add(rule);
        const parts = secrets.get(rule) ?? new Set<string>();
        parts.add(part);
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
  const patterns = new Map<string, RegExp>();
  for (const [rule, parts] of secrets)
    for (const part of parts) {
      if (loose.has(rule) && /^\p{L}{1,11}$/u.test(part)) {
        counts(rule).omitted++;
        parts.delete(part);
      } else
        patterns.set(
          part,
          new RegExp(
            "(?<![\\p{L}\\p{N}_])" +
              RegExp.escape(part) +
              "(?![\\p{L}\\p{N}_])",
            "u",
          ),
        );
    }
  if (patterns.size)
    for (const [key, record] of source.records) {
      if (localKeys.has(key)) continue;
      const strings = [key];
      collect(record, [], [], strings);
      const texts = strings.flatMap((s) => [s, normalizeForClassification(s)]);
      for (const [rule, parts] of secrets) {
        for (const part of parts) {
          if (
            !texts.some(
              (text) => text.includes(part) && patterns.get(part)!.test(text),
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
    const stamp = source.inventory.get(key)!;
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
): Source & {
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
