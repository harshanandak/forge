import type { ResultEnvelope } from "../generated/types.ts";

type Warning = ResultEnvelope["warnings"][number];
export const MAX_WARNINGS = 32;
const omissionCodes = new Set(["WARNINGS_OMITTED", "WORK_FILE_MAP_TRUNCATED"]);
const omissionText = " warning rows omitted at the envelope limit.";

export function boundWarnings(
  rows: readonly Warning[],
  omitted = 0,
  code = "WARNINGS_OMITTED",
): Warning[] {
  if (omitted === 0 && rows.length <= MAX_WARNINGS) return [...rows];
  const cleanup: Warning[] = [];
  const others: Warning[] = [];
  let count = omitted;
  for (const row of rows)
    if (omissionCodes.has(row.code)) count += Number.parseInt(row.message, 10);
    else (row.code === "SERVICE_CLEANUP_FAILED" ? cleanup : others).push(row);
  const kept = [...cleanup, ...others].slice(0, MAX_WARNINGS - 1);
  count += cleanup.length + others.length - kept.length;
  return [...kept, { code, message: `${count}${omissionText}` }];
}
