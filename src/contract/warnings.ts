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
  const isTotal = ({ code, message }: Warning) =>
    omissionCodes.has(code) && /^\d+ /.test(message);
  const totals = rows.filter(isTotal);
  const others = rows.filter((row) => !isTotal(row));
  const kept = others.slice(0, MAX_WARNINGS - 1);
  let count = omitted + others.length - kept.length;
  for (const { message } of totals) count += Number.parseInt(message, 10);
  return [...kept, { code, message: `${count}${omissionText}` }];
}

export function boundWarningsWithNotices(
  rows: readonly Warning[],
  notices: readonly Warning[],
): Warning[] {
  if (notices.length === 0) return boundWarnings(rows);
  return boundWarnings(
    rows.length + notices.length > MAX_WARNINGS
      ? [...notices, ...rows]
      : [...rows, ...notices],
  );
}
