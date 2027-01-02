import { homedir } from "node:os";
import { Buffer } from "node:buffer";
import { toolAnswer } from "./tool-answer.ts";
import { ToolLine } from "./tool-line.ts";
import { daemonDeviceRoot } from "./daemon-protocol.ts";
import {
  createProcessPort,
  ProcessSpawnError,
} from "../adapters/process/index.ts";
import { onAbort } from "../contract/abort.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../contract/untrusted.ts";
import { hello, MCP_VERSIONS } from "../core/runtime/mcp-hello.ts";
import type { ParseLimits } from "../generated/types.ts";
import type { ProcessInput, ProcessPort } from "../ports/process.ts";

type Fields = Readonly<Record<string, unknown>>;
export type ServerTool = Fields & {
  readonly name: string;
  readonly inputSchema: Fields;
};
export interface ToolServer {
  readonly name: string;
  readonly tools: readonly ServerTool[];
  call(
    name: string,
    args: Fields,
    signal: AbortSignal,
    onSent?: () => void,
  ): Promise<Fields>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export const validToolName = (name: unknown): name is string =>
  typeof name === "string" &&
  name.length > 0 &&
  name.length <= 128 &&
  !/\p{Cc}/u.test(name);
const maxBytes = 2 ** 21;
const answerBytes = 2 ** 24;
const requestWindowMs = 60000;
export const toolResultLimits: ParseLimits = {
  ...DEFAULT_PARSE_LIMITS,
  maxBytes,
  maxStringLength: maxBytes,
  maxNodes: maxBytes,
};
const answerBounds = {
  ...toolResultLimits,
  maxBytes: answerBytes,
  maxStringLength: answerBytes,
};
const object = (v: unknown): v is Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const defaultPort = createProcessPort({
  supervision: {
    cleanupTimeoutMs: 4000,
    pollIntervalMs: 25,
    drainTimeoutMs: 250,
    maxConcurrent: 1,
  },
});

export async function open(
  program: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
  port: ProcessPort = defaultPort,
  clock: () => number = () => performance.now(),
  deviceRoot: string = daemonDeviceRoot(process.env),
  startupMs: number = requestWindowMs,
): Promise<ToolServer> {
  const failure = (message: string, code = "BLOCK_EXECUTION_FAILED") =>
    new ForgeFailure({
      code,
      message: program.split(/[\\/]/).pop() + " " + message,
      retry: "never",
    });
  const executable = port.resolve(program, env);
  if (executable.kind !== "resolved")
    throw failure("is unavailable", "UNAVAILABLE");
  const stop = new AbortController();
  const lifetime = AbortSignal.any([signal, stop.signal]);
  const pending = new Map<
    number,
    {
      name: string;
      finish(value: Fields | ForgeFailure | ProcessSpawnError): void;
    }
  >();
  let stdin: ProcessInput | undefined;
  let queued = 0;
  let id = 0;
  let requests: number[] = [];
  let discoveryBytes = 0;
  const line = new ToolLine();
  let reason: ForgeFailure | ProcessSpawnError | undefined;
  function send(message: Fields) {
    if (!stdin || lifetime.aborted)
      throw failure("input closed", "INVOCATION_CANCELLED");
    const text = JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
    const bytes = Buffer.byteLength(text);
    if (queued + bytes > maxBytes)
      throw failure("input queue full", "LIMIT_EXCEEDED");
    queued += bytes;
    try {
      stdin.write(text, (error) => {
        queued -= bytes;
        if (error)
          end(failure("input closed before the request was fully written"));
      });
    } catch (error) {
      queued -= bytes;
      throw error;
    }
  }
  function end(error: ForgeFailure | ProcessSpawnError) {
    line.take();
    reason ??= error;
    for (const entry of pending.values()) entry.finish(reason);
    stop.abort();
  }
  function request(
    method: string,
    params: Fields,
    cancel: AbortSignal,
    name = method,
    onSent?: () => void,
  ): Promise<Fields> {
    return new Promise((resolve, reject) => {
      const cancelled = () =>
        failure(name + " cancelled", "INVOCATION_CANCELLED");
      if (reason || lifetime.aborted || cancel.aborted)
        return reject(reason ?? cancelled());
      if (pending.size >= 8)
        return reject(
          failure(name + " refused: 8 calls already running", "LIMIT_EXCEEDED"),
        );
      const key = ++id;
      function abort() {
        finish(cancelled());
        try {
          send({
            method: "notifications/cancelled",
            params: { requestId: key },
          });
        } catch {
          end(failure("input closed"));
        }
      }
      let offAbort = () => {};
      function finish(value: Fields | ForgeFailure | ProcessSpawnError) {
        pending.delete(key);
        offAbort();
        if (value instanceof Error) reject(value);
        else resolve(value);
      }
      pending.set(key, { name, finish });
      offAbort = onAbort(cancel, abort);
      if (!pending.has(key)) return;
      try {
        send({ id: key, method, params });
        onSent?.();
      } catch (error) {
        finish(
          error instanceof ForgeFailure
            ? error
            : failure(name + " could not be sent"),
        );
      }
    });
  }
  const invalid = () =>
    failure("sent an invalid MCP message", "OUTPUT_INVALID");
  function oversized(prefix: string, limit: string) {
    const match =
      /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*(\d+)\s*,\s*"result"\s*:/.exec(
        prefix,
      );
    const message = "answer exceeds " + limit;
    const entry = match && pending.get(Number(match[1]));
    if (entry)
      entry.finish(
        failure("tool did run but its " + message, "LIMIT_EXCEEDED"),
      );
    const unknown = failure(
      message + "; call outcome unknown, do not retry blindly",
      "LIMIT_EXCEEDED",
    );
    for (const other of pending.values()) other.finish(unknown);
    end(failure("tool server ended"));
  }
  function receive(line: Uint8Array) {
    const parsed = parseUntrustedJson(
      line,
      ready ? answerBounds : toolResultLimits,
    );
    if (!parsed.ok && parsed.error.code === "LIMIT_EXCEEDED")
      return ready
        ? oversized(
            Buffer.from(line.subarray(0, 256)).toString("latin1"),
            parsed.error.message.replace(/^input exceeds /, ""),
          )
        : end(failure(parsed.error.message, "LIMIT_EXCEEDED"));
    if (!parsed.ok || !object(parsed.value) || parsed.value.jsonrpc !== "2.0")
      throw invalid();
    const { id, method, error, result } = parsed.value;
    if (typeof method === "string") {
      if (id !== undefined) {
        const now = clock();
        requests = requests.filter((time) => now - time < requestWindowMs);
        if (
          requests.push(now) > 64 ||
          (typeof id !== "number" &&
            (typeof id !== "string" || id.length > 128))
        )
          throw invalid();
        if (method === "ping") return send({ id, result: {} });
        send({ id, error: { code: -32601, message: "Method not found" } });
      }
      return;
    }
    if (typeof id !== "number") throw invalid();
    const entry = pending.get(id);
    if (!entry) return;
    if (error !== undefined)
      return entry.finish(failure(entry.name + " failed"));
    if (!object(result)) return entry.finish(invalid());
    if (
      !ready &&
      entry.name === "tools/list" &&
      (discoveryBytes += line.length) > maxBytes
    )
      return end(failure("tool list exceeds 2 MiB", "LIMIT_EXCEEDED"));
    entry.finish(ready ? toolAnswer(result, deviceRoot) : result);
  }

  function push(stream: "stdout" | "stderr", chunk: Uint8Array) {
    if (stream === "stderr" || lifetime.aborted) return;
    try {
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(
          start,
          newline < 0 ? chunk.length : newline,
        );
        if (!line.append(part, ready ? answerBytes : maxBytes)) {
          if (!ready)
            return end(failure("message exceeds 2 MiB", "LIMIT_EXCEEDED"));
          const head = line.take().subarray(0, 256);
          const prefix =
            head.toString("latin1") +
            Buffer.from(part.subarray(0, 256 - head.length)).toString("latin1");
          return oversized(prefix, "16 MiB");
        }
        if (newline < 0) break;
        receive(line.take());
        if (lifetime.aborted) return;
        start = newline + 1;
      }
    } catch {
      end(invalid());
    }
  }
  let ready = false;
  const started = Promise.withResolvers<Fields>();
  let cleanupFailure: ProcessSpawnError | undefined;
  const closed = port
    .run(executable, args, {
      cwd: homedir(),
      env,
      toolServer: true,
      timeoutMs: 2147483647,
      maxOutputBytes: 0,
      signal: lifetime,
      observer: { push },
      converse(input) {
        if (reason || lifetime.aborted) return;
        stdin = input;
        started.resolve(request("initialize", hello, lifetime));
      },
    })
    .then(
      () => undefined,
      (cause: unknown) => {
        if (!(cause instanceof ProcessSpawnError)) return;
        if (cause.code === "TREE_KILL_FAILED") cleanupFailure = cause;
        if (cause.code === "PROCESS_LIMIT_EXCEEDED")
          reason = failure("tool server slot is occupied", cause.code);
      },
    )
    .then(() => {
      const error =
        cleanupFailure ??
        reason ??
        (signal.aborted
          ? failure("stopped", "INVOCATION_CANCELLED")
          : undefined) ??
        failure("tool server ended. Run the program in a terminal to see why.");
      end(error);
      started.reject(error);
    });
  async function close() {
    end(failure("closed", "INVOCATION_CANCELLED"));
    await closed;
    if (cleanupFailure) throw cleanupFailure;
  }
  const deadline = setTimeout(
    () => end(failure("startup timed out", "INVOCATION_TIMEOUT")),
    startupMs,
  );
  try {
    const { protocolVersion, serverInfo } = await started.promise;
    if (
      typeof protocolVersion !== "string" ||
      !MCP_VERSIONS.includes(protocolVersion)
    )
      throw invalid();
    send({ method: "notifications/initialized" });
    const tools: ServerTool[] = [];
    const cursors = new Set<string>();
    let cursor: unknown;
    do {
      const page = await request(
        "tools/list",
        cursor ? { cursor } : {},
        lifetime,
      );
      if (!Array.isArray(page.tools)) throw invalid();
      for (const tool of page.tools as unknown[]) {
        if (
          !object(tool) ||
          !validToolName(tool.name) ||
          !object(tool.inputSchema)
        )
          throw invalid();
        tools.push({ ...tool, name: tool.name, inputSchema: tool.inputSchema });
      }
      cursor = page.nextCursor;
      if (cursor !== undefined && typeof cursor !== "string") throw invalid();
      if (cursor) {
        if (cursors.has(cursor) || cursors.size >= 128) throw invalid();
        cursors.add(cursor);
      }
    } while (cursor);
    ready = true;
    return {
      name:
        object(serverInfo) && typeof serverInfo.name === "string"
          ? serverInfo.name
          : "",
      tools,
      closed,
      close,
      async call(name, args, signal, onSent) {
        if (
          !validToolName(name) ||
          Buffer.byteLength(JSON.stringify(args)) > 262144
        )
          throw failure(
            "invalid tool name or arguments over 256 KiB",
            "INPUT_INVALID",
          );
        return request(
          "tools/call",
          { name, arguments: args },
          signal,
          name,
          onSent,
        );
      },
    };
  } catch (error) {
    await close();
    throw error instanceof ForgeFailure ? error : invalid();
  } finally {
    clearTimeout(deadline);
  }
}
