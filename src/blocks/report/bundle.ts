import { Buffer } from "node:buffer";
import { validateTimestamp } from "../../generated/validators.ts";
import { redactReport } from "./redact.ts";
import type { PreparedOccurrence } from "./store.ts";

export const UNAVAILABLE = "unavailable";
interface Frame {
  module: string;
  symbol: string;
  line: number;
  column: number;
}

export interface RecentOperation {
  op: string;
  status: "OK" | "FAIL" | "INCOMPLETE";
  code: string | null;
  durationMs: number;
  at: string;
}

export interface Observations {
  recent: RecentOperation[];
  stack: typeof UNAVAILABLE | { op: string; frames: Frame[] };
  omitted: { stack: number; recent: number };
}

export interface ObservationValidation {
  observed: Observations;
  manifestUnavailable: boolean;
}

interface ReportBundle extends Observations {
  v: 1;
  fingerprint: string;
  revision: number;
  count: number;
  capturedAt: string;
  summary: string;
  command: string;
  build: Readonly<Record<string, string>> & { forge: string; sha: string };
  project: string;
  timings: [];
  model: typeof UNAVAILABLE;
  thread: typeof UNAVAILABLE;
  transcript: typeof UNAVAILABLE;
}

export function emptyObservations(): Observations {
  return { recent: [], stack: UNAVAILABLE, omitted: { stack: 0, recent: 0 } };
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

const natural = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function release(value: string | undefined): string {
  return value &&
    value.length <= 64 &&
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(value)
    ? value
    : UNAVAILABLE;
}

export function buildReportBundle(
  occurrence: Omit<PreparedOccurrence, "value"> & {
    value: Pick<PreparedOccurrence["value"], "summary" | "count" | "lastSeen">;
  },
  observed: Observations,
  build: {
    forge: string;
    sha: string | null;
    runtime: Readonly<Record<string, string>>;
  },
  project: string | undefined,
  hasKind: boolean,
): ReportBundle {
  const { key: fingerprint, value, expectRevision } = occurrence;
  const { summary, count, lastSeen: capturedAt } = value;
  const revision = expectRevision + 1;
  const sha = build.sha ?? "";
  if (
    !/^fp1:[a-f0-9]{64}(?![\s\S])/u.test(fingerprint) ||
    !natural(revision) ||
    revision < 1 ||
    !natural(count) ||
    count < 1 ||
    !summary.isWellFormed() ||
    !validateTimestamp(capturedAt).ok
  )
    throw new Error("Invalid report bundle identity");
  const command = redactReport(
    "forge report create [input redacted]" +
      (hasKind ? " --kind [input redacted]" : ""),
    [],
  );
  const bundle: ReportBundle = {
    v: 1,
    fingerprint,
    revision,
    count,
    capturedAt,
    summary,
    command,
    ...observed,
    build: {
      forge: release(build.forge),
      sha: /^[a-f0-9]{40}$/u.test(sha) ? sha : UNAVAILABLE,
      ...Object.fromEntries(
        Object.entries(build.runtime).map(([name, version]) => [
          name,
          release(version),
        ]),
      ),
    },
    project: project ?? UNAVAILABLE,
    timings: [],
    model: UNAVAILABLE,
    thread: UNAVAILABLE,
    transcript: UNAVAILABLE,
  };
  if (bytes(bundle) > 24 * 1024)
    throw new Error("Report bundle exceeds its byte limit");
  return bundle;
}

export function renderReportBundle(
  bundle: ReportBundle,
  digest: string,
): string {
  const text = `Report ${bundle.fingerprint} revision ${bundle.revision} digest ${digest}\n\nRecent operations are limited to available local observations.\n\n${JSON.stringify(bundle, null, 2)}`;
  if (Buffer.byteLength(text) > 32 * 1024)
    throw new Error("Report brief exceeds its byte limit");
  return text;
}
