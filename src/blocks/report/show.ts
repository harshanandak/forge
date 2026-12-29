import { isDeepStrictEqual } from "node:util";
import type { StateOwner } from "../../core/state/index.ts";
import { digest, refuse } from "../../core/trust/index.ts";
import { validateTimestamp } from "../../generated/validators.ts";
import { record } from "../../surface/dispatch.ts";
import {
  buildReportBundle,
  type Observations,
  renderReportBundle,
  UNAVAILABLE,
  type ObservationValidation,
} from "./bundle.ts";
import type { ReportKind } from "./fingerprint.ts";
import { detailKeys } from "./types.ts";

const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const validSummary = (s: unknown): s is string =>
  typeof s === "string" &&
  s.isWellFormed() &&
  /^[^\p{Cc}\p{Cf}\u2028\u2029]+(?![\s\S])/u.test(s) &&
  [...s].length <= 300;
const POSTING = ["unlinked", "pending", "posted", "failed", "uncertain"];

export function reportFields(
  value: unknown,
  fingerprint: string,
):
  | {
      fingerprint: string;
      count: number;
      firstSeen: string;
      lastSeen: string;
      summary: string;
      kind: ReportKind;
    }
  | undefined {
  const row = record(value);
  if (row?.fingerprint !== fingerprint) return;
  const { count, summary, kind } = row;
  const { firstSeen, lastSeen } = row as {
    firstSeen: string;
    lastSeen: string;
  };
  if (
    positive(count) &&
    validSummary(summary) &&
    ["bug", "wrong", "suggest", "missing", "friction"].includes(
      kind as string,
    ) &&
    validateTimestamp(firstSeen).ok &&
    validateTimestamp(lastSeen).ok
  )
    return {
      fingerprint,
      count,
      firstSeen,
      lastSeen,
      summary,
      kind: kind as ReportKind,
    };
}

function validBundle(
  value: unknown,
  report: NonNullable<ReturnType<typeof reportFields>>,
  revision: number,
  runtimeKeys: readonly string[],
  observed: Observations,
): value is Parameters<typeof renderReportBundle>[0] {
  const bundle = record(value);
  const build = record(bundle?.build);
  if (!bundle || !build) return false;
  const field = (key: string) => {
    const value = build[key];
    return typeof value === "string" ? value : UNAVAILABLE;
  };
  const expected = buildReportBundle(
    { key: report.fingerprint, value: report, expectRevision: revision - 1 },
    observed,
    {
      forge: field("forge"),
      sha: field("sha"),
      runtime: Object.fromEntries(runtimeKeys.map((key) => [key, field(key)])),
    },
    bundle.project === "[redacted]" ? bundle.project : undefined,
    bundle.command ===
      "forge report create [input redacted] --kind [input redacted]",
  );
  return isDeepStrictEqual(value, expected);
}

export function showReport(
  owner: StateOwner | undefined,
  ns: string,
  { fingerprint, bundle: requested }: { fingerprint: string; bundle?: boolean },
  runtimeKeys: readonly string[],
  observations: (value: unknown) => ObservationValidation | undefined,
): object {
  const keys: Parameters<StateOwner["getBounded"]> = [
    [ns, fingerprint, 104 * 1024],
  ];
  const journal = "~builtin/forge-report-posting-v1";
  if (requested)
    keys.push(
      [ns, `bundle/${fingerprint}`, 24 * 1024],
      [journal, `failed/${fingerprint}`, 2048],
      [journal, fingerprint, 2048],
    );
  const [saved, diagnostic, ...receipts] = owner?.getBounded(...keys) ?? [];
  if (saved === undefined) refuse("NOT_FOUND", "Device report was not found.");
  const summary = reportFields(saved?.value, fingerprint);
  if (!saved || !summary) refuse("UNAVAILABLE", "Stored report is invalid.");
  const fields = record(saved.value)!;
  const report = {
    ...summary,
    ...Object.fromEntries(
      detailKeys
        .filter((key) => typeof fields[key] === "string")
        .map((key) => [key, fields[key]]),
    ),
  };
  if (!requested) return { report };

  const bundle = diagnostic?.value;
  const revision = record(bundle)?.revision;
  const stale = positive(revision) && revision !== saved.revision;
  if (diagnostic === undefined || stale)
    return { report, bundle: null, unavailable: "no-bundle" };
  const verified = observations(bundle);
  if (
    !verified ||
    !validBundle(bundle, report, saved.revision, runtimeKeys, verified.observed)
  )
    refuse("UNAVAILABLE", "Stored report bundle is invalid.");
  if (verified.manifestUnavailable)
    return { report, bundle: null, unavailable: "manifest-unavailable" };
  const status = receipts
    .map((r) => record(r?.value))
    .find((r) => r?.revision === revision)?.status;
  const posting = status === "appending" ? "pending" : (status as string);
  return {
    report,
    bundle,
    brief: renderReportBundle(bundle, digest(JSON.stringify(bundle)).slice(7)),
    posting: POSTING.includes(posting) ? posting : UNAVAILABLE,
  };
}
