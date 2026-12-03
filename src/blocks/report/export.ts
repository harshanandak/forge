import * as wire from "../../../field-reports/src/contract.ts";
import { redactReport } from "./redact.ts";

export interface BuiltFieldReportBatch extends wire.EncodedFieldReportBatch {
  rejectedRows: "FIELD_REPORT_INVALID_ROW"[];
}

function ownData(value: object, key: PropertyKey): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key);
  if (!property || !Object.hasOwn(property, "value")) wire.invalidReport();
  return property.value;
}

function readFields(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || !value) wire.invalidReport();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    wire.invalidReport();
  const fields: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !keys.includes(key)) wire.invalidReport();
    fields[key] = ownData(value, key);
  }
  return fields;
}

function capturedOn(value: unknown, day: string): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  return value.startsWith(day + "T") && new Date(value).toJSON() === value;
}

function projectRow(
  value: unknown,
  day: string,
  labels: readonly string[],
): wire.FieldReportRow {
  const fields = readFields(value, wire.LOCAL_ROW_FIELDS);
  const { fingerprint, kind, count, firstSeen, lastSeen } = fields;
  if (typeof fingerprint !== "string" || typeof kind !== "string")
    wire.invalidReport();
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1)
    wire.invalidReport();
  if (
    !capturedOn(firstSeen, day) ||
    !capturedOn(lastSeen, day) ||
    firstSeen > lastSeen
  )
    wire.invalidReport();
  const midnight = day + "T00:00:00.000Z";
  const line = wire.publicLine(kind);
  const row = {
    fingerprint,
    kind,
    count: Math.min(count, wire.MAX_COUNT),
    firstSeen: midnight,
    lastSeen: midnight,
    forgeVersion: wire.publicContext("forgeVersion", fields.forgeVersion),
    os: wire.publicContext("os", fields.os),
    harness: wire.publicContext("harness", fields.harness),
    op: "unknown",
    code: "unknown",
    line,
  };
  if (redactReport(kind, labels) !== kind || !wire.isWireRow(row))
    wire.invalidReport();
  return row;
}

export async function buildFieldReportBatch(
  input: unknown,
  now: number,
  labels: readonly string[] = [],
): Promise<BuiltFieldReportBatch> {
  try {
    const { installId, day, reports } = readFields(input, [
      "installId",
      "day",
      "reports",
    ]);
    if (typeof installId !== "string" || typeof day !== "string")
      wire.invalidReport();
    if (installId.length !== 36 || day.length !== 10) wire.invalidReport();
    if (!Array.isArray(reports) || reports.length > wire.MAX_ROWS)
      wire.invalidReport();
    if (Reflect.ownKeys(reports).length !== reports.length + 1)
      wire.invalidReport();
    const rows: wire.FieldReportRow[] = [];
    const rejectedRows: BuiltFieldReportBatch["rejectedRows"] = [];
    for (let index = 0; index < reports.length; index += 1) {
      if (!Object.hasOwn(reports, index)) wire.invalidReport();
      try {
        rows.push(projectRow(ownData(reports, index), day, labels));
      } catch {
        rejectedRows.push("FIELD_REPORT_INVALID_ROW");
      }
    }
    const batch = {
      schemaVersion: wire.FIELD_REPORT_SCHEMA,
      installId,
      day,
      reports: rows,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(batch));
    const encoded = await wire.decodeFieldReportBatch(bytes, now);
    return { ...encoded, rejectedRows };
  } catch {
    return wire.invalidReport();
  }
}
