import type { SurfaceCatalog } from "./catalog.ts";
import { dispatch, type CallOptions } from "./dispatch.ts";
import { failure, respond, type SurfaceResponse } from "./result.ts";
import { readBoundedUtf8 } from "./stdin-input.ts";

/** The host supplies the event's JSON input; operation selection remains catalog-driven. */
export async function runHook(
  catalog: SurfaceCatalog,
  op: string,
  input: AsyncIterable<Uint8Array>,
  options: Omit<CallOptions, "caller"> = {},
  maxBytes = 1_048_576,
): Promise<SurfaceResponse> {
  try {
    const read = await readBoundedUtf8(input, maxBytes);
    if (read.kind === "limit")
      return respond(
        failure("LIMIT_EXCEEDED", `Hook stdin exceeds ${maxBytes} bytes.`),
      );
    const value: unknown = JSON.parse(read.text);
    return respond(
      await dispatch(catalog, op, value, { ...options, caller: "agent" }),
    );
  } catch {
    return respond(
      failure("INPUT_INVALID", "Hook stdin must contain one JSON value."),
    );
  }
}
