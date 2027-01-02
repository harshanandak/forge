import { onAbort } from "../contract/abort.ts";
import type { ResultEnvelope } from "../generated/types.ts";
import type { McpTransportHandlers } from "../ports/mcp-transport.ts";
import { success } from "./dispatch.ts";
import { failure } from "./result.ts";

type Confirm = () => Promise<void>;
type Call = { name: string; arguments?: Record<string, unknown> };

function bytes(value: unknown) {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(text));
}

export interface BatchRuntime {
  callTool: McpTransportHandlers["callTool"];
  pending: WeakMap<object, Confirm>;
  timeout?: number;
}

export async function runBatch(
  { callTool, pending, timeout = 60000 }: BatchRuntime,
  { calls }: { calls: Call[] },
  parent?: AbortSignal,
): Promise<ResultEnvelope> {
  if (
    calls.some(
      ({ name, arguments: args }) =>
        name === "catalog_batch" ||
        (name === "catalog_call" && args?.op === "catalog.batch"),
    )
  )
    return failure("INPUT_INVALID", "A batch cannot contain catalog.batch.");
  const deadline = AbortSignal.timeout(timeout);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  let offAbort = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    offAbort = onAbort(signal, () => reject(new Error("Batch interrupted.")));
  });
  interrupted.catch(() => undefined);
  const results: unknown[] = [];
  const confirmations: Confirm[] = [];
  let remaining = 256 * 1024 - 4096;
  let reason = "";
  try {
    for (const call of calls) {
      if (signal.aborted) {
        reason = deadline.aborted ? "Deadline exceeded." : "Cancelled.";
        break;
      }
      let answer: ResultEnvelope;
      try {
        answer =
          (await Promise.race([
            callTool(call.name, call.arguments ?? {}, signal),
            interrupted,
          ])) ?? failure("INPUT_INVALID", "Unknown tool.");
      } catch {
        reason = signal.aborted
          ? deadline.aborted
            ? "Deadline exceeded."
            : "Cancelled."
          : "Tool threw an error.";
        results.push({ status: "outcome_unknown" });
        break;
      }
      remaining -= bytes(answer);
      if (remaining < 0) {
        results.push({ status: "finished", ok: answer.ok, omitted: true });
        reason = "Batch response exceeds 256 KiB. Last result omitted.";
        break;
      }
      results.push(answer);
      const confirm = pending.get(answer);
      if (confirm) confirmations.push(confirm);
      if (!answer.ok) {
        reason = "Tool failed.";
        break;
      }
    }
  } finally {
    offAbort();
  }
  while (results.length < calls.length) results.push({ status: "not_run" });
  const result = { results };
  const reply = reason
    ? { ...failure("BATCH_STOPPED", reason), op: "catalog.batch", result }
    : success("catalog.batch", result);
  if (confirmations.length)
    pending.set(reply, async () => {
      for (const confirm of confirmations) await confirm();
    });
  return reply;
}
