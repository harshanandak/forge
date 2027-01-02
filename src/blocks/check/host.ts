import type { ResultEnvelope } from "../../generated/types.ts";
import type { CheckReceipt, GateResult, MergeResult } from "./types.ts";
import entry from "./entry.cts";
export type { MergeResult, CheckConfig, RunInput } from "./types.ts";
export type { CatalogServices } from "./services.ts";
export { validateConfiguration, runTimeoutMs } from "./budget.ts";
export {
  verifyReceipt,
  newestBlockingReceipt,
  type ReceiptSummary,
} from "./receipt.ts";

type Readback = NonNullable<MergeResult["readbackProcess"]>;
export function readbackRecord(read: Readback): Readback {
  return (
    entry as unknown as { readbackRecord(read: Readback): Readback }
  ).readbackRecord(read);
}

export function interpretResult(
  operation: { declaredOp: string; instance: string },
  envelope: ResultEnvelope,
  interruptedMerge?: MergeResult,
): ResultEnvelope {
  if (operation.declaredOp === "pr.merge") {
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
  if (operation.declaredOp === "check.gate" && envelope.ok) {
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
  if (operation.declaredOp === "check.verify" && envelope.ok) {
    const verdict = envelope.result as { ok: boolean; reason?: string };
    return verdict.ok
      ? envelope
      : {
          ...envelope,
          ok: false,
          status: "FAIL",
          error: {
            code: "CHECK_RECEIPT_INVALID",
            message: `Receipt verification failed: ${verdict.reason}.`,
            retry: "never",
          },
        };
  }
  if (operation.declaredOp !== "check.run") return envelope;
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
