import { randomUUID } from "node:crypto";
import { parseUntrustedJson } from "../contract/untrusted.ts";
import { refuse } from "../core/trust/index.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { toolBytes, toolsPrefix } from "./mesh-tools.ts";
import { validToolName } from "./tool-server.ts";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export async function askTools(
  connect: DeviceConnection,
  device: string,
  tool: unknown,
  args: unknown,
  signal: AbortSignal,
): Promise<object> {
  if (tool !== undefined && !validToolName(tool))
    refuse(
      "INPUT_INVALID",
      "Choose a tool name of 1 to 128 characters without control characters.",
    );
  const id = randomUUID();
  const request = Buffer.from(
    toolsPrefix + JSON.stringify({ id, tool, arguments: args ?? {} }),
  );
  if (request.length > toolBytes)
    refuse(
      "LIMIT_EXCEEDED",
      "Tool requests are limited to 256 KiB (262144 bytes), including the request header.",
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
  const parsed = parseUntrustedJson(reply);
  if (!parsed.ok || !object(parsed.value)) return unknownResult();
  const value = parsed.value;
  if (value.refused === "unknown_kind" || value.refused === "unknown_version")
    refuse(
      "UNAVAILABLE",
      "Update Forge on the answering device to use mesh tools.",
    );
  if (value.id !== id) return unknownResult();
  if (typeof value.error === "string") {
    const code =
      typeof value.code === "string" &&
      [
        "INVOCATION_CANCELLED",
        "INVOCATION_TIMEOUT",
        "INPUT_INVALID",
        "OUTPUT_INVALID",
        "LIMIT_EXCEEDED",
        "BLOCK_EXECUTION_FAILED",
      ].includes(value.code)
        ? value.code
        : "UNAVAILABLE";
    refuse(code, "Call " + id + ": " + value.error, { observed: { id } });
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
    return { id, tools };
  }
  return { id, answer: value.result };
}
