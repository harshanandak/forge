import { createHash } from "node:crypto";
import {
  secretShape,
  secretShapePolicy,
} from "../blocks/agent-config/secrets.ts";
import {
  classify,
  MAX_CLASSIFY_INPUT_LENGTH,
} from "../core/classify/classify.ts";
import { DETECTOR_RULES } from "../core/classify/rules.ts";
import { canonicalJson, isObject } from "../core/config/pointer.ts";
import {
  collectStrings,
  extractRepeatValues,
  joinedLabels,
  repeatMatcher,
  scanLong,
  views,
} from "./mirror-filter-repeats.ts";
import type { MirrorInventory, MirrorRecord } from "./mirror-source.ts";

export const MIRROR_FILTER_VERSION = 9;
const ISSUE_KEY_PREFIX = "forge/work/issue:";
const ISSUE_ID = /^work-\d+$/;
const ISSUE_KEY = /^forge\/work\/issue:work-\d+$/;
const TIMESTAMP =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const hash = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
const policy = hash([MIRROR_FILTER_VERSION, DETECTOR_RULES, secretShapePolicy]);
type Source = {
  records: ReadonlyMap<string, MirrorRecord>;
  sourceInventory: MirrorInventory;
};
type Reason = "held" | "suspicious" | "tooLong" | "repeated" | "invalid";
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
  if (!isTimestamp(record.updatedAt)) return undefined;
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

function inspect(
  key: string,
  value: MirrorRecord,
  secrets: (rule: string, value: string) => void,
  extra?: ExtraScan,
): Reason | undefined {
  try {
    const json = JSON.stringify([key, value]);
    const keys: string[] = [];
    const values: string[] = [];
    const all = [key];
    collectStrings(value, keys, values, all);
    const long = json.length > MAX_CLASSIFY_INPUT_LENGTH;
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
      try {
        scanLong(text, (chunk) => {
          for (const view of views(chunk)) {
            scanLong(view, (bounded) => {
              if (secretShape(bounded, randomness, sink)) flagged = true;
              if (classify(bounded, {}, sink).findings.length) flagged = true;
            });
          }
        });
        if (extra?.(text)) flagged = true;
      } catch {
        flagged = true;
      }
    }
    if (!long) scan(json, false, true, true);
    for (const text of all) scan(text, true);
    for (const joined of joinedLabels(value.value.labels)) scan(joined);
    if (long) return "tooLong";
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

function familyOf(key: string): "issue" {
  if (!exact(ISSUE_KEY, key)) throw new Error("Invalid family");
  return "issue";
}

function filter(
  source: Source,
  extra: ExtraScan | undefined,
  held: ReadonlySet<string>,
) {
  const records = new Map<string, MirrorRecord>();
  const inventory = new Map<string, { revision: number; digest: string }>();
  const byFamily = new Map<string, number>();
  const byDetector = new Map<
    string,
    { detected: number; repeated: number; omitted: number }
  >();
  const secrets = new Map<string, Set<string>>();
  const counts = (rule: string) => {
    const entry = byDetector.get(rule) ?? {
      detected: 0,
      repeated: 0,
      omitted: 0,
    };
    byDetector.set(rule, entry);
    return entry;
  };
  const byReason: Record<Reason, number> = {
    held: 0,
    repeated: 0,
    suspicious: 0,
    tooLong: 0,
    invalid: 0,
  };
  const localKeys = new Map<string, Reason>();
  if (source.records.size !== source.sourceInventory.size)
    throw new Error("Invalid inventory");
  const hold = (key: string, reason: Reason) => {
    const family = familyOf(key);
    byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
    byReason[reason]++;
    localKeys.set(key, reason);
  };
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
    const exclusion = held.has(key.slice(ISSUE_KEY_PREFIX.length))
      ? "held"
      : reason;
    if (exclusion) {
      hold(key, exclusion);
      if (reason === "suspicious" && !detected.size) detected.add("other");
      for (const rule of detected) counts(rule).detected++;
    }
  }
  const patterns = new Map<string, (text: string) => boolean>();
  for (const [rule, parts] of secrets)
    for (const part of parts) {
      const matches = repeatMatcher(part);
      if (matches) patterns.set(part, matches);
      else {
        counts(rule).omitted++;
        parts.delete(part);
      }
    }
  for (const [key, value] of source.records) {
    if (localKeys.has(key)) continue;
    const projected = projectIssue(key, value);
    if (!projected) {
      hold(key, "invalid");
      continue;
    }
    if (patterns.size) {
      const strings: string[] = [];
      collectStrings(projected, [], strings, []);
      strings.push(...joinedLabels(projected.value.labels));
      const texts = strings.flatMap(views);
      for (const [rule, parts] of secrets) {
        for (const part of parts) {
          if (!texts.some(patterns.get(part)!)) continue;
          counts(rule).repeated++;
          if (!localKeys.has(key)) hold(key, "repeated");
          break;
        }
      }
      if (localKeys.has(key)) continue;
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
  return {
    records,
    inventory,
    digest,
    report: { byFamily, byReason, byDetector },
  };
}

export function filterMirrorSource(
  source: Source,
  extra?: ExtraScan,
  held: ReadonlySet<string> = new Set(),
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
  for (const id of held) {
    if (!isIssueId(id)) throw new Error("Malformed mirror hold issue id");
    if (!source.records.has(ISSUE_KEY_PREFIX + id))
      throw new Error("Unknown mirror hold issue id");
  }
  try {
    return filter(source, extra, held);
  } catch {
    throw new Error("Mirror filtering failed");
  }
}
