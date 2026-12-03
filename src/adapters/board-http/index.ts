import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type {
  BoardHttpListener,
  BoardHttpResponse,
} from "../../ports/board-http.ts";

const bodyLimit = 1024 * 1024;
const rawHeaderLimit = 1000 * 2;

function targetPath(target: string): string | undefined {
  if (
    !/^\/(?!\/)[a-z0-9._~!$&'()*+,;=:@/?%-]*$/i.test(target) ||
    /%(?![a-f0-9]{2})/i.test(target)
  )
    return;
  const path = target.split("?", 1)[0] ?? "";
  if (!/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) return path;
}

function requestHeaders(raw: readonly string[]): Headers {
  const headers = new Headers();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]?.toLowerCase();
    if (name && name !== "forwarded" && !name.startsWith("x-forwarded-"))
      headers.append(name, raw[i + 1] ?? "");
  }
  return headers;
}

async function readBody(input: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input.iterator({
    destroyOnReturn: false,
  }) as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > bodyLimit) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function write(
  output: ServerResponse,
  { status, body }: BoardHttpResponse,
): void {
  const json = JSON.stringify(body);
  output
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
    })
    .end(json);
}

function reject(
  output: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  write(output, { status, body: { error: { code, message } } });
}

export const listenBoardHttp: BoardHttpListener = (port, route, options) =>
  new Promise((resolve, rejectListen) => {
    const { bind = "127.0.0.1", beforeBody } = options ?? {};
    let hosts = options?.hosts?.map((host) => host.toLowerCase());
    let origin = "";
    const sockets = new WeakMap<IncomingMessage["socket"], AbortSignal>();
    function signalFor(socket: IncomingMessage["socket"]): AbortSignal {
      const existing = sockets.get(socket);
      if (existing) return existing;
      const controller = new AbortController();
      sockets.set(socket, controller.signal);
      socket.once("close", () => {
        sockets.delete(socket);
        controller.abort();
      });
      return controller.signal;
    }
    async function serve(
      input: IncomingMessage,
      output: ServerResponse,
      expectation?: "continue" | "unsupported",
    ) {
      const socket = input.socket;
      if (socket.destroyed) return;
      const signal = signalFor(socket);
      try {
        if (input.rawHeaders.length > rawHeaderLimit)
          return reject(
            output,
            431,
            "too_many_headers",
            "Too many request headers.",
          );
        const { host, origin: origins } = input.headersDistinct;
        if (
          host?.length !== 1 ||
          !hosts?.includes(host[0]?.toLowerCase() ?? "") ||
          origins !== undefined
        )
          return reject(output, 403, "forbidden", "Untrusted Host or Origin.");
        const target = input.url ?? "";
        const path = targetPath(target);
        if (path === undefined)
          return reject(output, 400, "invalid_request", "Invalid target.");
        const headers = requestHeaders(input.rawHeaders);
        const refusal = beforeBody?.(input.method ?? "", path, headers);
        if (refusal) return write(output, refusal);
        if (Number(input.headers["content-length"]) > bodyLimit)
          return reject(output, 413, "too_large", "Body too large.");
        if (expectation === "unsupported")
          return reject(
            output,
            417,
            "expectation_failed",
            "Unsupported Expect.",
          );
        if (expectation === "continue") output.writeContinue();
        const body = await readBody(input);
        if (socket.destroyed || signal.aborted) return;
        if (!body) return reject(output, 413, "too_large", "Body too large.");
        const result = await route({
          method: input.method ?? "",
          target,
          path,
          origin,
          headers,
          body,
          signal,
        });
        if (!socket.destroyed && !signal.aborted) write(output, result);
      } catch {
        if (!socket.destroyed && !signal.aborted && !output.destroyed)
          reject(output, 500, "internal_error", "Board request failed.");
      }
    }
    const server = createServer(
      { requireHostHeader: false, headersTimeout: 10_000 },
      (input, output) => void serve(input, output),
    );
    server.maxHeadersCount = 0;
    server.on(
      "checkContinue",
      (input, output) => void serve(input, output, "continue"),
    );
    server.on(
      "checkExpectation",
      (input, output) => void serve(input, output, "unsupported"),
    );
    server.once("error", rejectListen);
    const signal = options?.startupSignal;
    signal?.throwIfAborted();
    const cancel = () => rejectListen(new Error("Board listener aborted."));
    signal?.addEventListener("abort", cancel, { once: true });
    server.listen({ port, host: bind, signal }, () => {
      signal?.removeEventListener("abort", cancel);
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        return rejectListen(new Error("Board listener has no TCP address."));
      }
      const hostname =
        address.family === "IPv6" ? `[${address.address}]` : address.address;
      const host = `${hostname}:${address.port}`;
      hosts ??= [host];
      origin = `http://${host}`;
      resolve(origin);
    });
  });
