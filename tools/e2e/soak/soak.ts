import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createPrng, randInt } from "./prng.ts";

interface SoakSample {
  readonly elapsedSec: number;
  readonly opsTotal: number;
  readonly okCount: number;
  readonly expectedConflictCount: number;
  readonly unexpectedErrorCount: number;
  readonly errorCodes: Record<string, number>;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly serverRssMb: number;
  readonly serverFds: number;
  readonly driverRssMb: number;
  readonly dbBytes: number;
  readonly walBytes: number;
  readonly remoteFreeMb: number;
  readonly remoteLoad1: number;
  readonly integrity: string;
  readonly restarts: number;
}

const ROOT = resolve(import.meta.dirname, "../../..");
const REMOTE_WORKER_TS = resolve(ROOT, "tools/e2e/soak/remote-worker.ts");
const REMOTE_TAG = "forge-soak-20261226";

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("freePort failed");
  const port = addr.port;
  await new Promise<void>((res) => srv.close(() => res()));
  return port;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100));
  return sorted[idx] ?? 0;
}

function deployRemoteWorker(alias: string): string {
  const source = readFileSync(REMOTE_WORKER_TS, "utf8");
  const remotePath = `$HOME/${REMOTE_TAG}/worker.ts`;
  const res = spawnSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      alias,
      `umask 077; mkdir -p $HOME/${REMOTE_TAG}; cat > ${remotePath}`,
    ],
    { input: source, encoding: "utf8", timeout: 20_000, windowsHide: true },
  );
  if (res.status !== 0) throw new Error("remote deploy failed");
  return remotePath;
}

function startRemoteServer(alias: string, port: number, stateName: string): number {
  const cmd = [
    "umask 077",
    `BASE=$HOME/${REMOTE_TAG}`,
    `STATE=$BASE/${stateName}`,
    "mkdir -p $STATE $BASE/home $BASE/userprofile $BASE/xdg",
    "export FORGE_DEVICE_ROOT=$BASE/device HOME=$BASE/home USERPROFILE=$BASE/userprofile XDG_CONFIG_HOME=$BASE/xdg FORGE_DAEMON=0",
    `nohup nice -n 10 bun --cwd $BASE/app tools/e2e/handoff/serve.ts $STATE ${port} > $BASE/${stateName}.log 2>&1 < /dev/null &`,
    "PID=$!",
    "echo PID=$PID",
    `for i in $(seq 1 30); do if grep -q '"url"' $BASE/${stateName}.log 2>/dev/null; then exit 0; fi; sleep 0.2; done`,
    "exit 1",
  ].join("; ");
  const res = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", alias, cmd],
    { encoding: "utf8", timeout: 25_000, windowsHide: true },
  );
  if (res.status !== 0) throw new Error(`remote soak server start failed: ${res.stderr.slice(0, 200)}`);
  const pid = Number(/PID=(\d+)/.exec(res.stdout)?.[1] ?? 0);
  if (!pid) throw new Error("missing remote soak server PID");
  return pid;
}

function killRemotePid(alias: string, pid: number): void {
  if (!pid) return;
  spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", alias, `kill -9 ${pid} 2>/dev/null || true`],
    { encoding: "utf8", timeout: 10_000, windowsHide: true },
  );
}

function sampleRemote(alias: string, pid: number, stateName: string) {
  const cmd = [
    `RSS=$(awk '/VmRSS/{print $2}' /proc/${pid}/status 2>/dev/null || echo 0)`,
    `FDS=$(ls /proc/${pid}/fd 2>/dev/null | wc -l || echo 0)`,
    `DB=$(stat -c%s $HOME/${REMOTE_TAG}/${stateName}/project.sqlite 2>/dev/null || echo 0)`,
    `WAL=$(stat -c%s $HOME/${REMOTE_TAG}/${stateName}/project.sqlite-wal 2>/dev/null || echo 0)`,
    "FREE=$(df -Pm /data 2>/dev/null | awk 'NR==2{print $4}' || echo 0)",
    "LOAD=$(awk '{print $1}' /proc/loadavg 2>/dev/null || echo 0)",
    `INT=$(bun -e "import { Database } from 'bun:sqlite'; const db = new Database(process.env.HOME + '/${REMOTE_TAG}/${stateName}/project.sqlite', { readonly: true }); console.log(db.query('PRAGMA integrity_check').get()?.integrity_check ?? 'missing'); db.close();" 2>/dev/null || echo err)`,
    `echo "$RSS|$FDS|$DB|$WAL|$FREE|$LOAD|$INT"`,
  ].join("; ");
  const res = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", alias, cmd],
    { encoding: "utf8", timeout: 15_000, windowsHide: true },
  );
  const parts = res.stdout.trim().split("|");
  return {
    serverRssMb: Math.round((Number(parts[0] ?? 0) / 1024) * 10) / 10,
    serverFds: Number(parts[1] ?? 0),
    dbBytes: Number(parts[2] ?? 0),
    walBytes: Number(parts[3] ?? 0),
    remoteFreeMb: Number(parts[4] ?? 0),
    remoteLoad1: Number(parts[5] ?? 0),
    integrity: parts[6] ?? "err",
  };
}

async function waitTunnelReady(localUrl: string, timeoutMs = 12_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${localUrl}/inspect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issue: "forge-1" }),
      });
      if (resp.status >= 200 && resp.status < 500) return true;
    } catch {
      await Bun.sleep(200);
    }
  }
  return false;
}

async function openTunnel(alias: string, localPort: number, remotePort: number) {
  const child = spawn(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=10",
      "-o",
      "ServerAliveCountMax=3",
      "-N",
      "-L",
      `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      alias,
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  const ready = await waitTunnelReady(`http://127.0.0.1:${localPort}`, 12_000);
  if (!ready || child.exitCode !== null) {
    child.kill("SIGKILL");
    throw new Error("SSH -L soak tunnel failed to become ready");
  }
  return {
    async close() {
      if (child.exitCode !== null) return;
      child.kill("SIGKILL");
      await new Promise<void>((res) => {
        const t = setTimeout(() => res(), 5_000);
        child.once("exit", () => {
          clearTimeout(t);
          res();
        });
      });
    },
  };
}

async function postCmd(url: string, tool: string, input: Record<string, unknown>, principal: string) {
  const start = performance.now();
  try {
    const resp = await fetch(`${url}/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool, input, principal }),
    });
    const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    const err =
      body && typeof body.error === "object" && body.error !== null
        ? (body.error as Record<string, unknown>)
        : undefined;
    return {
      ok: resp.ok && body?.ok === true,
      code: typeof err?.code === "string" ? err.code : undefined,
      ms: performance.now() - start,
      body,
    };
  } catch {
    return { ok: false, code: "NETWORK_ERROR", ms: performance.now() - start, body: null };
  }
}

function runRemoteCmd(alias: string, workerPath: string, payload: Record<string, unknown>) {
  return new Promise<{ ok: boolean; code?: string; ms: number }>((res) => {
    const start = performance.now();
    const child = spawn(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", alias, `nice -n 10 bun ${workerPath}`],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let stdout = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.once("close", () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; code?: string };
        res({ ok: parsed.ok === true, code: parsed.code, ms: performance.now() - start });
      } catch {
        res({ ok: false, code: "REMOTE_PARSE", ms: performance.now() - start });
      }
    });
    child.stdin?.end(JSON.stringify(payload));
  });
}

const args = process.argv.slice(2);
const flag = (name: string) => {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const soakBase = flag("soak-base");
const remoteA = flag("remote-a");
const minutes = Number(flag("minutes") ?? 45);
const seed = Number(flag("seed") ?? 20261226);

if (!soakBase || !remoteA) {
  process.stderr.write("Usage: soak.ts --soak-base <dir> --remote-a <alias> [--minutes 45] [--seed <n>]\n");
  process.exit(2);
}

const rng = createPrng(seed);
const stateName = `soak-state-${seed}`;
const samplesPath = join(soakBase, "soak-samples.jsonl");
const summaryPath = join(soakBase, "soak-summary.json");

const remotePort = 43100 + randInt(rng, 0, 400);
const localPort = await freePort();
const workerPath = deployRemoteWorker(remoteA);
let remotePid = startRemoteServer(remoteA, remotePort, stateName);
let tunnel = await openTunnel(remoteA, localPort, remotePort);
const tunnelUrl = `http://127.0.0.1:${localPort}`;
const directRemoteUrl = `http://127.0.0.1:${remotePort}`;

const issues: string[] = [];
const headRevs = new Map<string, number>();
const replayPool: Array<{ tool: string; input: Record<string, unknown>; principal: string }> = [];
const errorCodes: Record<string, number> = {};
const latencies: number[] = [];
let opsTotal = 0;
let okCount = 0;
let expectedConflictCount = 0;
let unexpectedErrorCount = 0;
let restarts = 0;
let stoppedEarlyReason = "";

const EXPECTED_CODES = new Set(["LEASE_HELD", "LEASE_EXPIRED", "LEASE_STALE", "REVISION_CONFLICT"]);

function recordOutcome(ok: boolean, code: string | undefined, ms: number) {
  opsTotal++;
  latencies.push(ms);
  if (latencies.length > 2000) latencies.shift();
  if (ok) {
    okCount++;
  } else if (code && EXPECTED_CODES.has(code)) {
    expectedConflictCount++;
    errorCodes[code] = (errorCodes[code] ?? 0) + 1;
  } else {
    unexpectedErrorCount++;
    const key = code ?? "UNKNOWN";
    errorCodes[key] = (errorCodes[key] ?? 0) + 1;
  }
}

const startTime = Date.now();
const endTime = startTime + minutes * 60_000;
let nextSample = startTime + 30_000;
let nextRestart = startTime + 15 * 60_000;
const samples: SoakSample[] = [];

try {
  for (let i = 0; i < 5; i++) {
    const c = await postCmd(tunnelUrl, "issue_create", { title: `Soak seed ${i}` }, "soak-init");
    const id = (c.body as { result?: { id?: string } })?.result?.id;
    if (c.ok && id) {
      issues.push(id);
      headRevs.set(id, 0);
    }
  }

  let tick = 0;
  while (Date.now() < endTime) {
    tick++;
    const roll = rng();
    const issueId = issues[randInt(rng, 0, Math.max(0, issues.length - 1))];

    if (roll < 0.06 || !issueId) {
      const intentId = `sk-cr-${seed}-${tick}`;
      const r = await postCmd(tunnelUrl, "issue_create", { title: `Soak issue ${tick}`, intent_id: intentId }, "soak-local");
      recordOutcome(r.ok, r.code, r.ms);
      const id = (r.body as { result?: { id?: string } })?.result?.id;
      if (r.ok && id) {
        issues.push(id);
        headRevs.set(id, 0);
        if (issues.length > 50) issues.shift();
      }
    } else if (roll < 0.30) {
      const intentId = `sk-cm-${seed}-${tick}`;
      const input = { id: issueId, body: `soak comment ${tick}`, intent_id: intentId };
      const r = await postCmd(tunnelUrl, "issue_comment", input, "soak-local");
      recordOutcome(r.ok, r.code, r.ms);
      if (r.ok) {
        replayPool.push({ tool: "issue_comment", input, principal: "soak-local" });
        if (replayPool.length > 40) replayPool.shift();
      }
    } else if (roll < 0.50) {
      const rev = headRevs.get(issueId) ?? 0;
      const stale = rng() < 0.25 ? Math.max(0, rev - 1) : rev;
      const r = await postCmd(
        tunnelUrl,
        "head_write",
        { id: issueId, expectRevision: stale, current: `soak-head-${tick}`, intent_id: `sk-hd-${seed}-${tick}` },
        "soak-local",
      );
      recordOutcome(r.ok, r.code, r.ms);
      if (r.ok) {
        const nextRev = (r.body as { result?: { revision?: number } })?.result?.revision;
        if (typeof nextRev === "number") headRevs.set(issueId, nextRev);
      } else if (r.code === "REVISION_CONFLICT") {
        const obsRev = (r.body as { error?: { observed?: { revision?: number } } })?.error?.observed?.revision;
        if (typeof obsRev === "number") headRevs.set(issueId, obsRev);
      }
    } else if (roll < 0.65) {
      const r = await postCmd(
        tunnelUrl,
        "issue_claim",
        { id: issueId, ttlSeconds: randInt(rng, 2, 10), intent_id: `sk-cl-${seed}-${tick}` },
        `soak-h-${tick % 3}`,
      );
      recordOutcome(r.ok, r.code, r.ms);
    } else if (roll < 0.85 && replayPool.length > 0) {
      const item = replayPool[randInt(rng, 0, replayPool.length - 1)]!;
      const r = await postCmd(tunnelUrl, item.tool, item.input, item.principal);
      recordOutcome(r.ok, r.code, r.ms);
    } else {
      const intentId = `sk-rem-${seed}-${tick}`;
      const r = await runRemoteCmd(remoteA, workerPath, {
        mode: "command",
        url: directRemoteUrl,
        tool: "issue_comment",
        input: { id: issueId, body: `remote soak ${tick}`, intent_id: intentId },
        principal: "soak-remote",
      });
      recordOutcome(r.ok, r.code, r.ms);
    }

    if (Date.now() >= nextRestart) {
      restarts++;
      killRemotePid(remoteA, remotePid);
      remotePid = startRemoteServer(remoteA, remotePort, stateName);
      await waitTunnelReady(tunnelUrl, 12_000);
      nextRestart = Date.now() + 15 * 60_000;
    }

    if (Date.now() >= nextSample) {
      const rem = sampleRemote(remoteA, remotePid, stateName);
      const sorted = [...latencies].sort((a, b) => a - b);
      const sample: SoakSample = {
        elapsedSec: Math.round((Date.now() - startTime) / 1000),
        opsTotal,
        okCount,
        expectedConflictCount,
        unexpectedErrorCount,
        errorCodes: { ...errorCodes },
        p50Ms: Math.round(percentile(sorted, 50) * 100) / 100,
        p95Ms: Math.round(percentile(sorted, 95) * 100) / 100,
        maxMs: Math.round((sorted.at(-1) ?? 0) * 100) / 100,
        serverRssMb: rem.serverRssMb,
        serverFds: rem.serverFds,
        driverRssMb: Math.round((process.memoryUsage.rss() / (1024 * 1024)) * 10) / 10,
        dbBytes: rem.dbBytes,
        walBytes: rem.walBytes,
        remoteFreeMb: rem.remoteFreeMb,
        remoteLoad1: rem.remoteLoad1,
        integrity: rem.integrity,
        restarts,
      };
      samples.push(sample);
      appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`);
      if (rem.remoteFreeMb > 0 && rem.remoteFreeMb < 4096) {
        stoppedEarlyReason = `remote disk dropped below 4096 MB (${rem.remoteFreeMb} MB)`;
        break;
      }
      if (rem.remoteLoad1 > 4.0) await Bun.sleep(10_000);
      nextSample = Date.now() + 30_000;
    }

    await Bun.sleep(randInt(rng, 250, 900));
  }
} finally {
  await tunnel.close();
  killRemotePid(remoteA, remotePid);
}

const finalRem = sampleRemote(remoteA, remotePid, stateName);
const sortedFinal = [...latencies].sort((a, b) => a - b);
const summary = {
  seed,
  minutesConfigured: minutes,
  elapsedSec: Math.round((Date.now() - startTime) / 1000),
  opsTotal,
  okCount,
  expectedConflictCount,
  unexpectedErrorCount,
  errorCodes,
  p50Ms: Math.round(percentile(sortedFinal, 50) * 100) / 100,
  p95Ms: Math.round(percentile(sortedFinal, 95) * 100) / 100,
  maxMs: Math.round((sortedFinal.at(-1) ?? 0) * 100) / 100,
  peakServerRssMb: Math.max(0, ...samples.map((s) => s.serverRssMb)),
  peakServerFds: Math.max(0, ...samples.map((s) => s.serverFds)),
  dbBytesFinal: finalRem.dbBytes,
  walBytesFinal: finalRem.walBytes,
  integrity: finalRem.integrity,
  restarts,
  stoppedEarlyReason: stoppedEarlyReason || null,
  sampleCount: samples.length,
  pass: unexpectedErrorCount === 0 && finalRem.integrity === "ok" && !stoppedEarlyReason,
};
writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (!summary.pass) process.exit(1);
