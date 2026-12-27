import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type {
  BoardHttpListener,
  BoardHttpResponse,
  BoardHttpServer,
  ManagedBoardHttpListener,
} from "../../ports/board-http.ts";

type Connection = IncomingMessage["socket"];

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

function send(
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

function rejection(
  status: number,
  code: string,
  message: string,
): BoardHttpResponse {
  return { status, body: { error: { code, message } } };
}

export const listenBoardHttpManaged: ManagedBoardHttpListener = (
  port,
  route,
  options,
) =>
  new Promise((resolve, rejectListen) => {
    const { bind = "127.0.0.1", beforeBody } = options ?? {};
    let hosts = options?.hosts?.map((host) => host.toLowerCase());
    let origin = "";
    let stopping = false;
    let shutdown: Promise<void> | undefined;
    const connections = new Set<Connection>();
    const controllers = new Map<Connection, AbortController>();
    const active = new Set<Promise<void>>();
    const reply = (output: ServerResponse, response: BoardHttpResponse) => {
      if (!stopping && !output.destroyed) send(output, response);
    };
    function signalFor(socket: Connection): AbortSignal {
      const existing = controllers.get(socket);
      if (existing) return existing.signal;
      const controller = new AbortController();
      controllers.set(socket, controller);
      socket.once("close", () => {
        controllers.delete(socket);
        controller.abort();
      });
      return controller.signal;
    }
    function track(work: Promise<void>): void {
      const tracked: Promise<void> = work
        .catch(() => undefined)
        .finally(() => active.delete(tracked));
      active.add(tracked);
    }
    async function serve(
      input: IncomingMessage,
      output: ServerResponse,
      expectation?: "continue" | "unsupported",
    ) {
      const socket = input.socket;
      if (stopping || socket.destroyed) return;
      const signal = signalFor(socket);
      try {
        if (input.rawHeaders.length > rawHeaderLimit)
          return reply(
            output,
            rejection(431, "too_many_headers", "Too many request headers."),
          );
        const { host, origin: origins } = input.headersDistinct;
        if (
          host?.length !== 1 ||
          !hosts?.includes(host[0]?.toLowerCase() ?? "") ||
          origins !== undefined
        )
          return reply(
            output,
            rejection(403, "forbidden", "Untrusted Host or Origin."),
          );
        const target = input.url ?? "";
        const path = targetPath(target);
        if (path === undefined)
          return reply(
            output,
            rejection(400, "invalid_request", "Invalid target."),
          );
        const headers = requestHeaders(input.rawHeaders);
        const refusal = beforeBody?.(input.method ?? "", path, headers);
        if (refusal) return reply(output, refusal);
        if (Number(input.headers["content-length"]) > bodyLimit)
          return reply(
            output,
            rejection(413, "too_large", "Body too large."),
          );
        if (expectation === "unsupported")
          return reply(
            output,
            rejection(417, "expectation_failed", "Unsupported Expect."),
          );
        if (expectation === "continue" && !stopping) output.writeContinue();
        const body = await readBody(input);
        if (socket.destroyed || signal.aborted) return;
        if (!body)
          return reply(
            output,
            rejection(413, "too_large", "Body too large."),
          );
        const result = await route({
          method: input.method ?? "",
          target,
          path,
          origin,
          headers,
          body,
          signal,
        });
        if (!socket.destroyed && !signal.aborted) reply(output, result);
      } catch {
        if (!socket.destroyed && !signal.aborted && !output.destroyed)
          reply(
            output,
            rejection(500, "internal_error", "Board request failed."),
          );
      }
    }
    const server = createServer(
      { requireHostHeader: false, headersTimeout: 10_000 },
      (input, output) => track(serve(input, output)),
    );
    server.maxHeadersCount = 0;
    server.on("connection", (socket: Connection) => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    server.on("checkContinue", (input, output) =>
      track(serve(input, output, "continue")),
    );
    server.on("checkExpectation", (input, output) =>
      track(serve(input, output, "unsupported")),
    );
    const closed = new Promise<void>((resolveClosed) =>
      server.once("close", resolveClosed),
    );
    const close = (): Promise<void> => {
      shutdown ??= (async () => {
        stopping = true;
        if (server.listening) server.close();
        server.closeIdleConnections();
        for (const controller of controllers.values()) controller.abort();
        for (const socket of connections) socket.destroy();
        await closed;
        while (active.size > 0) await Promise.all(active);
      })();
      return shutdown;
    };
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
      const managed: BoardHttpServer = { origin, close };
      resolve(managed);
    });
  });

export const listenBoardHttp: BoardHttpListener = async (
  port,
  route,
  options,
) => (await listenBoardHttpManaged(port, route, options)).origin;
