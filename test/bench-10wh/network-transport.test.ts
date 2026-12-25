import { test, expect } from "bun:test";
import {
  Agent as HttpAgent,
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { cpus, platform, arch } from "node:os";
import { Readable } from "node:stream";
import { brotliCompressSync, gzipSync } from "node:zlib";
import {
  createCloudHttp,
  defaultCloudFetch,
  type CloudFetch,
} from "../../src/adapters/http/index.ts";
import { probeSyncRefusal } from "../../src/adapters/http/sync-socket.ts";

const TOKEN = `fct_${"0".repeat(16)}.${"a".repeat(43)}`;
const PROJECT = "bench-proj";

function stats(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const at = (p: number) => sorted[Math.min(n - 1, Math.floor(p * n))] ?? 0;
  return {
    samples: n,
    min: Number(at(0).toFixed(3)),
    median: Number(at(0.5).toFixed(3)),
    p95: Number(at(0.95).toFixed(3)),
    mean: Number((sorted.reduce((a, b) => a + b, 0) / n).toFixed(3)),
  };
}

function makeKeepAliveFetch(agent: HttpAgent): CloudFetch {
  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        url,
        {
          method: init.method,
          headers: {
            ...init.headers,
            ...(init.body === undefined
              ? {}
              : { "content-length": String(Buffer.byteLength(init.body)) }),
          },
          signal: init.signal,
          agent,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers))
            if (value !== undefined)
              headers.set(
                name,
                Array.isArray(value) ? value.join(", ") : value,
              );
          if (status === 204 || status === 205 || status === 304) {
            res.resume();
            resolve(new Response(null, { status, headers }));
          } else {
            resolve(new Response(Readable.toWeb(res), { status, headers }));
          }
        },
      );
      req.on("error", reject);
      req.end(init.body);
    });
}

function makeIssuesPayload(count: number): string {
  const items = [];
  for (let i = 1; i <= count; i++) {
    items.push({
      id: `work-${i}`,
      title: `Issue ${i}: improve sync performance and reduce network latency`,
      status: i % 5 === 0 ? "closed" : "open",
      kind: "task",
      labels: ["perf", "network"],
      dependsOn: i > 1 ? [`work-${i - 1}`] : [],
      body: `Detailed body for issue ${i} describing the problem, expected behavior, acceptance criteria, and reproduction steps.`,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      revision: 1,
    });
  }
  return JSON.stringify({
    ok: true,
    op: "issue.list",
    status: "OK",
    result: { items },
    warnings: [],
  });
}

function envMeta() {
  const cpuList = cpus();
  return {
    cpu: cpuList[0]?.model ?? "unknown",
    cores: cpuList.length,
    platform: `${platform()}-${arch()}`,
    node: process.versions.node,
    bun: process.versions.bun ?? null,
  };
}

test("network-transport: keep-alive vs agent:false, RTT, errors, mid-drop, hang, compression", async () => {
  let tcpConnections = 0;
  let requestCount = 0;
  let delayMs = 0;
  let failRate = 0;
  let dropMidBody = false;
  let hangForever = false;
  let currentBody = JSON.stringify({ ok: true, value: null });
  const acceptEncodingSeen: string[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requestCount += 1;
    acceptEncodingSeen.push(String(req.headers["accept-encoding"] ?? ""));
    req.resume();
    if (hangForever) return;
    const respond = () => {
      if (dropMidBody) {
        const big = JSON.stringify({ ok: true, value: "x".repeat(4096) });
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(big.length),
        });
        res.write(big.slice(0, 512));
        setTimeout(() => {
          res.socket?.destroy();
        }, 5);
        return;
      }
      if (failRate > 0 && (requestCount % Math.round(1 / failRate)) === 0) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: { code: "QUOTA_EXHAUSTED" },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(currentBody);
    };
    if (delayMs > 0) setTimeout(respond, delayMs);
    else respond();
  });
  server.on("connection", () => {
    tcpConnections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const keepAliveAgent = new HttpAgent({ keepAlive: true, maxSockets: 4 });
  const httpDefault = createCloudHttp({
    origin,
    project: PROJECT,
    fetch: defaultCloudFetch,
  });
  const httpKeepAlive = createCloudHttp({
    origin,
    project: PROJECT,
    fetch: makeKeepAliveFetch(keepAliveAgent),
  });

  try {
    for (let i = 0; i < 4; i++) {
      await httpDefault.leaseHolder(TOKEN, "issue:work-1");
      await httpKeepAlive.leaseHolder(TOKEN, "issue:work-1");
    }

    const rttResults: Record<string, unknown> = {};
    for (const [rtt, samples] of [
      [0, 30],
      [100, 6],
      [300, 3],
    ] as const) {
      delayMs = rtt;
      const defaultTimes: number[] = [];
      const keepAliveTimes: number[] = [];
      tcpConnections = 0;
      let defaultConns = 0;
      let keepAliveConns = 0;
      for (let i = 0; i < samples; i++) {
        const c0 = tcpConnections;
        const t0 = performance.now();
        await httpDefault.leaseHolder(TOKEN, "issue:work-1");
        defaultTimes.push(performance.now() - t0);
        defaultConns += tcpConnections - c0;

        const c1 = tcpConnections;
        const t1 = performance.now();
        await httpKeepAlive.leaseHolder(TOKEN, "issue:work-1");
        keepAliveTimes.push(performance.now() - t1);
        keepAliveConns += tcpConnections - c1;
      }
      rttResults[`rtt_${rtt}ms`] = {
        default_agent_false: {
          ...stats(defaultTimes),
          newTcpConnections: defaultConns,
        },
        keep_alive_agent: {
          ...stats(keepAliveTimes),
          newTcpConnections: keepAliveConns,
        },
      };
    }

    delayMs = 0;
    const burstCount = 50;
    tcpConnections = 0;
    const tBurstDef = performance.now();
    for (let i = 0; i < burstCount; i++) {
      await httpDefault.leaseHolder(TOKEN, "issue:work-1");
    }
    const burstDefMs = performance.now() - tBurstDef;
    const burstDefConns = tcpConnections;

    tcpConnections = 0;
    const tBurstKa = performance.now();
    for (let i = 0; i < burstCount; i++) {
      await httpKeepAlive.leaseHolder(TOKEN, "issue:work-1");
    }
    const burstKaMs = performance.now() - tBurstKa;
    const burstKaConns = tcpConnections;

    const payload20 = makeIssuesPayload(20);
    const payload5000 = makeIssuesPayload(5000);
    const payload20Bytes = Buffer.byteLength(payload20);
    const payload5000Bytes = Buffer.byteLength(payload5000);
    const payload20Gzip = gzipSync(payload20).byteLength;
    const payload5000Gzip = gzipSync(payload5000).byteLength;
    const payload5000Brotli = brotliCompressSync(payload5000).byteLength;

    acceptEncodingSeen.length = 0;
    currentBody = payload5000;
    let list5000Outcome = "ok";
    let list5000Error = "";
    try {
      await httpDefault.command(TOKEN, {
        requestId: "req-5000",
        op: "issue.list",
        input: {},
        context: { actor: { kind: "agent", id: "bench" } },
      });
    } catch (error) {
      list5000Outcome = "error";
      list5000Error = error instanceof Error ? error.message : String(error);
    }

    currentBody = JSON.stringify({ ok: true, value: null });
    const failureResults: Record<string, unknown> = {};
    for (const rate of [0.01, 0.1]) {
      failRate = rate;
      requestCount = 0;
      let refused = 0;
      let ok = 0;
      const times: number[] = [];
      const total = rate === 0.01 ? 100 : 20;
      for (let i = 0; i < total; i++) {
        const t0 = performance.now();
        const res = await httpDefault.leaseHolder(TOKEN, "issue:work-1");
        times.push(performance.now() - t0);
        if (res.kind === "refused") refused += 1;
        else ok += 1;
      }
      failureResults[`fail_rate_${rate}`] = {
        total,
        ok,
        refused,
        requestsSent: requestCount,
        latencyMs: stats(times),
      };
    }
    failRate = 0;

    dropMidBody = true;
    const dropTimes: number[] = [];
    let dropErrors = 0;
    let dropErrorMsg = "";
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      try {
        await httpDefault.leaseHolder(TOKEN, "issue:work-1");
      } catch (error) {
        dropErrors += 1;
        dropErrorMsg = error instanceof Error ? error.message : String(error);
      }
      dropTimes.push(performance.now() - t0);
    }
    dropMidBody = false;

    hangForever = true;
    const tHangLease = performance.now();
    let hangLeaseMsg = "";
    try {
      await httpDefault.leaseHolder(TOKEN, "issue:work-1");
    } catch (error) {
      hangLeaseMsg = error instanceof Error ? error.message : String(error);
    }
    const hangLeaseMs = performance.now() - tHangLease;

    const tHangProbe = performance.now();
    const probeRes = await probeSyncRefusal({
      url: `ws://127.0.0.1:${port}/p/${PROJECT}/sync`,
      bearer: TOKEN,
      signal: AbortSignal.timeout(5000),
    });
    const hangProbeMs = performance.now() - tHangProbe;
    hangForever = false;

    console.log(
      "BENCH " +
        JSON.stringify({
          suite: "network-transport",
          meta: envMeta(),
          rttResults,
          burst50: {
            default_agent_false: {
              totalMs: Number(burstDefMs.toFixed(2)),
              newTcpConnections: burstDefConns,
            },
            keep_alive_agent: {
              totalMs: Number(burstKaMs.toFixed(2)),
              newTcpConnections: burstKaConns,
            },
          },
          compressionAndCap: {
            acceptEncodingHeaderSent: acceptEncodingSeen[0] ?? "",
            payload20Bytes,
            payload20GzipBytes: payload20Gzip,
            payload20GzipRatio: Number(
              (payload20Bytes / payload20Gzip).toFixed(2),
            ),
            payload5000Bytes,
            payload5000GzipBytes: payload5000Gzip,
            payload5000BrotliBytes: payload5000Brotli,
            payload5000GzipRatio: Number(
              (payload5000Bytes / payload5000Gzip).toFixed(2),
            ),
            payload5000BrotliRatio: Number(
              (payload5000Bytes / payload5000Brotli).toFixed(2),
            ),
            commandMaxBytes: 1_048_576,
            list5000Outcome,
            list5000Error,
          },
          failureResults,
          dropMidBody: {
            errors: dropErrors,
            sampleError: dropErrorMsg,
            latencyMs: stats(dropTimes),
          },
          hangBehavior: {
            leaseHolderDefaultTimeoutMs: Number(hangLeaseMs.toFixed(1)),
            leaseHolderError: hangLeaseMsg,
            probeSyncRefusalDefaultTimeoutMs: Number(hangProbeMs.toFixed(1)),
            probeSyncRefusalResult: probeRes ?? null,
          },
        }),
    );

    expect(burstDefConns).toBe(burstCount);
    expect(burstKaConns).toBeLessThanOrEqual(2);
  } finally {
    keepAliveAgent.destroy();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
