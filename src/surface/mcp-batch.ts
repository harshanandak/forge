import type { McpTool, ResultEnvelope } from "../generated/types.ts";
import type { McpTransportHandlers } from "../ports/mcp-transport.ts";
import { record, success } from "./dispatch.ts";
import { failure } from "./result.ts";

const maximum = 8;
const limit = 256 * 1024;
const tool: McpTool = {
  name: "forge_batch",
  title: "Run tools in order",
  description:
    "Stops at the first error. Later calls are marked not_run. No nesting.",
  annotations: { readOnlyHint: false, openWorldHint: true },
  inputSchema: {
    type: "object",
    required: ["calls"],
    additionalProperties: false,
    properties: {
      calls: {
        type: "array",
        minItems: 1,
        maxItems: maximum,
        items: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 1 },
            arguments: { type: "object" },
          },
        },
      },
    },
  },
};

type Confirm = () => Promise<void>;
type Call = { name: string; arguments?: Record<string, unknown> };

function valid(value: unknown): value is Call {
  const item = record(value);
  return (
    !!item &&
    typeof item.name === "string" &&
    item.name.length > 0 &&
    Object.keys(item).every((key) => key === "name" || key === "arguments") &&
    (item.arguments === undefined || !!record(item.arguments))
  );
}

function bytes(value: unknown) {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(text));
}

export function withBatch(
  single: McpTransportHandlers,
  pending: WeakMap<object, Confirm>,
  timeout = 60000,
): McpTransportHandlers {
  return {
    async listTools() {
      const tools = await single.listTools();
      if (tools.some((item) => item.name === tool.name))
        throw new Error("Reserved tool name forge_batch.");
      return [...tools.map(({ title: _title, ...rest }) => rest), tool];
    },
    async callTool(name, args, parent) {
      if (name !== tool.name) return single.callTool(name, args, parent);
      const input = record(args);
      const calls: unknown = input?.calls;
      if (
        !input ||
        Object.keys(input).length !== 1 ||
        !Array.isArray(calls) ||
        !calls.length ||
        calls.length > maximum ||
        !calls.every(valid)
      )
        return failure(
          "INPUT_INVALID",
          "Expected calls with 1 to 8 tool names and optional argument objects.",
        );
      if (calls.some((call) => call.name === tool.name))
        return failure("INPUT_INVALID", "A batch cannot contain forge_batch.");
      const deadline = AbortSignal.timeout(timeout);
      const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
      const interrupted = new Promise<never>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("Batch interrupted.")),
          {
            once: true,
          },
        );
      });
      const results: unknown[] = [];
      const confirmations: Confirm[] = [];
      let remaining = limit - 4096;
      let reason = "";
      for (const call of calls) {
        if (signal.aborted) {
          reason = deadline.aborted ? "Deadline exceeded." : "Cancelled.";
          break;
        }
        let answer: ResultEnvelope;
        try {
          answer =
            (await Promise.race([
              single.callTool(call.name, call.arguments ?? {}, signal),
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
      while (results.length < calls.length) results.push({ status: "not_run" });
      const result = { results };
      const reply = reason
        ? { ...failure("BATCH_STOPPED", reason), op: "forge.batch", result }
        : success("forge.batch", result);
      if (confirmations.length)
        pending.set(reply, async () => {
          for (const confirm of confirmations) await confirm();
        });
      return reply;
    },
  };
}
