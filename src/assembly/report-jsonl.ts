import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ReportKind } from "../blocks/report/fingerprint.ts";

export const REPORT_FALLBACK_NAME = "report-fallback.jsonl";
const BAD_NAME = `${REPORT_FALLBACK_NAME}.bad`;
const INGESTING_PREFIX = `${REPORT_FALLBACK_NAME}.ingesting-`;
const MAX_BYTES = 256 * 1024;
const MAX_LINES = 1000;
const MAX_MESSAGE = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const OPERATION_NAME_LIMIT = 43;
const OPERATION_NAME =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const CODE = /^[A-Z][A-Z0-9_]*$/;

export interface FallbackReport {
  readonly op: string;
  readonly code: string;
  readonly kind: Extract<ReportKind, "bug" | "missing">;
  readonly message: string;
}

export interface ReportFallbackServices {
  sha256(text: string): string;
  fingerprint(report: FallbackReport): string;
  record(report: FallbackReport): string;
  seen(key: string): boolean;
  mark(key: string): void;
}

interface ParsedReport extends FallbackReport {
  readonly id: string;
}

function parseLine(raw: string): ParsedReport | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const fields = value as Record<string, unknown>;
  const { v, id, ts, op, code, kind, message } = fields;
  if (v !== 1) return undefined;
  if (typeof id !== "string" || !UUID.test(id)) return undefined;
  if (
    typeof ts !== "string" ||
    !TIMESTAMP.test(ts) ||
    !Number.isFinite(Date.parse(ts))
  )
    return undefined;
  if (
    typeof op !== "string" ||
    op.length > OPERATION_NAME_LIMIT ||
    !OPERATION_NAME.test(op)
  )
    return undefined;
  if (
    typeof code !== "string" ||
    code.length === 0 ||
    code.length > 64 ||
    !CODE.test(code)
  )
    return undefined;
  if (kind !== "bug" && kind !== "missing") return undefined;
  if (
    typeof message !== "string" ||
    message.length === 0 ||
    message.length > MAX_MESSAGE ||
    /[\r\n]/.test(message) ||
    message.trim() === ""
  )
    return undefined;
  return { id, op, code, kind, message };
}

function quarantine(deviceRoot: string, line: string): void {
  const path = join(deviceRoot, BAD_NAME);
  let current: string;
  try {
    current = readFileSync(path, "utf8");
  } catch {
    current = "";
  }
  const merged = Buffer.from(`${current}${line}\n`);
  writeFileSync(
    path,
    merged.length > MAX_BYTES
      ? merged.subarray(merged.length - MAX_BYTES)
      : merged,
  );
}

interface Budget {
  lines: number;
  bytes: number;
}

function processFile(
  deviceRoot: string,
  path: string,
  services: ReportFallbackServices,
  budget: Budget,
): void {
  const main = join(deviceRoot, REPORT_FALLBACK_NAME);
  const text = readFileSync(path, "utf8");
  const terminated = text.endsWith("\n");
  const segments = text.split("\n");
  if (terminated) segments.pop();
  let partial: string | undefined;
  if (!terminated && segments.length > 0) partial = segments.pop();
  const deferred: string[] = [];
  for (const segment of segments) {
    const line = segment.endsWith("\r") ? segment.slice(0, -1) : segment;
    if (line === "") continue;
    const bytes = Buffer.byteLength(segment) + 1;
    if (budget.lines <= 0 || bytes > budget.bytes) {
      deferred.push(segment);
      continue;
    }
    budget.lines -= 1;
    budget.bytes -= bytes;
    const parsed = parseLine(line);
    if (parsed === undefined) {
      quarantine(deviceRoot, line);
      continue;
    }
    const { id, ...report } = parsed;
    const fingerprint = services.fingerprint(report);
    const key = `jsonl/${services.sha256(id + fingerprint)}`;
    if (services.seen(key)) continue;
    const recorded = services.record(report);
    services.mark(`jsonl/${services.sha256(id + recorded)}`);
  }
  if (deferred.length > 0) appendFileSync(main, `${deferred.join("\n")}\n`);
  if (partial) appendFileSync(main, partial);
  unlinkSync(path);
}

export function hasReportFallback(deviceRoot: string): boolean {
  let names: string[];
  try {
    names = readdirSync(deviceRoot);
  } catch {
    return false;
  }
  return names.some(
    (name) =>
      name === REPORT_FALLBACK_NAME || name.startsWith(INGESTING_PREFIX),
  );
}

export function ingestReportFallback(
  deviceRoot: string,
  services: ReportFallbackServices,
  pid: number = process.pid,
): void {
  let names: string[];
  try {
    names = readdirSync(deviceRoot);
  } catch {
    return;
  }
  const budget: Budget = { lines: MAX_LINES, bytes: MAX_BYTES };
  const leftovers = names
    .filter((name) => name.startsWith(INGESTING_PREFIX))
    .sort();
  for (const name of leftovers)
    processFile(deviceRoot, join(deviceRoot, name), services, budget);
  const main = join(deviceRoot, REPORT_FALLBACK_NAME);
  if (!existsSync(main)) return;
  const target = join(deviceRoot, `${INGESTING_PREFIX}${pid}`);
  if (existsSync(target)) return;
  renameSync(main, target);
  processFile(deviceRoot, target, services, budget);
}
