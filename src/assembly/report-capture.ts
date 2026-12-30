import { requireReport, reportAvailable } from "../registration.ts";
import { createHash } from "node:crypto";
import type { ReportFailure } from "../surface/dispatch.ts";
import { hasReportFallback, ingestReportFallback } from "./report-jsonl.ts";
import {
  REPORT_ACTOR,
  REPORT_WRITE_BUSY_TIMEOUT_MS,
  reportHost,
} from "./reports.ts";
import { LocalState } from "./state.ts";

const REPORTS = "~builtin/forge-report-v1";

const sha256Hex = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

export interface ReportCapture {
  capture(failure: ReportFailure, harness: "cli" | "mcp"): void;
  ingest(harness?: "cli" | "mcp"): Promise<void>;
  drain(): Promise<void>;
  close(): Promise<void>;
}

export function createReportCapture(options: {
  readonly deviceRoot: string;
  readonly manifestRoot: string;
  readonly scopeRoot: string | undefined;
  readonly home: string | undefined;
}): ReportCapture {
  const state = LocalState.deviceRecords(options.deviceRoot, false, "skip");
  let queue: Promise<void> = Promise.resolve();
  let ingestPromise: Promise<void> | undefined;
  let closed = false;
  let capturing = false;
  async function runIngest(harness: "cli" | "mcp"): Promise<boolean> {
    try {
      if (!reportAvailable() || !hasReportFallback(options.deviceRoot))
        return false;
      const owner = await state.open(
        true,
        undefined,
        true,
        REPORT_WRITE_BUSY_TIMEOUT_MS,
      );
      if (owner === undefined) return false;
      const client = owner.client(REPORTS, REPORT_ACTOR);
      const host = reportHost(
        options.manifestRoot,
        options.scopeRoot,
        options.home,
        harness === "mcp",
      );
      const named = (report: { readonly op: string }) =>
        requireReport().redactReport(report.op, host.labels) === report.op
          ? report.op
          : "unknown";
      owner.withoutBusyWait(() =>
        ingestReportFallback(options.deviceRoot, {
          sha256: sha256Hex,
          fingerprint: (report) =>
            requireReport().reportFingerprint(
              sha256Hex,
              [
                named(report),
                requireReport().CORE_ERROR_CODES.has(report.code)
                  ? report.code
                  : "unknown",
                report.kind,
              ],
              requireReport().redactReport(report.message, host.labels),
            ),
          record: (report, markerKey) =>
            requireReport().recordOccurrenceWith(
              { ...report, op: named(report), auto: true },
              {
                state: {
                  get: (key) => client.get(key),
                  put: (key, value, putOptions) =>
                    client.put(key, value, putOptions),
                  putMany: (entries) => client.putMany(entries),
                  host,
                },
                crypto: { sha256: sha256Hex },
              },
              [{ key: markerKey, value: { v: 1 }, expectRevision: 0 }],
            ).fingerprint,
          seen: (key) => client.get(key) !== undefined,
        }),
      );
      return true;
    } catch {
      return true;
    }
  }

  async function write(
    failure: ReportFailure,
    harness: "cli" | "mcp",
  ): Promise<void> {
    try {
      if (!reportAvailable()) return;
      const owner = await state.open(
        true,
        undefined,
        true,
        REPORT_WRITE_BUSY_TIMEOUT_MS,
      );
      if (owner === undefined) return;
      const client = owner.client(REPORTS, REPORT_ACTOR);
      capturing = true;
      try {
        const host = reportHost(
          options.manifestRoot,
          options.scopeRoot,
          options.home,
          harness === "mcp",
        );
        const op =
          requireReport().redactReport(failure.op, host.labels) === failure.op
            ? failure.op
            : "unknown";
        requireReport().recordOccurrence(
          { ...failure, op, auto: true },
          {
            state: {
              get: (key) => client.get(key),
              put: (key, value, putOptions) =>
                client.put(key, value, putOptions),
              host,
            },
            crypto: { sha256: sha256Hex },
          },
        );
      } finally {
        capturing = false;
      }
    } catch {
      return;
    }
  }

  return {
    capture(failure, harness) {
      const eligible =
        failure.kind === "friction" ||
        (failure.kind === "bug" && failure.code === "INTERNAL") ||
        (failure.kind === "missing" && failure.code === "UNKNOWN_COMMAND");
      if (!eligible || failure.op.startsWith("report.") || closed || capturing)
        return;
      const op = failure.op.length > 43 ? "unknown" : failure.op;
      const message =
        failure.message.length > 4096
          ? `INTERNAL ${op}: message too long`
          : failure.message;
      queue = queue.then(() => write({ ...failure, op, message }, harness));
    },
    ingest(harness = "cli") {
      if (closed) return Promise.resolve();
      if (!ingestPromise) {
        ingestPromise = queue.then(async () => {
          if (!(await runIngest(harness))) ingestPromise = undefined;
        });
        queue = ingestPromise;
      }
      return ingestPromise;
    },
    drain() {
      return queue;
    },
    async close() {
      closed = true;
      await queue.catch(() => undefined);
      try {
        await state.close();
      } catch {
        return;
      }
    },
  };
}
