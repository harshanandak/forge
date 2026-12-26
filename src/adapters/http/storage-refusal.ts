import type { ForgeError } from "../../generated/types.ts";

export interface StorageDetails {
  readonly dimension: string;
  readonly usedBytes: number;
  readonly limitBytes: number;
  readonly buckets: number;
  readonly fillBytes: number;
}

const DIMENSIONS = [
  "transcript",
  "snapshot",
  "directory",
  "bucket",
  "rows",
  "raw",
  "leases",
] as const;

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function storageDetailsOf(value: unknown): StorageDetails | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join() !==
    "buckets,dimension,fillBytes,limitBytes,usedBytes"
  )
    return undefined;
  const { dimension, usedBytes, limitBytes, buckets, fillBytes } = record;
  if (
    typeof dimension !== "string" ||
    !(DIMENSIONS as readonly string[]).includes(dimension) ||
    !count(usedBytes) ||
    !count(limitBytes) ||
    !count(buckets) ||
    !count(fillBytes) ||
    buckets < 1 ||
    fillBytes < 1
  )
    return undefined;
  return { dimension, usedBytes, limitBytes, buckets, fillBytes };
}

const grouped = (value: number): string =>
  String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

function renderStorage(details: StorageDetails): string {
  const head = `Project storage limit exceeded: ${details.dimension} ${grouped(details.usedBytes)} of ${grouped(details.limitBytes)}`;
  if (details.dimension === "rows" || details.dimension === "leases")
    return head;
  if (details.dimension === "snapshot")
    return `${head} bytes (${details.buckets} buckets x ${grouped(details.fillBytes)} bytes)`;
  return `${head} bytes`;
}

export function storageRefusal(
  code: string,
  details?: StorageDetails,
  message?: string,
): ForgeError | undefined {
  if (code === "QUOTA_EXHAUSTED")
    return {
      code,
      message: "Durable Object daily quota exhausted; retry after 00:00 UTC",
      retry: "safe",
    };
  if (code === "STORAGE_LIMIT_EXCEEDED") {
    const checked =
      details === undefined ? undefined : storageDetailsOf(details);
    if (checked?.dimension === "leases")
      return {
        code,
        message: `Too many live claims (limit ${checked.limitBytes}). Release one with forge issue release <id> and retry.`,
        retry: "reconcile_first",
      };
    return {
      code,
      message:
        message ??
        (checked === undefined
          ? "Project storage limit exceeded"
          : renderStorage(checked)),
      retry: "never",
    };
  }
}
