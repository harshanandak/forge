import { formerTarget, warnFormer, type SurfaceCatalog } from "./catalog.ts";
import { dispatch, type CallOptions } from "./dispatch.ts";
import { failure, respond, type SurfaceResponse } from "./result.ts";
import { INPUT_STDIN_MAX_BYTES, readBoundedUtf8 } from "./stdin-input.ts";

/** The host supplies the event's JSON input; operation selection remains catalog-driven. */
export async function runHook(
  catalog: SurfaceCatalog,
  op: string,
  input: AsyncIterable<Uint8Array>,
  options: Omit<CallOptions, "caller"> = {},
  maxBytes: number = INPUT_STDIN_MAX_BYTES,
): Promise<SurfaceResponse> {
  try {
    const read = await readBoundedUtf8(input, maxBytes);
    if (read.kind === "limit")
      return respond(
        failure("LIMIT_EXCEEDED", `Hook stdin exceeds ${maxBytes} bytes.`),
      );
    const value: unknown = JSON.parse(read.text);
    const former = formerTarget(catalog.list(op), op);
    return respond(
      warnFormer(
        await dispatch(catalog, former?.op ?? op, value, {
          ...options,
          caller: "agent",
        }),
        former,
      ),
    );
  } catch {
    return respond(
      failure("INPUT_INVALID", "Hook stdin must contain one JSON value."),
    );
  }
}
