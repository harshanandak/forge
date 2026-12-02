import { isDeepStrictEqual } from "node:util";
import type { StateOwner } from "../../core/state/index.ts";
import { digest, refuse } from "../../core/trust/index.ts";
import { validateTimestamp } from "../../generated/validators.ts";
import { record } from "../../surface/dispatch.ts";
import {
  emptyObservations,
  renderReportBundle,
  UNAVAILABLE,
} from "./bundle.ts";

const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const validSummary = (s: unknown): s is string =>
  typeof s === "string" &&
  s.isWellFormed() &&
  /^[^\p{Cc}\p{Cf}\u2028\u2029]+(?![\s\S])/u.test(s) &&
  [...s].length <= 300;
const RELEASE = /^(unavailable|\d+\.\d+\.\d+(-[\w.-]+)?)(?![\s\S])/u;
const SHA = /^(unavailable|[a-f0-9]{40})(?![\s\S])/u;
const COMMAND = "forge report create [input redacted]";
const POSTING = ["unlinked", "pending", "posted", "failed", "uncertain"];

function reportFields(value: unknown, fingerprint: string) {
  const row = record(value);
  if (row?.fingerprint !== fingerprint) return;
  const { count, firstSeen, lastSeen, summary, kind } = row;
  if (
    positive(count) &&
    validSummary(summary) &&
    ["bug", "wrong", "suggest", "missing"].includes(kind as string) &&
    validateTimestamp(firstSeen).ok &&
    validateTimestamp(lastSeen).ok
  )
    return { fingerprint, count, firstSeen, lastSeen, summary, kind };
}

function validBundle(
  value: unknown,
  fingerprint: string,
  runtimeKeys: readonly string[],
): value is Parameters<typeof renderReportBundle>[0] {
  const bundle = record(value);
  if (!bundle) return false;
  const {
    revision,
    count,
    capturedAt,
    summary,
    command,
    build,
    project,
    ...fixed
  } = bundle;
  const runtime = record(build);
  if (!runtime || Object.keys(runtime).length !== runtimeKeys.length + 2)
    return false;
  return (
    positive(revision) &&
    positive(count) &&
    validSummary(summary) &&
    validateTimestamp(capturedAt).ok &&
    (command === COMMAND || command === COMMAND + " --kind [input redacted]") &&
    ["forge", ...runtimeKeys].every((key) => {
      const version = runtime[key];
      return (
        typeof version === "string" &&
        version.length <= 64 &&
        RELEASE.test(version)
      );
    }) &&
    typeof runtime.sha === "string" &&
    SHA.test(runtime.sha) &&
    (project === UNAVAILABLE || project === "[redacted]") &&
    isDeepStrictEqual(fixed, {
      v: 1,
      fingerprint,
      ...emptyObservations(),
      timings: [],
      model: UNAVAILABLE,
      thread: UNAVAILABLE,
      transcript: UNAVAILABLE,
    })
  );
}

function posting(
  owner: StateOwner | undefined,
  fingerprint: string,
  revision: number,
) {
  try {
    for (const key of [`failed/${fingerprint}`, fingerprint]) {
      const receipt = record(
        owner?.getBounded("~builtin/forge-report-posting-v1", key, 2048)?.value,
      );
      if (receipt?.revision !== revision) continue;
      const { status } = receipt;
      if (status === "appending") return "pending";
      if (typeof status === "string" && POSTING.includes(status)) return status;
    }
  } catch {
    return UNAVAILABLE;
  }
  return UNAVAILABLE;
}

export function showReport(
  owner: StateOwner | undefined,
  ns: string,
  { fingerprint, bundle: requested }: { fingerprint: string; bundle?: boolean },
  runtimeKeys: readonly string[],
): object {
  const read = (key: string, limit: number, message: string) => {
    try {
      return owner?.getBounded(ns, key, limit);
    } catch {
      refuse("UNAVAILABLE", message);
    }
  };
  const invalidReport = "Stored report is invalid.";
  const saved = read(fingerprint, 4096, invalidReport);
  if (!saved) refuse("NOT_FOUND", "Device report was not found.");
  const report = reportFields(saved.value, fingerprint);
  if (!report) refuse("UNAVAILABLE", invalidReport);
  if (!requested) return { report };

  const invalidBundle = "Stored report bundle is invalid.";
  const diagnostic = read(`bundle/${fingerprint}`, 24 * 1024, invalidBundle);
  if (!diagnostic) return { report, bundle: null, unavailable: "no-bundle" };
  const bundle = diagnostic.value;
  if (
    !validBundle(bundle, fingerprint, runtimeKeys) ||
    bundle.revision > saved.revision ||
    bundle.count > report.count
  )
    refuse("UNAVAILABLE", invalidBundle);
  return {
    report,
    bundle,
    brief: renderReportBundle(bundle, digest(JSON.stringify(bundle)).slice(7)),
    posting: posting(owner, fingerprint, bundle.revision),
  };
}
