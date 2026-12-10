import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createNodeSyncSocketFactory } from "../../../src/adapters/http/sync-socket.ts";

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
