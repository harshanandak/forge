import { once } from "node:events";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { platform } from "node:os";
import { expect, test } from "bun:test";
import {
  createNodeSyncSocketFactory,
  type NodeSyncSocketLike,
} from "../../src/adapters/http/sync-socket.ts";
import { createSyncSocketHub } from "../../src/assembly/sync-socket-client.ts";

type Behaviour = "silent" | "refuse401";

async function startProbeServer(behaviour: Behaviour) {
  let probes = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    probes += 1;
    req.resume();
    if (behaviour === "refuse401") {
      res.writeHead(401, { "content-length": "0" });
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    probes: () => probes,
    close: async () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

function fakeNodeSocket(closeCode: number | undefined): NodeSyncSocketLike {
  const listeners = new Map<string, (event: { code?: number; reason?: string }) => void>();
  if (closeCode !== undefined)
    setTimeout(() => listeners.get("close")?.({ code: closeCode, reason: "" }), 0);
  return {
    binaryType: "arraybuffer",
    readyState: 0,
    send() {
      return undefined;
    },
    close() {
      return undefined;
    },
    addEventListener(type, listener) {
      listeners.set(type, listener as (event: { code?: number; reason?: string }) => void);
    },
  };
}

async function runHub(options: {
  behaviour: Behaviour | "no-server";
  closeCode: number | undefined;
  windowMs: number;
}) {
  const probe = options.behaviour === "no-server" ? undefined : await startProbeServer(options.behaviour);
  const origin = probe?.origin ?? "http://127.0.0.1:9";
  const attempts: number[] = [];
  const stops: Array<{ atMs: number; kind: string; cause?: string }> = [];
  const t0 = performance.now();
  const factory = createNodeSyncSocketFactory({
    createSocket: () => {
      attempts.push(Number((performance.now() - t0).toFixed(1)));
      return fakeNodeSocket(options.closeCode);
    },
  });
  const hub = createSyncSocketHub({
    socketFactory: factory,
    backoff: { initialMs: 1000, maxMs: 30_000, jitterRatio: 0.2, random: () => 0.5 },
  });
  const client = hub.acquire({
    origin,
    project: "bench",
    credential: () => "bench-token",
    selected: () => true,
    reselect: () => undefined,
    onChanged: () => undefined,
    onStop: (stop) =>
      stops.push({
        atMs: Number((performance.now() - t0).toFixed(1)),
        kind: stop.kind,
        ...("cause" in stop ? { cause: stop.cause } : {}),
      }),
  });
  await new Promise((resolve) => setTimeout(resolve, options.windowMs));
  client.dispose();
  const probes = probe?.probes() ?? 0;
  await probe?.close();
  return { attempts, stops, probes };
}

test("sync socket: server accepts and never answers the upgrade (no connect deadline)", async () => {
  const result = await runHub({ behaviour: "no-server", closeCode: undefined, windowMs: 6000 });
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "sync-socket-never-open",
        os: platform(),
        windowMs: 6000,
        socketOpenCalls: result.attempts.length,
        attemptAtMs: result.attempts,
        stopsSeenByCaller: result.stops.length,
        note: "factory never emits open or close; the hub's only timers start after open",
      }),
  );
  expect(result.attempts.length).toBeGreaterThan(0);
}, 30_000);

test("sync socket: 1006 close then probe that never answers, time to next attempt", async () => {
  const result = await runHub({ behaviour: "silent", closeCode: 1006, windowMs: 7000 });
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "sync-socket-probe-silent",
        os: platform(),
        windowMs: 7000,
        probeRequests: result.probes,
        socketAttemptsAtMs: result.attempts,
        stopsSeenByCaller: result.stops,
        note: "probe timeout is 2000 ms; backoff initial 1000 ms with random=0.5 (delay 900/1800 ms)",
      }),
  );
  expect(result.attempts.length).toBeGreaterThan(1);
}, 30_000);

test("sync socket: 1006 close then probe answers 401, time to error", async () => {
  const result = await runHub({ behaviour: "refuse401", closeCode: 1006, windowMs: 1500 });
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "sync-socket-probe-401",
        os: platform(),
        windowMs: 1500,
        probeRequests: result.probes,
        socketAttemptsAtMs: result.attempts,
        stopsSeenByCaller: result.stops,
      }),
  );
  expect(result.stops.length).toBe(1);
}, 30_000);
