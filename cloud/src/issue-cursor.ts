import { canonicalJson } from "../../src/core/config/pointer.ts";
import { fail } from "./issue-read.ts";
import { sha256Hex } from "./safe-log.ts";

export const ISSUE_CURSOR_ROWS = 50_000;

export function checkIssueRows(count: number) {
  if (count > ISSUE_CURSOR_ROWS)
    throw fail("UNAVAILABLE", "Issue list is over its read budget");
}

export function issueWindow(
  project: string,
  prefix: string,
  input: object,
  ids: readonly string[],
) {
  checkIssueRows(ids.length);
  const {
    after,
    limit = 1000,
    ...filters
  } = input as { after?: string; limit?: number };
  let fingerprint: string | undefined;
  const cursor = (offset: number) => {
    fingerprint ??= sha256Hex(
      canonicalJson([project, prefix, "list", filters, ids]),
    );
    return offset + ":" + fingerprint;
  };
  const start = after === undefined ? 0 : Number(after.split(":")[0]);
  if (
    after !== undefined &&
    (!Number.isSafeInteger(start) ||
      start < 1 ||
      start >= ids.length ||
      cursor(start) !== after)
  )
    throw fail(
      "INPUT_INVALID",
      "Invalid or stale after cursor. Restart with the same filters.",
    );
  const end = start + limit;
  return { start, end, next: end < ids.length ? cursor(end) : undefined };
}
