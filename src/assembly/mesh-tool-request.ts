import { randomUUID } from "node:crypto";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../contract/untrusted.ts";
import { refuse } from "../core/trust/index.ts";
import type { Warning } from "../generated/types.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { toolResultLimits, validToolName } from "./tool-server.ts";

export const toolsPrefix = "forge.mesh-tools/1 ";
export const toolBytes = 262144;
const logWarning = "The answering device could not record this call.";
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export async function askTools(
  connect: DeviceConnection,
  device: string,
  tool: unknown,
  args: unknown,
  signal: AbortSignal,
  warn?: (warning: Warning) => void,
): Promise<object> {
  if (tool !== undefined && !validToolName(tool))
    refuse(
      "INPUT_INVALID",
      "Choose a tool name of 1 to 128 characters without control characters.",
    );
  const id = randomUUID();
  const payload = JSON.stringify({ id, tool, arguments: args ?? {} });
  const request = Buffer.from(toolsPrefix + payload);
  if (request.length > toolBytes)
    refuse(
      "LIMIT_EXCEEDED",
      "Tool requests are limited to 256 KiB (262144 bytes), including the request header.",
    );
  const check = parseUntrustedJson(payload, {
    ...DEFAULT_PARSE_LIMITS,
    maxBytes: toolBytes,
  });
  if (!check.ok)
    refuse(
      check.error.code === "LIMIT_EXCEEDED"
        ? "LIMIT_EXCEEDED"
        : "INPUT_INVALID",
      `Tool request is invalid: ${check.error.message}.`,
    );
  const unknownResult = (): never =>
    refuse(
      "UNAVAILABLE",
      "Call " + id + ": result unknown. Check the device before trying again.",
      { observed: { id } },
    );
  let sent = false;
  const reply = await connect(device, signal, async (channel) => {
    sent = true;
    return channel.exchange(request, signal);
  }).catch((error: unknown) => {
    if (signal.aborted)
      refuse(
        "INVOCATION_CANCELLED",
        "Stopped call " + id + (sent ? ". Result unknown." : "."),
        { observed: { id } },
      );
    if (sent) return unknownResult();
    throw error;
  });
  const parsed = parseUntrustedJson(reply, {
    ...DEFAULT_PARSE_LIMITS,
    maxDepth: toolResultLimits.maxDepth + 1,
    maxNodes: toolResultLimits.maxNodes + 4,
    maxStringLength: toolResultLimits.maxStringLength,
  });
  if (!parsed.ok || !object(parsed.value)) return unknownResult();
  const value = parsed.value;
  if (value.refused === "unknown_kind" || value.refused === "unknown_version")
    refuse(
      "UNAVAILABLE",
      "Update Forge on the answering device to use mesh tools.",
    );
  if (value.id !== id) return unknownResult();
  const note =
    typeof value.warning === "string" && value.warning ? logWarning : "";
  const emitWarning = () =>
    note && warn?.({ code: "UNAVAILABLE", message: `Call ${id}: ${note}` });
  if (typeof value.error === "string") {
    const known =
      /^(INVOCATION_CANCELLED|INVOCATION_TIMEOUT|INPUT_INVALID|OUTPUT_INVALID|LIMIT_EXCEEDED|BLOCK_EXECUTION_FAILED)$/;
    const code =
      typeof value.code === "string" && known.test(value.code)
        ? value.code
        : "UNAVAILABLE";
    refuse(code, `Call ${id}: ${value.error}${note && " " + note}`, {
      observed: { id },
    });
  }
  if (
    !object(value.result) ||
    Buffer.byteLength(JSON.stringify(value.result)) > toolBytes
  )
    return unknownResult();
  if (tool === undefined) {
    const { tools } = value.result;
    if (
      !Array.isArray(tools) ||
      !tools.every(
        (t: unknown) =>
          object(t) && validToolName(t.name) && object(t.inputSchema),
      )
    )
      return unknownResult();
    emitWarning();
    return { id, tools };
  }
  emitWarning();
  return { id, answer: value.result };
}
