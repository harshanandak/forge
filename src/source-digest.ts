import { digestValue, isObject } from "./core/config/pointer.ts";

const strings = new Set([
  "id",
  "title",
  "body",
  "parent",
  "createdAt",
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

export function syncedIssue(
  value: unknown,
  prefix: string,
): Record<string, unknown> {
  if (
    !isObject(value) ||
    typeof prefix !== "string" ||
    !prefix ||
    !["id", "title", "status", "labels", "dependsOn", "createdAt"].every(
      (key) => Object.hasOwn(value, key),
    )
  )
    throw new Error("Invalid synced issue");
  const result: Record<string, unknown> = { prefix };
  for (const [key, entry] of Object.entries(value)) {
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
