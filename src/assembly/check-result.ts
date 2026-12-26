import type { Catalog } from "../core/catalog/index.ts";
import type { ResultEnvelope, SuccessEnvelope } from "../generated/types.ts";
import type {
  CheckReceipt,
  GateResult,
  MergeResult,
} from "../blocks/check/types.ts";

/** Runtime has validated the receipt; every surface consumes this same outcome. */
export function checkResult(
  catalog: Catalog,
  op: string,
  envelope: ResultEnvelope,
  interruptedMerge?: MergeResult,
): ResultEnvelope {
  const { block, operation } = catalog.resolve(op);
  if (
    block.manifest.id === "forge/check" &&
    operation.declaredOp === "pr.merge"
  ) {
    const interrupted =
      !envelope.ok &&
      ["INVOCATION_TIMEOUT", "INVOCATION_CANCELLED"].includes(
        envelope.error.code,
      );
    const merge = envelope.ok
      ? (envelope.result as MergeResult)
      : interrupted
        ? interruptedMerge
        : undefined;
    if (!merge) return envelope;
    if (merge.outcome === "MERGED") return envelope;
    return {
      ...envelope,
      ok: false,
      result: merge,
      status: merge.outcome === "MERGE_UNVERIFIED" ? "INCOMPLETE" : "FAIL",
      error: {
        ...(!envelope.ok ? envelope.error : {}),
        code:
          merge.outcome === "REFUSED" ? "CHECK_GATE_REFUSED" : merge.outcome,
        message:
          merge.outcome === "REFUSED"
            ? "Merge gate refused; inspect result.gate.reasons and repair the evidence."
            : merge.outcome === "MERGE_UNVERIFIED"
              ? "Merge could not be verified; run gh pr view <n> --json state,mergeCommit,headRefOid. Reconciled only if state is MERGED, headRefOid equals result.head, and mergeCommit.oid is valid; otherwise the merge is not verified: stop."
              : merge.outcome === "HEAD_MOVED"
                ? "Pull request head moved; rerun the merge gate."
                : "GitHub refused the merge; inspect result.detail.",
        retry: "reconcile_first",
      },
    };
  }
  if (
    block.manifest.id === "forge/check" &&
    operation.declaredOp === "check.gate" &&
    envelope.ok
  ) {
    const gate = envelope.result as GateResult;
    if (gate.verdict === "PASS") return envelope;
    return {
      ...envelope,
      ok: false,
      status: "FAIL",
      error: {
        code: "CHECK_GATE_REFUSED",
        message:
          "Merge gate refused; inspect result.reasons and repair the evidence before merging.",
        retry: "reconcile_first",
      },
    };
  }
  if (
    block.manifest.id !== "forge/check" ||
    operation.declaredOp !== "check.run"
  )
    return envelope;
  if (!envelope.ok) return envelope;
  const receipt = envelope.result as CheckReceipt;
  if (receipt.status === "PASS") return envelope;
  const remedy =
    receipt.status === "NOT_EXECUTED"
      ? `Declare commands in blocks.${operation.instance}.config.commands in .forge/config.yaml and select a declared check.`
      : receipt.status === "FAIL"
        ? "Fix the failing command and rerun the checks."
        : "Inspect result.runs for the reason; repair the executable/environment or increase the declared timeout, then rerun.";
  return {
    ...envelope,
    ok: false,
    status: receipt.status === "FAIL" ? "FAIL" : "INCOMPLETE",
    error: {
      code: `CHECK_${receipt.status}`,
      message: `Checks ${receipt.status}. ${remedy}`,
      retry: "reconcile_first",
    },
  };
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
