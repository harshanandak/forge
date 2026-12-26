import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { buildIsolatedEnv } from "./env-guard.ts";
import { createPrng, randInt } from "./prng.ts";

interface Obj {
  [key: string]: unknown;
}

interface CommandReply {
  readonly status: number;
  readonly ok: boolean;
  readonly code?: string;
  readonly elapsedMs: number;
  readonly body: unknown;
  readonly error?: string;
}

interface CaseResult {
  readonly caseId: string;
  readonly pass: boolean;
  readonly seed: number;
  readonly failures: readonly string[];
  readonly metrics: Record<string, unknown>;
}

interface RunningRemoteServer {
  readonly remotePort: number;
  readonly pid: number;
  kill(): void;
}

interface RunningTunnel {
  readonly localPort: number;
  readonly remotePort: number;
  readonly pid: number;
  close(): Promise<void>;
}

const ROOT = resolve(import.meta.dirname, "../../..");
const FORGE_HOP_TS = resolve(ROOT, "tools/e2e/handoff/forge-hop.ts");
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

function checkRemotePreflight(
  alias: string,
  minFreeMb: number,
): { ok: boolean; freeMb: number; load1: number } {
  const res = spawnSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      alias,
      "df -Pm /data 2>/dev/null || df -Pm $HOME; echo ---; cat /proc/loadavg",
    ],
    { encoding: "utf8", timeout: 15_000, windowsHide: true },
  );
  if (res.status !== 0) return { ok: false, freeMb: 0, load1: 99 };
  const parts = res.stdout.split("---");
  const dfLines = (parts[0] ?? "").trim().split("\n");
  const dfCols = (dfLines.at(-1) ?? "").trim().split(/\s+/);
  const freeMb = Number(dfCols[3] ?? 0);
  const load1 = Number((parts[1] ?? "99").trim().split(/\s+/)[0] ?? 99);
  return { ok: freeMb >= minFreeMb, freeMb, load1 };
}

function deployRemoteWorker(alias: string, subdir = REMOTE_TAG): string {
  const source = readFileSync(REMOTE_WORKER_TS, "utf8");
  const remotePath = `$HOME/${subdir}/worker.ts`;
  const res = spawnSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      alias,
      `umask 077; mkdir -p $HOME/${subdir}; cat > ${remotePath}`,
    ],
    { input: source, encoding: "utf8", timeout: 20_000, windowsHide: true },
  );
  if (res.status !== 0)
    throw new Error(`Failed to deploy remote worker (${res.status})`);
  return remotePath;
}

function startRemoteServer(
  alias: string,
  port: number,
  stateName = "dist-state",
): RunningRemoteServer {
  const cmd = [
    "umask 077",
    `BASE=$HOME/${REMOTE_TAG}`,
    `STATE=$BASE/${stateName}`,
    "mkdir -p $STATE $BASE/home $BASE/userprofile $BASE/xdg",
    `export FORGE_DEVICE_ROOT=$BASE/device HOME=$BASE/home USERPROFILE=$BASE/userprofile XDG_CONFIG_HOME=$BASE/xdg FORGE_DAEMON=0`,
    `nohup nice -n 10 bun --cwd $BASE/app tools/e2e/handoff/serve.ts $STATE ${port} > $BASE/${stateName}.log 2>&1 < /dev/null & PID=$!`,
    "echo PID=$PID",
    "for i in $(seq 1 30); do if grep -q '\"url\"' $BASE/" + stateName + ".log 2>/dev/null; then cat $BASE/" + stateName + ".log; exit 0; fi; sleep 0.2; done",
    "cat $BASE/" + stateName + ".log >&2",
    "exit 1",
  ].join("; ");
  const res = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", alias, cmd],
    { encoding: "utf8", timeout: 25_000, windowsHide: true },
  );
  if (res.status !== 0) {
    throw new Error(
      `Remote server start failed (${res.status}): ${res.stdout.slice(0, 200)} ${res.stderr.slice(0, 200)}`,
    );
  }
  const pidMatch = /PID=(\d+)/.exec(res.stdout);
  const pid = Number(pidMatch?.[1] ?? 0);
  if (!pid) throw new Error(`Remote server missing PID: ${res.stdout}`);
  return {
    remotePort: port,
    pid,
    kill() {
      spawnSync(
        "ssh",
        [
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=8",
          alias,
          `kill -9 ${pid} 2>/dev/null || true`,
        ],
        { encoding: "utf8", timeout: 10_000, windowsHide: true },
      );
    },
  };
}

function remoteIntegrity(alias: string, stateName = "dist-state"): string {
  const res = spawnSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      alias,
      `bun -e "import { Database } from 'bun:sqlite'; const db = new Database(process.env.HOME + '/${REMOTE_TAG}/${stateName}/project.sqlite', { readonly: true }); console.log(db.query('PRAGMA integrity_check').get()?.integrity_check ?? 'missing'); db.close();"`,
    ],
    { encoding: "utf8", timeout: 15_000, windowsHide: true },
  );
  return res.status === 0 ? res.stdout.trim() : `err:${res.status}`;
}

async function waitTunnelReady(localUrl: string, timeoutMs = 10_000): Promise<boolean> {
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

async function openLocalForward(
  alias: string,
  localPort: number,
  remotePort: number,
): Promise<RunningTunnel> {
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
  if (!child.pid) throw new Error("Tunnel process failed to spawn");
  let stderr = "";
  child.stderr?.on("data", (d) => {
    stderr += String(d);
  });
  const ready = await waitTunnelReady(`http://127.0.0.1:${localPort}`, 12_000);
  if (!ready || child.exitCode !== null) {
    child.kill("SIGKILL");
    throw new Error(
      `SSH -L tunnel not ready (exit=${child.exitCode}): ${stderr.slice(0, 250)}`,
    );
  }
  return {
    localPort,
    remotePort,
    pid: child.pid,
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

function runWorker(
  target: "local" | string,
  workerPath: string,
  payload: Obj,
  timeoutMs = 30_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) => {
    const child =
      target === "local"
        ? spawn(process.execPath, [REMOTE_WORKER_TS], {
            cwd: ROOT,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn(
            "ssh",
            [
              "-o",
              "BatchMode=yes",
              "-o",
              "ConnectTimeout=8",
              target,
              `nice -n 10 bun ${workerPath}`,
            ],
            { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
          );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout?.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      res({ code: code ?? -1, stdout, stderr });
    });
    child.stdin?.end(JSON.stringify(payload));
  });
}

function runThirdMachineClaimRaceViaRelay(
  alias: string,
  tunnelUrl: string,
  issue: string,
  round: number,
  count: number,
  startAtMs: number,
): Promise<CommandReply[]> {
  return new Promise((res) => {
    const script = `const count=${count}; const startAt=${startAtMs}; const d=startAt-Date.now(); if(d>0&&d<20000) await Bun.sleep(d); for(let i=0;i<count;i++) console.log(JSON.stringify({i,ts:Date.now()}));`;
    const child = spawn(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", alias, `nice -n 10 bun -e '${script}'`],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const pending: Promise<CommandReply>[] = [];
    let buf = "";
    child.stdout?.on("data", (chunk) => {
      buf += String(chunk);
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const parsed = JSON.parse(line) as { i: number };
          pending.push(
            postCommand(
              tunnelUrl,
              "issue_claim",
              {
                id: issue,
                ttlSeconds: 60,
                intent_id: `a-r${round}-b-${parsed.i}`,
              },
              `remB-r${round}-${parsed.i}`,
            ),
          );
        }
        nl = buf.indexOf("\n");
      }
    });
    child.once("close", async () => {
      res(await Promise.all(pending));
    });
  });
}

async function postCommand(
  url: string,
  tool: string,
  input: Obj,
  principal: string,
): Promise<CommandReply> {
  const start = performance.now();
  try {
    const resp = await fetch(`${url}/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool, input, principal }),
    });
    const body = (await resp.json().catch(() => null)) as Obj | null;
    const err =
      body && typeof body.error === "object" && body.error !== null
        ? (body.error as Obj)
        : undefined;
    return {
      status: resp.status,
      ok: resp.ok && body?.ok === true,
      code: typeof err?.code === "string" ? err.code : undefined,
      elapsedMs: Math.round((performance.now() - start) * 100) / 100,
      body,
    };
  } catch (error) {
    return {
      status: 0,
      ok: false,
      code: "NETWORK_ERROR",
      elapsedMs: Math.round((performance.now() - start) * 100) / 100,
      body: null,
      error: error instanceof Error ? error.name : "Error",
    };
  }
}

async function inspectIssue(
  url: string,
  issue: string,
): Promise<{
  headRevision: number;
  total: number;
  comments: Array<{ id: string; body: string }>;
  head: Obj;
}> {
  const resp = await fetch(`${url}/inspect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ issue }),
  });
  if (!resp.ok) throw new Error(`inspect failed: ${resp.status}`);
  return (await resp.json()) as {
    headRevision: number;
    total: number;
    comments: Array<{ id: string; body: string }>;
    head: Obj;
  };
}

function parseReplies(stdout: string): CommandReply[] {
  try {
    const parsed = JSON.parse(stdout.trim()) as { replies?: CommandReply[] };
    return parsed.replies ?? [];
  } catch {
    return [];
  }
}

export async function runDistributedSuite(options: {
  readonly soakBase: string;
  readonly remoteA: string;
  readonly remoteB?: string;
  readonly seed?: number;
}): Promise<CaseResult[]> {
  const seed = options.seed ?? 20261226;
  const rng = createPrng(seed);
  const results: CaseResult[] = [];
  const env = buildIsolatedEnv({
    baseDir: join(options.soakBase, "dist-env"),
    deviceId: "dist-local",
    sessionId: "dist-local-sess",
  });

  const preA = checkRemotePreflight(options.remoteA, 4096);
  if (!preA.ok)
    throw new Error(`remote-a preflight failed: free=${preA.freeMb}MB load=${preA.load1}`);

  let useRemoteB = false;
  if (options.remoteB) {
    const preB = checkRemotePreflight(options.remoteB, 4000);
    if (preB.ok && preB.load1 < 3) useRemoteB = true;
    else process.stderr.write(`skipping remote-b: free=${preB.freeMb}MB load=${preB.load1}\n`);
  }

  const workerPathA = deployRemoteWorker(options.remoteA);
  const remotePort = 42100 + randInt(rng, 0, 500);
  const localPort = await freePort();
  const stateName = `dist-state-${seed}`;

  let remoteServer = startRemoteServer(options.remoteA, remotePort, stateName);
  let tunnel = await openLocalForward(options.remoteA, localPort, remotePort);
  const tunnelUrl = `http://127.0.0.1:${localPort}`;
  const directRemoteUrl = `http://127.0.0.1:${remotePort}`;

  try {
    {
      const failures: string[] = [];
      const rounds = 8;
      let totalContenders = 0;
      let exactSingleWinnerRounds = 0;
      let networkErrors = 0;
      const unexpectedCodes: Record<string, number> = {};

      for (let r = 0; r < rounds; r++) {
        const created = await postCommand(
          tunnelUrl,
          "issue_create",
          { title: `Race round ${r} seed ${seed}` },
          "local-setup",
        );
        const issueId = (created.body as { result?: { id?: string } })?.result?.id;
        if (!created.ok || !issueId) {
          failures.push(`round ${r}: failed to create issue (${created.code})`);
          continue;
        }
        const startAtMs = Date.now() + 2000;
        const tasks: Array<Promise<CommandReply[]>> = [
          runWorker("local", REMOTE_WORKER_TS, {
            mode: "claim-burst",
            url: tunnelUrl,
            principal: `local-r${r}`,
            issue: issueId,
            ttlSeconds: 60,
            count: 5,
            concurrency: 5,
            startAtMs,
            intentPrefix: `a-r${r}-l`,
          }).then((o) => parseReplies(o.stdout)),
          runWorker(options.remoteA, workerPathA, {
            mode: "claim-burst",
            url: directRemoteUrl,
            principal: `remA-r${r}`,
            issue: issueId,
            ttlSeconds: 60,
            count: 5,
            concurrency: 5,
            startAtMs,
            intentPrefix: `a-r${r}-a`,
          }).then((o) => parseReplies(o.stdout)),
        ];
        if (useRemoteB && options.remoteB) {
          tasks.push(
            runThirdMachineClaimRaceViaRelay(
              options.remoteB,
              tunnelUrl,
              issueId,
              r,
              3,
              startAtMs,
            ),
          );
        }
        const replies = (await Promise.all(tasks)).flat();
        totalContenders += replies.length;
        const winners = replies.filter((x) => x.ok);
        const held = replies.filter((x) => x.code === "LEASE_HELD");
        networkErrors += replies.filter((x) => x.code === "NETWORK_ERROR").length;
        for (const x of replies) {
          if (!x.ok && x.code !== "LEASE_HELD" && x.code !== "NETWORK_ERROR") {
            const k = x.code ?? `http-${x.status}`;
            unexpectedCodes[k] = (unexpectedCodes[k] ?? 0) + 1;
          }
        }
        if (winners.length === 1) {
          exactSingleWinnerRounds++;
          const gen = (winners[0]?.body as { result?: { generation?: number } })?.result
            ?.generation;
          if (gen !== 1) failures.push(`round ${r}: winner gen=${gen}, expected 1`);
        } else {
          failures.push(
            `round ${r}: expected 1 winner, got ${winners.length} (held=${held.length}, total=${replies.length})`,
          );
        }
        const minExpected = useRemoteB ? 13 : 10;
        if (replies.length !== minExpected)
          failures.push(`round ${r}: missing replies ${replies.length}/${minExpected}`);
      }
      results.push({
        caseId: "A-multi-machine-claim-race",
        pass: failures.length === 0 && networkErrors === 0,
        seed,
        failures,
        metrics: {
          rounds,
          machines: useRemoteB ? 3 : 2,
          totalContenders,
          exactSingleWinnerRounds,
          networkErrors,
          unexpectedCodes,
        },
      });
    }

    {
      const failures: string[] = [];
      const [localOut, remOut] = await Promise.all([
        runWorker("local", REMOTE_WORKER_TS, {
          mode: "write-burst",
          url: tunnelUrl,
          tool: "issue_create",
          principal: "a2-local",
          count: 10,
          concurrency: 4,
          intentPrefix: `a2-l-${seed}`,
        }).then((o) => o),
        runWorker(options.remoteA, workerPathA, {
          mode: "write-burst",
          url: directRemoteUrl,
          tool: "issue_create",
          principal: "a2-remA",
          count: 10,
          concurrency: 4,
          intentPrefix: `a2-a-${seed}`,
        }),
      ]);
      const all = [...parseReplies(localOut.stdout), ...parseReplies(remOut.stdout)];
      const okCreates = all.filter((c) => c.ok);
      const ids = okCreates
        .map((c) => (c.body as { result?: { id?: string } })?.result?.id)
        .filter((x): x is string => typeof x === "string");
      const uniqueIds = new Set(ids);
      if (ids.length !== uniqueIds.size)
        failures.push(`duplicate IDs: ${ids.length} vs ${uniqueIds.size}`);
      if (okCreates.length !== 20)
        failures.push(`expected 20 ok creates, got ${okCreates.length}`);
      results.push({
        caseId: "A2-concurrent-creates",
        pass: failures.length === 0,
        seed,
        failures,
        metrics: { attempted: all.length, succeeded: okCreates.length, uniqueIds: uniqueIds.size },
      });
    }

    {
      const failures: string[] = [];
      const created = await postCommand(
        tunnelUrl,
        "issue_create",
        { title: `Lease expiry and takeover seed ${seed}` },
        "local-setup",
      );
      const issueId = (created.body as { result?: { id?: string } })?.result?.id!;
      const claim1 = await postCommand(
        tunnelUrl,
        "issue_claim",
        { id: issueId, ttlSeconds: 5, intent_id: `b-c1-${seed}` },
        "holder-one",
      );
      const claim1At = Date.now();
      const gen1 = (claim1.body as { result?: { generation?: number } })?.result?.generation;
      if (!claim1.ok || gen1 !== 1) failures.push(`holder-one claim failed: ${claim1.code}`);

      const head1 = await postCommand(
        tunnelUrl,
        "head_write",
        { id: issueId, expectRevision: 0, leaseGeneration: gen1, current: "holder-one-v1", intent_id: `b-h1-${seed}` },
        "holder-one",
      );
      if (!head1.ok) failures.push(`holder-one head write failed: ${head1.code}`);

      const earlyRaw = await runWorker(options.remoteA, workerPathA, {
        mode: "command",
        url: directRemoteUrl,
        tool: "issue_claim",
        input: { id: issueId, ttlSeconds: 10, intent_id: `b-early-${seed}` },
        principal: "holder-two",
      });
      const earlyElapsedMs = Date.now() - claim1At;
      const earlyTakeover = JSON.parse(earlyRaw.stdout.trim()) as CommandReply;
      if (earlyTakeover.ok || earlyTakeover.code !== "LEASE_HELD")
        failures.push(`early takeover (at ${earlyElapsedMs}ms / 5000ms ttl) expected LEASE_HELD, got ok=${earlyTakeover.ok} code=${earlyTakeover.code}`);

      const remainingWait = Math.max(500, 6000 - (Date.now() - claim1At));
      await Bun.sleep(remainingWait);

      const expiredWrite = await postCommand(
        tunnelUrl,
        "head_write",
        { id: issueId, expectRevision: 1, leaseGeneration: gen1, current: "should-fail-expired", intent_id: `b-hexp-${seed}` },
        "holder-one",
      );
      if (expiredWrite.ok || expiredWrite.code !== "LEASE_EXPIRED")
        failures.push(`expired write expected LEASE_EXPIRED, got ok=${expiredWrite.ok} code=${expiredWrite.code}`);

      const takeoverRaw = await runWorker(options.remoteA, workerPathA, {
        mode: "command",
        url: directRemoteUrl,
        tool: "issue_claim",
        input: { id: issueId, ttlSeconds: 30, intent_id: `b-take-${seed}` },
        principal: "holder-two",
      });
      const takeover = JSON.parse(takeoverRaw.stdout.trim()) as CommandReply;
      const gen2 = (takeover.body as { result?: { generation?: number } })?.result?.generation;
      if (!takeover.ok || gen2 !== 2)
        failures.push(`takeover expected gen 2, got ok=${takeover.ok} gen=${gen2} code=${takeover.code}`);

      const staleWrite = await postCommand(
        tunnelUrl,
        "head_write",
        { id: issueId, expectRevision: 1, leaseGeneration: gen1, current: "should-fail-stale", intent_id: `b-hstale-${seed}` },
        "holder-one",
      );
      if (staleWrite.ok || staleWrite.code !== "LEASE_STALE")
        failures.push(`old holder write expected LEASE_STALE, got ok=${staleWrite.ok} code=${staleWrite.code}`);

      const staleRelease = await postCommand(
        tunnelUrl,
        "issue_release",
        { id: issueId, leaseGeneration: gen1, intent_id: `b-rel-${seed}` },
        "holder-one",
      );
      if (staleRelease.ok) failures.push("old holder release succeeded after takeover");

      const inspected = await inspectIssue(tunnelUrl, issueId);
      if (inspected.headRevision !== 1)
        failures.push(`expected rev 1 after rejected writes, got ${inspected.headRevision}`);

      results.push({
        caseId: "B1-B2-lease-kill-pause-takeover",
        pass: failures.length === 0,
        seed,
        failures,
        metrics: {
          gen1,
          gen2,
          earlyElapsedMs,
          earlyTakeoverCode: earlyTakeover.code ?? "ok",
          expiredWriteCode: expiredWrite.code ?? "ok",
          staleWriteCode: staleWrite.code ?? "ok",
          staleReleaseCode: staleRelease.code ?? "ok",
          finalRevision: inspected.headRevision,
        },
      });
    }

    {
      const failures: string[] = [];
      const created = await postCommand(
        tunnelUrl,
        "issue_create",
        { title: `Stale conflict test seed ${seed}` },
        "local-setup",
      );
      const issueId = (created.body as { result?: { id?: string } })?.result?.id!;
      await postCommand(
        tunnelUrl,
        "head_write",
        { id: issueId, expectRevision: 0, current: "base-rev-1", intent_id: `c-base-${seed}` },
        "client-a",
      );
      const startAtMs = Date.now() + 1800;
      const [writeA, writeBRaw] = await Promise.all([
        runWorker("local", REMOTE_WORKER_TS, {
          mode: "command",
          url: tunnelUrl,
          tool: "head_write",
          input: { id: issueId, expectRevision: 1, current: "winner-a", intent_id: `c-a-${seed}` },
          principal: "client-a",
          startAtMs,
        }).then((o) => JSON.parse(o.stdout.trim()) as CommandReply),
        runWorker(options.remoteA, workerPathA, {
          mode: "command",
          url: directRemoteUrl,
          tool: "head_write",
          input: { id: issueId, expectRevision: 1, current: "loser-b", intent_id: `c-b-${seed}` },
          principal: "client-b",
          startAtMs,
        }).then((o) => JSON.parse(o.stdout.trim()) as CommandReply),
      ]);
      const oks = [writeA, writeBRaw].filter((w) => w.ok);
      const conflicts = [writeA, writeBRaw].filter((w) => !w.ok && w.code === "REVISION_CONFLICT");
      if (oks.length !== 1 || conflicts.length !== 1)
        failures.push(`expected 1 ok + 1 REVISION_CONFLICT, got ok=${oks.length} conflict=${conflicts.length} codes=${writeA.code},${writeBRaw.code}`);
      if (!JSON.stringify(conflicts[0]?.body ?? {}).includes("observed"))
        failures.push("conflict reply missing observed state");

      await Promise.all([
        postCommand(tunnelUrl, "issue_comment", { id: issueId, body: "note from A", intent_id: `c-ca-${seed}` }, "client-a"),
        runWorker(options.remoteA, workerPathA, {
          mode: "command",
          url: directRemoteUrl,
          tool: "issue_comment",
          input: { id: issueId, body: "note from B", intent_id: `c-cb-${seed}` },
          principal: "client-b",
        }),
      ]);
      const inspected = await inspectIssue(tunnelUrl, issueId);
      if (inspected.headRevision !== 2 || inspected.total !== 2)
        failures.push(`expected rev=2 comments=2, got rev=${inspected.headRevision} comments=${inspected.total}`);
      results.push({
        caseId: "C-server-conflict-visibility",
        pass: failures.length === 0,
        seed,
        failures,
        metrics: {
          writeACode: writeA.code ?? "ok",
          writeBCode: writeBRaw.code ?? "ok",
          finalRevision: inspected.headRevision,
          finalComments: inspected.total,
        },
      });
    }

    {
      const failures: string[] = [];
      const created = await postCommand(
        tunnelUrl,
        "issue_create",
        { title: `Crash restart test seed ${seed}` },
        "local-setup",
      );
      const issueId = (created.body as { result?: { id?: string } })?.result?.id!;
      const receipts = new Map<string, CommandReply>();
      const writePromises = Array.from({ length: 12 }, (_, i) => {
        const intentId = `d1-c-${seed}-${i}`;
        return postCommand(
          tunnelUrl,
          "issue_comment",
          { id: issueId, body: `crash-comment-${i}`, intent_id: intentId },
          "crash-writer",
        ).then((reply) => ({ intentId, reply }));
      });
      await Bun.sleep(150);
      remoteServer.kill();
      const outcomes = await Promise.all(writePromises);
      for (const o of outcomes) {
        if (o.reply.ok) receipts.set(o.intentId, o.reply);
      }

      remoteServer = startRemoteServer(options.remoteA, remotePort, stateName);
      await waitTunnelReady(tunnelUrl, 10_000);
      const integrity = remoteIntegrity(options.remoteA, stateName);
      if (integrity !== "ok") failures.push(`SQLite integrity after kill: ${integrity}`);

      for (let i = 0; i < 12; i++) {
        const intentId = `d1-c-${seed}-${i}`;
        const replayed = await postCommand(
          tunnelUrl,
          "issue_comment",
          { id: issueId, body: `crash-comment-${i}`, intent_id: intentId },
          "crash-writer",
        );
        if (!replayed.ok) failures.push(`replay ${intentId} failed: ${replayed.code}`);
        else if (receipts.has(intentId)) {
          if (JSON.stringify(receipts.get(intentId)?.body) !== JSON.stringify(replayed.body))
            failures.push(`replay ${intentId} differed from pre-crash receipt`);
        }
      }
      const inspected = await inspectIssue(tunnelUrl, issueId);
      if (inspected.total !== 12)
        failures.push(`expected 12 exact comments after crash+replay, got ${inspected.total}`);
      results.push({
        caseId: "D1-server-kill-restart-mid-write",
        pass: failures.length === 0,
        seed,
        failures,
        metrics: {
          preCrashCommitted: receipts.size,
          postReplayComments: inspected.total,
          integrity,
        },
      });
    }

    {
      const failures: string[] = [];
      const created = await postCommand(
        tunnelUrl,
        "issue_create",
        { title: `Tunnel cut test seed ${seed}` },
        "local-setup",
      );
      const issueId = (created.body as { result?: { id?: string } })?.result?.id!;
      const burstPromise = runWorker("local", REMOTE_WORKER_TS, {
        mode: "write-burst",
        url: tunnelUrl,
        tool: "issue_comment",
        principal: "tunnel-writer",
        issue: issueId,
        count: 15,
        concurrency: 2,
        intentPrefix: `d2-c-${seed}`,
      });
      await Bun.sleep(450);
      await tunnel.close();
      const burstOut = await burstPromise;
      const burstReplies = parseReplies(burstOut.stdout);
      const failedDuringCut = burstReplies.filter((r) => !r.ok).length;

      tunnel = await openLocalForward(options.remoteA, localPort, remotePort);
      for (let i = 0; i < 15; i++) {
        const intentId = `d2-c-${seed}-${i}`;
        const rep = await postCommand(
          tunnelUrl,
          "issue_comment",
          { id: issueId, body: intentId, intent_id: intentId },
          "tunnel-writer",
        );
        if (!rep.ok) failures.push(`tunnel replay ${intentId} failed: ${rep.code}`);
      }
      const inspected = await inspectIssue(tunnelUrl, issueId);
      if (inspected.total !== 15)
        failures.push(`expected 15 exact comments after tunnel cut+replay, got ${inspected.total}`);
      results.push({
        caseId: "D2-tunnel-cut-mid-request",
        pass: failures.length === 0,
        seed,
        failures,
        metrics: {
          burstRecordedReplies: burstReplies.length,
          burstFailedDuringCut: failedDuringCut,
          postReplayComments: inspected.total,
        },
      });
    }

    {
      const failures: string[] = [];
      const created = await postCommand(
        tunnelUrl,
        "issue_create",
        { title: `Replay storm test seed ${seed}` },
        "local-setup",
      );
      const issueId = (created.body as { result?: { id?: string } })?.result?.id!;
      const intentId = `d3-storm-${seed}`;
      const payload = { id: issueId, body: "storm-body", intent_id: intentId };
      const [localOut, remOut] = await Promise.all([
        runWorker("local", REMOTE_WORKER_TS, {
          mode: "replay-burst",
          url: tunnelUrl,
          tool: "issue_comment",
          input: payload,
          principal: "storm-user",
          count: 10,
          concurrency: 5,
        }),
        runWorker(options.remoteA, workerPathA, {
          mode: "replay-burst",
          url: directRemoteUrl,
          tool: "issue_comment",
          input: payload,
          principal: "storm-user",
          count: 10,
          concurrency: 5,
        }),
      ]);
      const all = [...parseReplies(localOut.stdout), ...parseReplies(remOut.stdout)];
      const okReplies = all.filter((r) => r.ok);
      const bodies = new Set(okReplies.map((r) => JSON.stringify(r.body)));
      if (okReplies.length !== 20) failures.push(`expected 20 ok replays, got ${okReplies.length}`);
      if (bodies.size !== 1) failures.push(`replayed responses diverged: ${bodies.size}`);

      const mutated = await postCommand(
        tunnelUrl,
        "issue_comment",
        { id: issueId, body: "MUTATED-storm-body", intent_id: intentId },
        "storm-user",
      );
      if (mutated.ok || mutated.code !== "INPUT_CONFLICT")
        failures.push(`mutated intent expected INPUT_CONFLICT, got ${mutated.code}`);

      const inspected = await inspectIssue(tunnelUrl, issueId);
      if (inspected.total !== 1)
        failures.push(`expected 1 comment after 20x replay + mutation, got ${inspected.total}`);
      results.push({
        caseId: "D3-replay-storm",
        pass: failures.length === 0,
        seed,
        failures,
        metrics: {
          replaysOk: okReplies.length,
          distinctBodies: bodies.size,
          mutatedCode: mutated.code ?? "ok",
          finalComments: inspected.total,
        },
      });
    }

    {
      const failures: string[] = [];
      const hopFaults = [
        "kill-before-send",
        "kill-between-head-and-comment",
        "lost-reply",
      ] as const;
      for (const fault of hopFaults) {
        const journalDir = join(options.soakBase, `hop-${fault}-${seed}`);
        rmSync(journalDir, { recursive: true, force: true });
        mkdirSync(journalDir, { recursive: true, mode: 0o700 });
        const created = await postCommand(
          tunnelUrl,
          "issue_create",
          { title: `Handoff ${fault} seed ${seed}` },
          "local-setup",
        );
        const issueId = (created.body as { result?: { id?: string } })?.result?.id!;
        const hopEnv = { ...env, FORGE_HOP_FAULT: fault };
        const input = {
          head: { id: issueId, expectRevision: 0, current: `hop-${fault}-head` },
          comment: { id: issueId, body: `hop-${fault}-note` },
        };
        const first = spawnSync(
          process.execPath,
          [
            FORGE_HOP_TS,
            "handoff",
            "--server",
            tunnelUrl,
            "--session",
            "hop-agent",
            "--journal",
            journalDir,
            "--input",
            JSON.stringify(input),
          ],
          { cwd: ROOT, env: hopEnv, encoding: "utf8", timeout: 25_000, windowsHide: true },
        );
        if (first.status === 0)
          failures.push(`fault ${fault}: expected non-zero exit`);
        const rec = spawnSync(
          process.execPath,
          [FORGE_HOP_TS, "recover", "--journal", journalDir],
          { cwd: ROOT, env, encoding: "utf8", timeout: 20_000, windowsHide: true },
        );
        const pending = JSON.parse(rec.stdout.trim() || "[]") as Array<{ intent_id: string }>;
        if (pending.length === 0)
          failures.push(`fault ${fault}: expected pending intents`);
        for (const p of pending) {
          const rep = spawnSync(
            process.execPath,
            [FORGE_HOP_TS, "replay", p.intent_id, "--journal", journalDir, "--server", tunnelUrl],
            { cwd: ROOT, env, encoding: "utf8", timeout: 25_000, windowsHide: true },
          );
          if (rep.status !== 0)
            failures.push(`fault ${fault}: replay ${p.intent_id} failed: ${rep.stderr.slice(0, 180)}`);
        }
        const inspected = await inspectIssue(tunnelUrl, issueId);
        if (inspected.headRevision !== 1 || inspected.total !== 1)
          failures.push(`fault ${fault}: expected rev=1 comments=1, got ${inspected.headRevision}/${inspected.total}`);
      }
      results.push({
        caseId: "F-handoff-disappearing-machine-tunnel",
        pass: failures.length === 0,
        seed,
        failures,
        metrics: { hopFaultsTested: hopFaults.length },
      });
    }
  } finally {
    await tunnel.close();
    remoteServer.kill();
  }

  return results;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const idx = args.indexOf(`--${name}`);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const soakBase = flag("soak-base");
  const remoteA = flag("remote-a");
  const remoteB = flag("remote-b");
  const seedArg = flag("seed");
  if (!soakBase || !remoteA) {
    process.stderr.write(
      "Usage: cases-distributed.ts --soak-base <dir> --remote-a <alias> [--remote-b <alias>] [--seed <n>]\n",
    );
    process.exit(2);
  }
  const out = await runDistributedSuite({
    soakBase,
    remoteA,
    remoteB,
    seed: seedArg ? Number(seedArg) : undefined,
  });
  writeFileSync(join(soakBase, "distributed-results.json"), JSON.stringify(out, null, 2));
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  if (out.some((r) => !r.pass)) process.exit(1);
}
