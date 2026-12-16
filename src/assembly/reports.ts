import { homedir, userInfo } from "node:os";
import { basename } from "node:path";
import { redactReport } from "../blocks/report/redact.ts";
import type { ReportHost } from "../blocks/report/types.ts";
import { explicitlySelected, type McpCandidate } from "../contract/mcp.ts";
import type { Actor, McpExposure, ResultEnvelope } from "../generated/types.ts";
import { version } from "../version.ts";
import { readProjectManifest } from "./project-manifest.ts";

export const REPORT_SOURCE = { builtin: "forge/report" } as const;
export const REPORT_OP = "report.create";
const REPORT_CONFIGURE = "report.configure";
export const REPORT_ACTOR: Actor = Object.freeze({
  kind: "agent",
  id: "forge-report",
});
export const REPORT_WRITE_BUSY_TIMEOUT_MS = 0;

export function belongsToReport(
  catalog: { list(requestedOp?: string): readonly McpCandidate[] },
  op: string,
): boolean {
  return catalog
    .list(op)
    .some(
      (entry) =>
        entry.op === op &&
        entry.builtin === true &&
        entry.blockId === REPORT_SOURCE.builtin,
    );
}

export function isReportFiling(
  entry: Pick<McpCandidate, "builtin" | "blockId" | "declaredOp"> | undefined,
): boolean {
  return isBuiltinReportOperation(entry, REPORT_OP);
}

export function isReportConfigure(
  entry: Pick<McpCandidate, "builtin" | "blockId" | "declaredOp"> | undefined,
): boolean {
  return isBuiltinReportOperation(entry, REPORT_CONFIGURE);
}

export const isReportShow = (entry: McpCandidate | undefined): boolean =>
  isBuiltinReportOperation(entry, "report.show");

export const isReportTop = (
  entry: Pick<McpCandidate, "builtin" | "blockId" | "declaredOp"> | undefined,
): boolean => isBuiltinReportOperation(entry, "report.top");

export const isReportPromote = (
  entry: Pick<McpCandidate, "builtin" | "blockId" | "declaredOp"> | undefined,
): boolean => isBuiltinReportOperation(entry, "report.promote");

export function reportSharingOperation(
  entry: Pick<McpCandidate, "builtin" | "blockId" | "declaredOp"> | undefined,
): "report.share" | "report.sharing" | "report.preview" | undefined {
  const op = entry?.declaredOp;
  if (
    (op === "report.share" ||
      op === "report.sharing" ||
      op === "report.preview") &&
    isBuiltinReportOperation(entry, op)
  )
    return op;
  return undefined;
}

function isBuiltinReportOperation(
  entry: Pick<McpCandidate, "builtin" | "blockId" | "declaredOp"> | undefined,
  op: string,
): boolean {
  return (
    entry?.builtin === true &&
    entry.blockId === REPORT_SOURCE.builtin &&
    entry.declaredOp === op
  );
}

export function exposesReport(
  entry: McpCandidate | undefined,
  exposure: McpExposure | undefined,
): boolean {
  if (!entry) return true;
  const showing = isReportShow(entry);
  const topping = isReportTop(entry);
  const promoting = isReportPromote(entry);
  const filing = isReportFiling(entry);
  if (
    !showing &&
    !topping &&
    !promoting &&
    !filing &&
    !isReportConfigure(entry) &&
    !reportSharingOperation(entry)
  )
    return true;
  const effectsAllowed =
    entry.declaration.effects.length === 0 || exposure?.readOnly !== true;
  if (filing) return effectsAllowed;
  return effectsAllowed && explicitlySelected(entry.op, exposure?.expose ?? []);
}

export function exposesReportSkill(
  entry: McpCandidate | undefined,
  exposure: McpExposure | undefined,
): boolean {
  return (
    exposesReport(entry, exposure) &&
    (!isReportFiling(entry) || exposure !== undefined)
  );
}

export function reportHost(
  manifestRoot: string,
  scopeRoot: string | undefined,
  home: string | undefined,
  mcp: boolean,
): ReportHost {
  const labels = [basename(home || homedir())];
  if (scopeRoot !== undefined) labels.push(basename(manifestRoot));
  try {
    labels.push(userInfo().username);
  } catch {
    labels.push("");
  }
  let project: string | undefined;
  try {
    const name = readProjectManifest(manifestRoot)?.name;
    if (name !== undefined) {
      labels.push(name);
      project = redactReport(name, labels);
    }
  } catch {
    labels.push("");
  }
  return {
    labels: labels.filter(Boolean),
    ...(project === undefined ? {} : { project }),
    context: {
      forgeVersion: version,
      os: process.platform,
      harness: mcp ? "mcp" : "cli",
    },
    now: Date.now,
  };
}

export function privateReportResult(
  op: string,
  result: ResultEnvelope,
): ResultEnvelope {
  if (result.ok) return { ...result, warnings: [] };
  const { code, retry } = result.error;
  return {
    ok: false,
    op,
    status: result.status,
    error: { code, retry, message: "Could not file a device report." },
    warnings: [],
  };
}
