import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import {
  createNodeSyncSocketFactory,
  probeSyncRefusal,
} from "../../../src/adapters/http/sync-socket.ts";

const TOKEN = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;

test("the default socket factory delivers the bearer authorization header", async () => {
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const upgraded = new Promise<IncomingMessage>((resolve) => {
    server.once("upgrade", (request, socket) => {
      socket.destroy();
      resolve(request);
    });
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const factory = createNodeSyncSocketFactory();
    const control = factory.open({
      url: `ws://127.0.0.1:${port}/p/forge/sync`,
      bearer: TOKEN,
      events: {
        open() {},
        frame() {},
        close() {},
      },
    });
    try {
      const request = await Promise.race([
        upgraded,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("upgrade timed out")), 3000);
        }),
      ]);
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    } finally {
      control.close();
    }
  } finally {
    server.close();
    await once(server, "close").catch(() => undefined);
  }
}, 10_000);

test("the refusal probe reads a plain-http refusal for a ws url", async () => {
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const port = (server.address() as AddressInfo).port;
    const refusal = await probeSyncRefusal(
      {
        url: `ws://127.0.0.1:${port}/p/forge/sync`,
        bearer: TOKEN,
        signal: new AbortController().signal,
      },
      1000,
    );
    expect(refusal).toEqual({ status: 409 });
  } finally {
    server.close();
    await once(server, "close").catch(() => undefined);
  }
}, 10_000);

const invalidToken = {
  ok: false,
  error: { code: "AUTH_INVALID", message: "Token is not valid" },
};

test.each([
  [
    "the server's refusal code",
    JSON.stringify(invalidToken),
    { status: 401, code: "AUTH_INVALID" },
  ],
  ["no code from a page that is not JSON", "<h1>401</h1>", { status: 401 }],
  [
    "no code that is not a plain name",
    JSON.stringify({ error: { code: "AUTH_INVALID\u001b[31m" } }),
    { status: 401 },
  ],
  [
    "no code from an oversized answer",
    JSON.stringify({ ...invalidToken, padding: "x".repeat(8192) }),
    { status: 401 },
  ],
  ["only the status when the answer never ends", undefined, { status: 401 }],
])(
  "a socket refused with 401 reports %s",
  async (_name, body, refusal) => {
    const server = createServer();
    const sockets: Duplex[] = [];
    server.on("upgrade", (_request, socket) => {
      sockets.push(socket);
      const head = "HTTP/1.1 401 Unauthorized\r\nContent-Length: ";
      if (body === undefined && sockets.length === 1) socket.destroy();
      else if (body === undefined) socket.write(`${head}100\r\n\r\n{`);
      else socket.end(`${head}${Buffer.byteLength(body)}\r\n\r\n${body}`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { port } = server.address() as AddressInfo;
      const closed = await new Promise<unknown>((resolve) => {
        createNodeSyncSocketFactory({ probeTimeoutMs: 1000 }).open({
          url: `ws://127.0.0.1:${port}/p/forge/sync`,
          bearer: TOKEN,
          events: { open() {}, frame() {}, close: resolve },
        });
      });
      expect(closed).toMatchObject({ code: 1006 });
      expect((closed as { refusal?: unknown }).refusal).toEqual(refusal);
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close").catch(() => undefined);
    }
  },
  10_000,
);
