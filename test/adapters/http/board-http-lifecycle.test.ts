import { expect, setDefaultTimeout, test } from "bun:test";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createNetServer } from "node:net";
import * as board from "../../../src/adapters/board-http/index.ts";
import type {
  BoardHttpRequest,
  BoardHttpResponse,
} from "../../../src/ports/board-http.ts";

setDefaultTimeout(10_000);

type Route = (
  request: BoardHttpRequest,
) => BoardHttpResponse | Promise<BoardHttpResponse>;

type Managed = {
  readonly origin: string;
  close(): Promise<void>;
};

type Listen = (
  port: number,
  route: Route,
  options?: {
    readonly startupSignal?: AbortSignal;
    readonly hosts?: readonly string[];
  },
) => Promise<Managed>;

const listenManaged = (board as unknown as { listenBoardHttpManaged: Listen })
  .listenBoardHttpManaged;

const ok: BoardHttpResponse = { status: 200, body: { ok: true } };

function deferred<T = void>() {
  return Promise.withResolvers<T>();
}

function settledFlag(promise: Promise<unknown>) {
  const state = { settled: false };
  void promise.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );
  return state;
}

async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function post(origin: string, path: string, body = "{}") {
  const url = new URL(path, origin);
  const req = httpRequest(url, {
    method: "POST",
    agent: false,
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    },
  });
  const responded = { count: 0 };
  const response = new Promise<{ status: number; body: unknown }>(
    (resolve, reject) => {
      req.once("response", (res) => {
        responded.count += 1;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          }),
        );
      });
      req.once("error", reject);
    },
  );
  req.end(body);
  return { req, response, responded };
}

function portOf(origin: string): number {
  return Number(new URL(origin).port);
}

function occupy(): Promise<{ port: number; close(): Promise<void> }> {
  const server = createNetServer();
  const ready = deferred();
  server.once("error", ready.reject);
  server.listen({ port: 0, host: "127.0.0.1" }, ready.resolve);
  return ready.promise.then(() => ({
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }));
}

test("the managed listener exposes a loopback origin and a close function", async () => {
  const listener = await listenManaged(0, () => ok);
  try {
    expect(listener.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(typeof listener.close).toBe("function");
  } finally {
    await listener.close();
  }
});

test("close releases the port so a new listener can bind it", async () => {
  const first = await listenManaged(0, () => ok);
  const port = portOf(first.origin);
  await first.close();

  const second = await listenManaged(port, () => ok);
  try {
    expect(portOf(second.origin)).toBe(port);
    const { response } = post(second.origin, "/ping");
    expect((await response).status).toBe(200);
  } finally {
    await second.close();
  }
});

test("close stops new requests from being accepted", async () => {
  const listener = await listenManaged(0, () => ok);
  await listener.close();
  const { response } = post(listener.origin, "/ping");
  await expect(response).rejects.toThrow();
});

test("the string-returning listenBoardHttp keeps its origin and serves requests", async () => {
  const origin = await board.listenBoardHttp(0, (request) => ({
    status: 201,
    body: { target: request.target, origin: request.origin },
  }));
  expect(typeof origin).toBe("string");
  expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const { response } = post(origin, "/lookup?x=1");
  expect(await response).toEqual({
    status: 201,
    body: { target: "/lookup?x=1", origin },
  });
});

test("a failed start rejects with the listen error and binds nothing", async () => {
  const occupant = await occupy();
  try {
    const error = await listenManaged(occupant.port, () => ok).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as NodeJS.ErrnoException).code).toBe("EADDRINUSE");
  } finally {
    await occupant.close();
  }
});

test("the string-returning listenBoardHttp rejects a failed start like before", async () => {
  const occupant = await occupy();
  try {
    const error = await board
      .listenBoardHttp(occupant.port, () => ok)
      .catch((reason: unknown) => reason);
    expect((error as NodeJS.ErrnoException).code).toBe("EADDRINUSE");
  } finally {
    await occupant.close();
  }
});

test("an already aborted startup signal rejects with its reason", async () => {
  const startup = new AbortController();
  startup.abort(new Error("startup gone"));
  const error = await listenManaged(0, () => ok, {
    startupSignal: startup.signal,
  }).catch((reason: unknown) => reason);
  expect(error).toBe(startup.signal.reason);
});

test("an abort during startup rejects the listener with the abort message", async () => {
  const startup = new AbortController();
  const pending = board
    .listenBoardHttp(0, () => ok, { startupSignal: startup.signal })
    .catch((reason: unknown) => reason);
  startup.abort();
  const error = await pending;
  expect((error as Error).message).toBe("Board listener aborted.");
});

test("close drains an active callback before it resolves", async () => {
  const listener = await listenManaged(0, async () => {
    entered.resolve();
    await release.promise;
    finished = true;
    return ok;
  });
  const entered = deferred();
  const release = deferred();
  let finished = false;

  const { response } = post(listener.origin, "/work");
  response.catch(() => undefined);
  await entered.promise;

  const closing = listener.close();
  const closed = settledFlag(closing);
  await flush();
  expect(closed.settled).toBe(false);

  release.resolve();
  await closing;
  expect(finished).toBe(true);
});

test("close waits for a callback whose client has already disconnected", async () => {
  const entered = deferred();
  const aborted = deferred();
  const release = deferred();
  let finished = false;
  const listener = await listenManaged(0, async (request) => {
    request.signal.addEventListener("abort", () => aborted.resolve(), {
      once: true,
    });
    entered.resolve();
    await release.promise;
    finished = true;
    return ok;
  });

  const { req, response } = post(listener.origin, "/orphan");
  response.catch(() => undefined);
  await entered.promise;
  req.destroy();
  await aborted.promise;

  const closing = listener.close();
  const closed = settledFlag(closing);
  await flush();
  expect(closed.settled).toBe(false);

  release.resolve();
  await closing;
  expect(finished).toBe(true);
});

test("close aborts the signal of active work before waiting for it", async () => {
  const entered = deferred();
  const listener = await listenManaged(0, (request) => {
    entered.resolve();
    return new Promise<BoardHttpResponse>((resolve) => {
      request.signal.addEventListener(
        "abort",
        () => resolve({ status: 503, body: { aborted: true } }),
        { once: true },
      );
    });
  });

  const { response } = post(listener.origin, "/cancel");
  response.catch(() => undefined);
  await entered.promise;

  await listener.close();
});

test("concurrent and repeated close calls share one shutdown", async () => {
  const listener = await listenManaged(0, () => ok);
  const first = listener.close();
  const second = listener.close();
  expect(second).toBe(first);
  await Promise.all([first, second]);
  await expect(listener.close()).resolves.toBeUndefined();
});

test("no response is written after close, even when the callback resolves late", async () => {
  const entered = deferred();
  const release = deferred();
  const listener = await listenManaged(0, async () => {
    entered.resolve();
    await release.promise;
    return { status: 200, body: { late: true } };
  });

  const { req, response, responded } = post(listener.origin, "/late");
  const outcome = response.then(
    () => "responded",
    () => "failed",
  );
  await entered.promise;

  const closing = listener.close();
  release.resolve();
  await closing;
  const closedWithoutReply = await Promise.race([
    outcome,
    new Promise<string>((resolve) =>
      req.once("close", () => resolve("closed")),
    ),
  ]);
  expect(closedWithoutReply).not.toBe("responded");
  expect(responded.count).toBe(0);
});

test("close called from a request's abort handler joins the shutdown in progress", async () => {
  const entered = deferred();
  const finish = deferred();
  let nested: Promise<void> | undefined;
  const listener = await listenManaged(0, async (request) => {
    request.signal.addEventListener("abort", () => {
      nested = listener.close();
      finish.resolve();
    });
    entered.resolve();
    await finish.promise;
    return ok;
  });
  const { response } = post(listener.origin, "/work");
  const refused = response.catch((reason: unknown) => reason);
  await entered.promise;
  const outer = listener.close();
  expect(nested === outer).toBe(true);
  await outer;
  expect(await refused).toBeInstanceOf(Error);
});
