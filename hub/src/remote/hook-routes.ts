import { Ajv } from "@modelcontextprotocol/server/validators/ajv";
import type { HostCaller } from "../contract/core.ts";
import {
  HOOK_INPUT_SCHEMAS,
  type HookModeInput,
  type HookSessionInput,
  type HookStopInput,
} from "../contract/hooks.ts";
import { LIMITS } from "../contract/mcp.ts";
import type { RemoteDeps } from "../contract/runtime.ts";
import { hookResponse, operation, refusal, type Call } from "./responses.ts";

type Route = keyof typeof HOOK_INPUT_SCHEMAS;

export async function readBody(request: Request, signal?: AbortSignal) {
  if (Number(request.headers.get("content-length")) > LIMITS.bodyBytes)
    return undefined;
  const body: ReadableStream<unknown> | null = request.body;
  const reader = body?.getReader();
  if (!reader) return "";
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      if (!(value instanceof Uint8Array))
        throw new TypeError("Expected request bytes");
      size += value.byteLength;
      if (size > LIMITS.bodyBytes) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

const hookOp = (route: Route) => `hub.hook-${route}` as const;

export function hookHandler(
  { core, log }: RemoteDeps,
  stopped: (signal: AbortSignal) => boolean,
) {
  const ajv = new Ajv();
  function endpoint<I, O>(route: Route, run: Call<HostCaller, I, O>) {
    const check = ajv.compile<I>(HOOK_INPUT_SCHEMAS[route]);
    return operation(log, hookOp(route), check, run);
  }
  const routes = {
    mode: endpoint("mode", (host, input: HookModeInput) =>
      core.hookMode(host, input),
    ),
    session: endpoint("session", (host, input: HookSessionInput) =>
      core.hookSession(host, input),
    ),
    stop: endpoint("stop", (host, input: HookStopInput) =>
      core.hookStop(host, input),
    ),
  };
  return async (route: Route, request: Request, host: HostCaller) => {
    const op = hookOp(route);
    if (request.method !== "POST") return refusal(405, "INPUT_INVALID", op);
    const media = request.headers.get("content-type") ?? "";
    if (!/^application\/json(?:\s*;[^,]*)?$/i.test(media))
      return refusal(415, "INPUT_INVALID", op);
    const text = await readBody(request).catch(() => null);
    if (stopped(request.signal)) return refusal(503, "INPUT_INVALID", op);
    if (text === undefined) return refusal(413, "INPUT_INVALID", op);
    if (text === null) return refusal(400, "INPUT_INVALID", op);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return refusal(400, "INPUT_INVALID", op);
    }
    return hookResponse(await routes[route](host, value, request.signal));
  };
}
