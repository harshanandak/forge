import type { Catalog } from "../core/catalog/index.ts";
import type { ResultEnvelope, SuccessEnvelope } from "../generated/types.ts";
import { requireCheck, type MergeResult } from "../registration.ts";

/** Runtime has validated the receipt; every surface consumes this same outcome. */
export function checkResult(
  catalog: Catalog,
  op: string,
  envelope: ResultEnvelope,
  interruptedMerge?: MergeResult,
): ResultEnvelope {
  const { block, operation } = catalog.resolve(op);
  if (block.manifest.id !== "forge/check") return envelope;
  return requireCheck().interpretResult(operation, envelope, interruptedMerge);
}

export function operationResult(
  declaredOp: "issue.lint" | "lane.close" | "cloud.remote-connect",
  envelope: SuccessEnvelope,
): ResultEnvelope {
  const result = envelope.result as Record<string, unknown>;
  if (
    declaredOp === "issue.lint" &&
    Array.isArray(result.problems) &&
    result.problems.length
  )
    return {
      ...envelope,
      ok: false,
      status: "FAIL",
      error: {
        code: "ISSUE_LINT_FAILED",
        message: "Fix the issue problems listed in result.problems.",
        retry: "never",
      },
    };
  if (declaredOp === "lane.close" && result.leftover !== undefined)
    return {
      ...envelope,
      ok: false,
      status: "INCOMPLETE",
      error: {
        code: "LANE_CLEANUP_INCOMPLETE",
        message:
          "The lane closed but cleanup is unfinished. Inspect result.leftover before removing any files.",
        retry: "reconcile_first",
      },
    };
  if (
    declaredOp === "cloud.remote-connect" &&
    typeof result.tunnelsLeft === "number" &&
    result.tunnelsLeft > 0
  )
    return {
      ...envelope,
      ok: false,
      status: "INCOMPLETE",
      error: {
        code: "TUNNEL_CLEANUP_INCOMPLETE",
        message:
          "The new connection was saved. Follow result.guidance to stop the previous tunnels.",
        retry: "reconcile_first",
      },
    };
  return envelope;
}
