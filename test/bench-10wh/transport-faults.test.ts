import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { platform } from "node:os";
import { expect, test } from "bun:test";
import { defaultCloudFetch } from "../../src/adapters/http/index.ts";

const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/p/bench/command`;

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

function init() {
  return {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(60_000),
  };
}

test("cloud transport: 10% HTTP 503 over 200 calls, count retries", async () => {
  let served = 0;
  let calls = 0;
  const statuses: Record<string, number> = {};
  const server = await listen(
    createServer((req, res) => {
      req.resume();
      served += 1;
      if (served % 10 === 0) {
        res.writeHead(503, { "content-type": "application/json", "content-length": "2" });
        res.end("{}");
        return;
      }
      const body = "{\"ok\":true}";
      res.writeHead(200, { "content-type": "application/json", "content-length": String(body.length) });
      res.end(body);
    }),
  );
  try {
    for (let i = 0; i < 200; i += 1) {
      calls += 1;
      const res = await defaultCloudFetch(url(server), init());
      statuses[String(res.status)] = (statuses[String(res.status)] ?? 0) + 1;
      await res.text();
    }
  } finally {
    server.close();
  }
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "cloud-transport-10pct-failures",
        os: platform(),
        calls,
        serverRequests: served,
        requestsPerCall: served / calls,
        statuses,
      }),
  );
  expect(served).toBe(calls);
});

test("cloud transport: connection dropped mid-response, time to error", async () => {
  const server = await listen(
    createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json", "content-length": "4096" });
      res.write("{\"items\":[");
      setTimeout(() => res.socket?.destroy(), 20);
    }),
  );
  const t0 = performance.now();
  let outcome = "resolved-without-error";
  let errorAfterMs = -1;
  try {
    const res = await defaultCloudFetch(url(server), init());
    try {
      await res.text();
    } catch (error) {
      outcome = error instanceof Error ? error.name : "error";
      errorAfterMs = performance.now() - t0;
    }
  } catch (error) {
    outcome = error instanceof Error ? `headers:${error.name}` : "headers:error";
    errorAfterMs = performance.now() - t0;
  } finally {
    server.close();
  }
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "cloud-transport-drop-mid-response",
        os: platform(),
        outcome,
        errorAfterMs: Number(errorAfterMs.toFixed(2)),
      }),
  );
  expect(errorAfterMs).toBeGreaterThanOrEqual(0);
});

test("cloud transport: server accepts and never answers, no caller deadline", async () => {
  const server = await listen(createServer(() => undefined));
  let settled = false;
  const pending = defaultCloudFetch(url(server), {
    method: "GET",
    headers: { accept: "application/json" },
  }).then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const waits = [1000, 5000];
  const observed: Record<string, boolean> = {};
  let elapsed = 0;
  for (const ms of waits) {
    await new Promise((resolve) => setTimeout(resolve, ms - elapsed));
    elapsed = ms;
    observed[`settledAfter${ms}ms`] = settled;
  }
  server.closeAllConnections();
  server.close();
  await pending;
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "cloud-transport-never-answers",
        os: platform(),
        observed,
        note: "no transport-level deadline; createCloudHttp adds AbortSignal.timeout 10 s (default) or 30 s (command)",
      }),
  );
  expect(observed["settledAfter5000ms"]).toBe(false);
}, 30_000);
