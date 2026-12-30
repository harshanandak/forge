import { canonicalJson } from "../../src/core/config/pointer.ts";
import { fail } from "./issue-read.ts";
import { sha256Hex } from "./safe-log.ts";

export function issueCursor(project: string, prefix: string, input: object) {
  const {
    after,
    limit: _limit,
    ...filters
  } = input as { after?: string; limit?: number };
  const encode = (id: string) =>
    id + ":" + sha256Hex(canonicalJson([project, prefix, "list", filters, id]));
  const id = after?.split(":")[0] ?? "";
  if (after !== undefined && (!id || encode(id) !== after))
    throw fail(
      "INPUT_INVALID",
      "Invalid or stale after cursor. Restart with the same filters.",
    );
  return { id, encode };
}
