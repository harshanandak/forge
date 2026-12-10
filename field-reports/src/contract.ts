import { parseJsonWithUniqueNames } from "../../src/contract/json-unique-names.ts";
import { SchemaRegistry } from "../../src/contract/schema.ts";
import schema from "../schemas/batch.json" with { type: "json" };

export const FIELD_REPORT_SCHEMA = "forge.field-reports/1";
export const MAX_BATCH_BYTES: number = 48 * 1024;
const DAY_MS = 86_400_000;
export const MAX_CLOSED_DAYS: number = 7;
const registry = new SchemaRegistry([schema]);
const rowPath = "#/properties/reports/items";
const rowSchema = schema.properties.reports.items;
const rowKeys = Object.keys(rowSchema.properties);
const encoder = new TextEncoder();
export const MAX_COUNT: number = rowSchema.properties.count.maximum;
export const MAX_ROWS: number = schema.properties.reports.maxItems;
export const MAX_USAGE_COUNT: number =
  schema.properties.usage.properties.opCounts.additionalProperties.maximum;
export const MAX_USAGE_KEYS: number =
  schema.properties.usage.properties.opCounts.maxProperties;
export const LOCAL_ROW_FIELDS: readonly string[] = rowKeys.filter(
  (key) => key !== "line",
);

interface FieldReportBatch {
  schemaVersion: typeof FIELD_REPORT_SCHEMA;
  installId: string;
  day: string;
  reports: FieldReportRow[];
  usage?: FieldReportUsage;
}

export interface FieldReportUsage {
  day: string;
  opCounts: Record<string, number>;
}

export interface FieldReportRow {
  fingerprint: string;
  kind: "bug" | "wrong" | "suggest" | "missing";
  count: number;
  firstSeen: string;
  lastSeen: string;
  forgeVersion: string;
  os: string;
  harness: string;
  op: "unknown";
  code: "unknown";
  line: string;
}

export interface EncodedFieldReportBatch {
  batch: FieldReportBatch;
  body: string;
  digest: string;
}

export function invalidReport(): never {
  throw new Error("FIELD_REPORT_INVALID");
}

export function eligibleClosedDay(day: number, current: number): boolean {
  const age = current - day;
  return age >= 1 && age <= MAX_CLOSED_DAYS;
}

export function publicLine(kind: unknown): string {
  if (
    typeof kind !== "string" ||
    !rowSchema.properties.kind.enum.includes(kind)
  )
    invalidReport();
  return `Forge ${kind} report; operation unknown; code unknown.`;
}

export function publicContext(
  key: "forgeVersion" | "os" | "harness",
  value: unknown,
): string {
  if (
    typeof value !== "string" ||
    registry.validate(`${rowPath}/properties/${key}`, value, "redacted").length
  )
    return "unknown";
  return value;
}

export function isWireRow(value: unknown): value is FieldReportRow {
  return registry.validate(rowPath, value, "redacted").length === 0;
}

function canonicalRow(row: FieldReportRow, midnight: string): FieldReportRow {
  if (
    row.firstSeen !== midnight ||
    row.lastSeen !== midnight ||
    encoder.encode(row.line).byteLength > 1200 ||
    row.line !== publicLine(row.kind)
  )
    invalidReport();
  const keys = rowKeys as (keyof FieldReportRow)[];
  const canonical = Object.fromEntries(keys.map((key) => [key, row[key]]));
  if (encoder.encode(JSON.stringify(canonical)).byteLength > 768)
    invalidReport();
  return canonical as unknown as FieldReportRow;
}

function canonicalUsage(
  usage: FieldReportUsage,
  day: string,
): FieldReportUsage {
  if (usage.day !== day) invalidReport();
  const opCounts = Object.fromEntries(
    Object.keys(usage.opCounts)
      .sort()
      .map((op) => [op, usage.opCounts[op] as number]),
  );
  return { day, opCounts };
}

export async function decodeFieldReportBatch(
  input: Uint8Array,
  now: number,
): Promise<EncodedFieldReportBatch> {
  if (input.byteLength > MAX_BATCH_BYTES) invalidReport();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let value: unknown;
  try {
    value = parseJsonWithUniqueNames(decoder.decode(input));
  } catch {
    invalidReport();
  }
  if (registry.validate("#", value, "redacted").length) invalidReport();
  const { schemaVersion, installId, day, reports, usage } =
    value as FieldReportBatch;
  const midnight = day + "T00:00:00.000Z";
  const at = Date.parse(midnight);
  if (
    !eligibleClosedDay(at / DAY_MS, Math.floor(now / DAY_MS)) ||
    new Date(at).toISOString() !== midnight
  )
    invalidReport();
  const rows = reports.map((row) => canonicalRow(row, midnight));
  if (new Set(rows.map((row) => row.fingerprint)).size !== rows.length)
    invalidReport();
  rows.sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
  const canonical =
    usage === undefined ? undefined : canonicalUsage(usage, day);
  const batch: FieldReportBatch = {
    schemaVersion,
    installId,
    day,
    reports: rows,
    ...(canonical ? { usage: canonical } : {}),
  };
  const body = JSON.stringify(batch);
  const bytes = encoder.encode(body);
  if (bytes.byteLength > MAX_BATCH_BYTES) invalidReport();
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const digest = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return { batch, body, digest };
}
