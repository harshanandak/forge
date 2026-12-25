import { once } from "node:events";
import { Agent, createServer, request as nodeRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { cpus, platform } from "node:os";
import { expect, test } from "bun:test";
import { defaultCloudFetch } from "../../src/adapters/http/index.ts";

const WARM = 5;
const BODY = JSON.stringify({
  ok: true,
  items: Array.from({ length: 64 }, (_, i) => ({ id: i, title: `issue ${i}` })),
});

type Mode = "forge" | "keepalive";

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    Number(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)].toFixed(2));
  return {
    n: values.length,
    median: at(0.5),
    p95: at(0.95),
    min: Number(sorted[0].toFixed(2)),
  };
}

async function serve(delayMs: number) {
  const requests = { total: 0, acceptEncoding: 0 };
  const ports: Record<Mode, Set<number>> = { forge: new Set(), keepalive: new Set() };
  const server = createServer((req, res) => {
    requests.total += 1;
    if (req.headers["accept-encoding"] !== undefined) requests.acceptEncoding += 1;
    const mode: Mode = req.headers["x-bench-mode"] === "keepalive" ? "keepalive" : "forge";
    ports[mode].add(req.socket.remotePort ?? -1);
    req.resume();
    setTimeout(() => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(BODY)),
      });
      res.end(BODY);
    }, delayMs);
  });
  server.keepAliveTimeout = 60_000;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/p/bench/command`,
    requests,
    ports,
    close: async () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function forgeGet(url: string, mode: Mode): Promise<number> {
  const res = await defaultCloudFetch(url, {
    method: "GET",
    headers: { accept: "application/json", "x-bench-mode": mode },
    signal: AbortSignal.timeout(60_000),
  });
  return Buffer.byteLength(await res.text());
}

function keepaliveGet(url: string, agent: Agent): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = nodeRequest(
      url,
      {
        method: "GET",
        agent,
        headers: { accept: "application/json", "x-bench-mode": "keepalive" },
      },
      (res) => {
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
        });
        res.on("end", () => resolve(bytes));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function interleaved(delayMs: number, samples: number) {
  const srv = await serve(delayMs);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const times: Record<Mode, number[]> = { forge: [], keepalive: [] };
  try {
    for (let i = 0; i < WARM + samples; i += 1) {
      const t0 = performance.now();
      await forgeGet(srv.url, "forge");
      const t1 = performance.now();
      await keepaliveGet(srv.url, agent);
      const t2 = performance.now();
      if (i >= WARM) {
        times.forge.push(t1 - t0);
        times.keepalive.push(t2 - t1);
      }
    }
  } finally {
    agent.destroy();
    await srv.close();
  }
  console.log(
    "BENCH " +
      JSON.stringify({
        case: "cloud-transport-latency",
        delayMs,
        samples,
        warmup: WARM,
        os: platform(),
        cpu: cpus()[0]?.model ?? "unknown",
        node: process.version,
        bun: Bun.version,
        responseBytes: Buffer.byteLength(BODY),
        acceptEncodingSentByForge: srv.requests.acceptEncoding,
        forge: { ...summarize(times.forge), tcpConnections: srv.ports.forge.size },
        keepalive: { ...summarize(times.keepalive), tcpConnections: srv.ports.keepalive.size },
        serverRequests: srv.requests.total,
      }),
  );
  return { srv, times };
}

test(
  "cloud transport latency, 0 ms round trip",
  async () => {
    const { srv } = await interleaved(0, 50);
    expect(srv.ports.forge.size).toBeGreaterThan(0);
  },
  60_000,
);

test(
  "cloud transport latency, 100 ms round trip",
  async () => {
    const { srv } = await interleaved(100, 30);
    expect(srv.ports.forge.size).toBeGreaterThan(0);
  },
  60_000,
);

test(
  "cloud transport latency, 300 ms round trip",
  async () => {
    const { srv } = await interleaved(300, 15);
    expect(srv.ports.forge.size).toBeGreaterThan(0);
  },
  60_000,
);
