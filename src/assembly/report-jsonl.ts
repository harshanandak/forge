import { join } from "node:path";
import {
  attempt,
  nodeFallbackFiles,
  type FallbackFiles,
} from "../adapters/fs/durable-io.ts";
import type { ReportKind } from "../blocks/report/fingerprint.ts";
export const REPORT_FALLBACK_NAME = "report-fallback.jsonl";
export const INGESTING_PREFIX: string = `${REPORT_FALLBACK_NAME}.ingesting-`;
const MAX_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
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
  record(report: FallbackReport, markerKey: string): string;
  seen(key: string): boolean;
}
const isString = (value: unknown): value is string => typeof value === "string";
const sized = (value: unknown, max: number): value is string =>
  isString(value) && value.length > 0 && value.length <= max;
function parseLine(
  raw: string,
): (FallbackReport & { readonly id: string }) | undefined {
  const value = attempt(() => JSON.parse(raw) as unknown);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const fields = value as Record<string, unknown>;
  const { v, id, ts, op, code, kind, message } = fields;
  if (v !== 1 || !isString(id) || !UUID.test(id)) return undefined;
  if (!isString(ts) || !TIMESTAMP.test(ts) || !Number.isFinite(Date.parse(ts)))
    return undefined;
  if (!isString(op) || op.length > 43 || !OPERATION_NAME.test(op))
    return undefined;
  if (!sized(code, 64) || !CODE.test(code)) return undefined;
  if (kind !== "bug" && kind !== "missing") return undefined;
  if (!sized(message, 4096) || /[\r\n]/.test(message) || message.trim() === "")
    return undefined;
  return { id, op, code, kind, message };
}
export function hasReportFallback(deviceRoot: string): boolean {
  const names = nodeFallbackFiles.names(deviceRoot) ?? [];
  return (
    names.includes(REPORT_FALLBACK_NAME) ||
    names.some((name) => name.startsWith(INGESTING_PREFIX))
  );
}
export function ingestReportFallback(
  deviceRoot: string,
  services: ReportFallbackServices,
  pid: number = process.pid,
  files: FallbackFiles = nodeFallbackFiles,
): void {
  const names = files.names(deviceRoot);
  if (names === undefined) return;
  const budget = { lines: 1000 };
  const claimed = `${INGESTING_PREFIX}${pid}`;
  const main = join(deviceRoot, REPORT_FALLBACK_NAME);
  const bad = join(deviceRoot, `${REPORT_FALLBACK_NAME}.bad`);
  const processFile = (path: string): void => {
    const read = files.read(path, MAX_BYTES);
    if (read.kind === "missing") return;
    if (read.kind !== "ok") {
      files.quarantine(bad, `[fallback ignored: ${read.kind}]`, MAX_BYTES);
      files.remove(path);
      return;
    }
    const segments = read.text.split("\n");
    let partial: string | undefined;
    if (read.text.endsWith("\n")) segments.pop();
    else partial = segments.pop();
    const deferred: string[] = [];
    for (const segment of segments) {
      const line = segment.endsWith("\r") ? segment.slice(0, -1) : segment;
      if (line === "") continue;
      if (budget.lines <= 0) {
        deferred.push(segment);
        continue;
      }
      budget.lines -= 1;
      const parsed = parseLine(line);
      if (parsed === undefined) {
        files.quarantine(bad, line, MAX_BYTES);
        continue;
      }
      const key = `jsonl/${services.sha256(parsed.id + services.fingerprint(parsed))}`;
      if (services.seen(key)) continue;
      services.record(parsed, key);
    }
    if (deferred.length > 0) files.append(main, `${deferred.join("\n")}\n`);
    if (partial) {
      if (Date.now() - read.mtimeMs > 60_000)
        files.quarantine(bad, partial, MAX_BYTES);
      else files.append(main, `${partial}\n`);
    }
    files.remove(path);
  };
  const leftovers = names.filter((name) => name.startsWith(INGESTING_PREFIX));
  const ordered = leftovers.sort((a, b) =>
    a === claimed ? -1 : b === claimed ? 1 : a.localeCompare(b),
  );
  for (const name of ordered) {
    const to = join(deviceRoot, claimed);
    const from = join(deviceRoot, name);
    if (name !== claimed && Date.now() - (files.modified(from) ?? 0) <= 60_000)
      continue;
    if (name !== claimed && !files.rename(from, to)) continue;
    processFile(to);
  }
  if (!(files.names(deviceRoot) ?? []).includes(REPORT_FALLBACK_NAME)) return;
  if (!files.rename(main, join(deviceRoot, claimed))) return;
  processFile(join(deviceRoot, claimed));
}
