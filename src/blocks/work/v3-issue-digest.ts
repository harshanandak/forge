import { digestValue, isObject } from "../../core/config/pointer.ts";

const strings = new Set([
  "id",
  "title",
  "body",
  "parent",
  "createdAt",
  "updatedAt",
  "filesAt",
  "prefix",
  "receipt",
  "withoutReceipt",
  "closeReason",
]);
const lists = new Set(["labels", "dependsOn", "expectedFiles", "actualFiles"]);
const excluded = new Set([
  "prefix",
  "revision",
  "receipt",
  "withoutReceipt",
  "closeReason",
]);

function validField(key: string, value: unknown): boolean {
  if (key === "updatedBy")
    return (
      isObject(value) &&
      Object.keys(value).length === 2 &&
      (value.kind === "agent" || value.kind === "human") &&
      typeof value.id === "string"
    );
  if (strings.has(key)) return typeof value === "string";
  if (lists.has(key))
    return (
      Array.isArray(value) && value.every((item) => typeof item === "string")
    );
  if (key === "status") return value === "open" || value === "closed";
  if (key === "kind")
    return (
      value === "task" ||
      value === "feature" ||
      value === "bug" ||
      value === "epic"
    );
  return key === "revision" && Number.isSafeInteger(value);
}

const required = new Set([
  "id",
  "title",
  "status",
  "labels",
  "dependsOn",
  "createdAt",
]);

export function syncedIssue(
  value: unknown,
  prefix: string,
): Record<string, unknown> {
  if (
    !isObject(value) ||
    typeof prefix !== "string" ||
    !prefix ||
    ![...required].every((key) => Object.hasOwn(value, key))
  )
    throw new Error("Invalid synced issue");
  const result: Record<string, unknown> = { prefix };
  for (const [key, entry] of Object.entries(value)) {
    if (
      entry === undefined &&
      (lists.has(key) ||
        strings.has(key) ||
        key === "kind" ||
        key === "updatedBy") &&
      !required.has(key)
    )
      continue;
    if (!validField(key, entry)) throw new Error("Invalid synced issue");
    if (!excluded.has(key)) result[key] = entry;
  }
  if (value.status === "closed") {
    result.withoutReceipt =
      value.withoutReceipt ||
      (typeof value.receipt === "string" && value.receipt
        ? `Imported: closed with receipt ${value.receipt}`
        : "Imported: closed before Forge required close evidence");
    if (value.closeReason) result.closeReason = value.closeReason;
  }
  return result;
}

export function issueDigest(value: unknown, prefix: string): string {
  return digestValue(syncedIssue(value, prefix));
}

export const SYNC_FIELDS = [
  "id",
  "title",
  "status",
  "labels",
  "dependsOn",
  "parent",
  "createdAt",
  "updatedAt",
] as const;

export function syncFields(
  value: unknown,
  prefix: string,
): Record<string, unknown> {
  const synced = syncedIssue(value, prefix);
  return Object.fromEntries(
    SYNC_FIELDS.filter((key) => Object.hasOwn(synced, key)).map((key) => [
      key,
      synced[key],
    ]),
  );
}

export function syncFieldsDigest(value: unknown, prefix: string): string {
  return digestValue({ ...syncFields(value, prefix), prefix });
}
