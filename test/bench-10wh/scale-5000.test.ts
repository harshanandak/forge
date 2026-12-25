import { test, expect } from "bun:test";
import { cpus, platform, arch } from "node:os";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { parseUntrustedJson } from "../../src/contract/untrusted.ts";
import { parseRestoreJson } from "../../src/core/state/restore-json.ts";
import { migrateCloudToServe } from "../../src/assembly/remote-migrate.ts";
import { canonicalJson } from "../../src/core/config/pointer.ts";
import { createHash } from "node:crypto";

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

function sha256(s: string): string {
  return "sha256:" + createHash("sha256").update(s).digest("hex");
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

function makeSyntheticStatePage(recordsCount: number) {
  const records = [];
  for (let i = 1; i <= recordsCount; i++) {
    records.push({
      key: `issue:work-${i}`,
      revision: 1,
      value: {
        id: `work-${i}`,
        title: `Issue ${i}: handle network retry and sync edge cases`,
        status: i % 5 === 0 ? "closed" : "open",
        dependsOn: i > 1 ? [`work-${i - 1}`] : [],
        labels: ["perf", "sync"],
        body: `Detailed description for issue ${i}. Includes reproduction steps and expected outcomes.`,
      },
    });
  }
  return JSON.stringify({
    ok: true,
    value: {
      records,
      nextCursor: null,
    },
  });
}

test("scale-5000: remote-migrate sequential pages, mirror chunking, state double JSON parse", async () => {
  const pageCount = 50;
  const issuesPerPage = 100;
  const identity = "00000000-0000-4000-8000-000000000001";
  const pages = Array.from({ length: pageCount }, (_, i) => {
    const items = Array.from({ length: issuesPerPage }, (__, j) => {
      const id = i * issuesPerPage + j + 1;
      return {
        key: `issue:work-${id}`,
        body: `Issue ${id} payload with comments and dependencies`,
        dependsOn: id > 1 ? [`work-${id - 1}`] : [],
      };
    });
    return {
      id: `page-${i}`,
      body: JSON.stringify(items),
    };
  });
  const totalArchiveBytes = pages.reduce(
    (sum, p) => sum + Buffer.byteLength(p.body),
    0,
  );
  const totalArchiveGzip = gzipSync(
    pages.map((p) => p.body).join("\n"),
  ).byteLength;
  const totalArchiveBrotli = brotliCompressSync(
    pages.map((p) => p.body).join("\n"),
  ).byteLength;

  const manifest: Record<string, unknown> = {
    format: "forge-portable/6",
    projectIdentity: identity,
    head: pageCount,
    publicDigest: sha256("public"),
    pages: pages.map((p) => p.id),
  };
  const pin = sha256(canonicalJson(manifest));
  manifest.envelopeDigest = pin;
  const activationDigest = sha256("activation");

  const migrateByRtt: Record<string, unknown> = {};
  for (const rttMs of [0, 20, 50]) {
    let requests = 0;
    let bytesSent = 0;
    let journalEntry: unknown;
    const fakeFetch: typeof fetch = async (input, init) => {
      requests += 1;
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      bytesSent += Buffer.byteLength(bodyStr);
      if (rttMs > 0) await new Promise((r) => setTimeout(r, rttMs));
      const url = String(input);
      if (url.endsWith("/restore/verify")) {
        if (requests === 1) {
          return new Response(
            JSON.stringify({ ok: true, value: { activated: false, pin: null } }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            value: {
              envelopeDigest: pin,
              publicDigest: manifest.publicDigest,
              coveredHead: manifest.head,
              pages: manifest.pages,
              activationDigest,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/hold")) {
        return new Response(JSON.stringify({ ok: true, value: { held: true } }), {
          status: 200,
        });
      }
      if (url.endsWith("/export")) {
        return new Response(
          JSON.stringify({ ok: true, value: { manifest, pin, pages } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/restore")) {
        const parsed = JSON.parse(bodyStr) as { page: number };
        return new Response(
          JSON.stringify({ ok: true, value: { page: parsed.page } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/restore/promote")) {
        return new Response(
          JSON.stringify({ ok: true, value: { state: "promoted" } }),
          { status: 200 },
        );
      }
      if (url.endsWith("/restore/resume")) {
        return new Response(
          JSON.stringify({ ok: true, value: { state: "resumed" } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    const t0 = performance.now();
    await migrateCloudToServe({
      checkout: {
        identity,
        origin: "https://src.example",
        project: "src-proj",
      },
      source: {
        origin: "https://src.example",
        project: "src-proj",
        adminToken: "admin-src",
      },
      target: {
        origin: "https://dst.example",
        project: "dst-proj",
        adminToken: "admin-dst",
      },
      journal: {
        read: () => journalEntry as never,
        write: (e) => {
          journalEntry = e;
        },
      },
      fetch: fakeFetch,
    });
    const seqMs = performance.now() - t0;

    let parallelRequests = 0;
    const t1 = performance.now();
    const concurrency = 6;
    let idx = 0;
    const worker = async () => {
      for (;;) {
        const my = idx++;
        if (my >= pages.length) return;
        parallelRequests += 1;
        if (rttMs > 0) await new Promise((r) => setTimeout(r, rttMs));
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    const parallelMs = performance.now() - t1;

    migrateByRtt[`rtt_${rttMs}ms`] = {
      pages: pageCount,
      sequentialRequests: requests,
      sequentialBytesSent: bytesSent,
      sequentialWallMs: Number(seqMs.toFixed(2)),
      parallel6UploadOnlyMs: Number(parallelMs.toFixed(2)),
      parallel6Requests: parallelRequests,
    };
  }

  const stateJson = makeSyntheticStatePage(1500);
  const stateBytes = Buffer.byteLength(stateJson);
  const stateLimit = Math.max(1_048_576, stateBytes + 1024);
  const doubleParseTimes: number[] = [];
  const singleParseTimes: number[] = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    const checked = parseUntrustedJson(
      stateJson,
      {
        maxBytes: stateLimit,
        maxDepth: 64,
        maxNodes: 100_000,
        maxStringLength: stateLimit,
      },
      (v) => {
        if (typeof v === "number" && !Number.isFinite(v))
          throw new Error("bad number");
      },
    );
    if (!checked.ok) throw new Error("failed untrusted check");
    parseRestoreJson(stateJson);
    doubleParseTimes.push(performance.now() - t0);

    const t1 = performance.now();
    parseRestoreJson(stateJson);
    singleParseTimes.push(performance.now() - t1);
  }

  const renewWireBytesPerCall = Buffer.byteLength(
    JSON.stringify({
      subject: "issue:work-1",
      holder: {
        actor: { kind: "agent", id: "worker-1" },
        session: { id: "sess-1", device: "dev-1" },
      },
      requestId: "00000000-0000-4000-8000-000000000099",
      ttlMs: 3_600_000,
      generation: 1,
    }),
  );

  const mirrorIssues = 5000;
  const mirrorRecordsWithCommentsAndDeps = mirrorIssues * 3;
  const mirrorMaxRowsPerChunk = 100;
  const mirrorChunks = Math.ceil(
    mirrorRecordsWithCommentsAndDeps / mirrorMaxRowsPerChunk,
  );

  console.log(
    "BENCH " +
      JSON.stringify({
        suite: "scale-5000",
        meta: envMeta(),
        archiveBytes: {
          raw: totalArchiveBytes,
          gzip: totalArchiveGzip,
          brotli: totalArchiveBrotli,
          gzipRatio: Number((totalArchiveBytes / totalArchiveGzip).toFixed(2)),
          brotliRatio: Number(
            (totalArchiveBytes / totalArchiveBrotli).toFixed(2),
          ),
        },
        migrateByRtt,
        stateJsonDoubleParse: {
          stateBytes,
          records: 1500,
          todayDoubleParseMs: stats(doubleParseTimes),
          singleParseMs: stats(singleParseTimes),
        },
        mirrorChunkingAt5000Issues: {
          issues: mirrorIssues,
          estimatedRecords: mirrorRecordsWithCommentsAndDeps,
          maxRowsPerChunk: mirrorMaxRowsPerChunk,
          chunkRequestsRequired: mirrorChunks,
          totalRequestsWithBeginAndCommit: mirrorChunks + 2,
        },
        forge1538LeaseRenewContext: {
          existingIssue: "forge-1538",
          defaultTtlSeconds: 3600,
          requestBodyBytes: renewWireBytesPerCall,
          estimatedDoRowsPerRenewFromIssue: 16,
        },
      }),
  );

  expect(pageCount).toBe(50);
});
