import { createHash } from "node:crypto";
import { redactReport } from "../blocks/report/redact.ts";
import { recordOccurrence } from "../blocks/report/store.ts";
import type { ReportFailure } from "../surface/dispatch.ts";
import {
  REPORT_ACTOR,
  REPORT_WRITE_BUSY_TIMEOUT_MS,
  reportHost,
} from "./reports.ts";
import { LocalState } from "./state.ts";

const REPORTS = "~builtin/forge-report-v1";

export interface ReportCapture {
  capture(failure: ReportFailure, harness: "cli" | "mcp"): void;
  close(): Promise<void>;
}

export function createReportCapture(options: {
  readonly deviceRoot: string;
  readonly manifestRoot: string;
  readonly scopeRoot: string | undefined;
  readonly home: string | undefined;
}): ReportCapture {
  const state = LocalState.deviceRecords(options.deviceRoot);
  let queue: Promise<void> = Promise.resolve();
  let closed = false;
  let capturing = false;

  async function write(
    failure: ReportFailure,
    harness: "cli" | "mcp",
  ): Promise<void> {
    try {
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
          redactReport(failure.op, host.labels) === failure.op
            ? failure.op
            : "unknown";
        recordOccurrence(
          { ...failure, op, auto: true },
          {
            state: {
              get: (key) => client.get(key),
              put: (key, value, putOptions) =>
                client.put(key, value, putOptions),
              host,
            },
            crypto: {
              sha256: (text) => createHash("sha256").update(text).digest("hex"),
            },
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
