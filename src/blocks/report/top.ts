import type { StateOwner } from "../../core/state/index.ts";
import { record } from "../../surface/dispatch.ts";
import { reportFields } from "./show.ts";

const FINGERPRINT = /^fp1:[a-f0-9]{64}(?![\s\S])/u;
const OP_LIMIT = 43;
const CODE_LIMIT = 64;
const DEFAULT_LIMIT = 20;
const HARD_LIMIT = 100;

const validDimension = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= maxLength &&
  value.isWellFormed() &&
  !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);

function topRow(recordRow: { key: string; value: unknown }) {
  if (!FINGERPRINT.test(recordRow.key)) return;
  const report = reportFields(recordRow.value, recordRow.key);
  const fields = record(recordRow.value);
  const { op, code } = fields ?? {};
  if (
    !report ||
    !validDimension(op, OP_LIMIT) ||
    !validDimension(code, CODE_LIMIT)
  )
    return;
  return {
    fingerprint: report.fingerprint,
    count: report.count,
    op,
    code,
    kind: report.kind,
    lastSeen: report.lastSeen,
  };
}

export function topReport(
  owner: StateOwner | undefined,
  ns: string,
  input: { limit?: number } = {},
): object {
  const requested =
    typeof input.limit === "number" && Number.isSafeInteger(input.limit)
      ? input.limit
      : DEFAULT_LIMIT;
  const limit = Math.min(Math.max(requested, 1), HARD_LIMIT);
  const rows = (owner?.list(ns, "fp1:") ?? []).flatMap((row) => {
    const valid = topRow(row);
    return valid === undefined ? [] : [valid];
  });
  rows.sort(
    (a, b) =>
      b.count - a.count ||
      (a.fingerprint < b.fingerprint
        ? -1
        : a.fingerprint > b.fingerprint
          ? 1
          : 0),
  );
  return { reports: rows.slice(0, limit) };
}
