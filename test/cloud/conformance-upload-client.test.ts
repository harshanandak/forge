import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { test } from "bun:test";
import { refusedBeforeUpload } from "../../cloud/conformance/conformance.ts";

async function replyServer(
  status: number,
  contentType: string,
  body: string,
): Promise<{
  readonly origin: string;
  readonly requestClosed: Promise<void>;
  readonly close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  let closeSocket!: () => void;
  const requestClosed = new Promise<void>((resolve) => {
    closeSocket = resolve;
  });
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(status, { "content-type": contentType });
    response.end(body);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      closeSocket();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requestClosed,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

test("non-JSON upload refusal rejects with a named status error and destroys the request", async () => {
  const server = await replyServer(500, "text/plain", "Error");
  try {
    const outcome = refusedBeforeUpload(
      "project",
      "restore",
      9 * 1024 * 1024,
      {},
      server.origin,
    );
    await assert.rejects(outcome, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "NonJsonReplyError");
      assert.equal((error as { status?: unknown }).status, 500);
      assert.match(error.message, /HTTP 500/);
      assert.match(error.message, /Error/);
      return true;
    });
    await server.requestClosed;
  } finally {
    await server.close();
  }
}, 5000);

test("non-JSON error body prefix is bounded and control characters are sanitized", async () => {
  const server = await replyServer(
    500,
    "text/plain",
    `${"x".repeat(150)}\n${"y".repeat(100)}`,
  );
  try {
    const outcome = refusedBeforeUpload(
      "project",
      "restore",
      9 * 1024 * 1024,
      {},
      server.origin,
    );
    await assert.rejects(outcome, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.startsWith("HTTP 500 was not JSON: "));
      const prefix = error.message.slice("HTTP 500 was not JSON: ".length);
      assert.equal(error.name, "NonJsonReplyError");
      assert.equal(prefix.length, 200);
      assert.ok(!/[\p{Cc}\p{Cf}]/u.test(prefix));
      assert.ok(prefix.includes("�"));
      return true;
    });
    await server.requestClosed;
  } finally {
    await server.close();
  }
}, 5000);

test("JSON 413 upload refusal resolves unchanged and destroys the request", async () => {
  const refusal = {
    ok: false,
    error: { code: "RESTORE_TOO_LARGE", message: "too large" },
  };
  const server = await replyServer(
    413,
    "application/json",
    JSON.stringify(refusal),
  );
  try {
    const reply = await refusedBeforeUpload(
      "project",
      "restore",
      9 * 1024 * 1024,
      {},
      server.origin,
    );
    assert.deepEqual(reply, { status: 413, body: refusal });
    await server.requestClosed;
  } finally {
    await server.close();
  }
}, 5000);
