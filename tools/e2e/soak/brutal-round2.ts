import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import {
  checkIngressFormat,
  checkStoredFormat,
  MIN_READER_RECORD,
  STORAGE_READER_VERSION,
} from "../../../cloud/src/format-guard.ts";
import { PRAGMA_TABLE, type DurableStorage } from "../../../cloud/src/store.ts";
import type { SqlDatabase, SqlValue } from "../../../src/ports/store.ts";
import { buildIsolatedEnv } from "./env-guard.ts";
import { createPrng, randInt } from "./prng.ts";

const { ProjectStore } = (await import(
  new URL("../../../dist/src/serve/project-store.js", import.meta.url).href
)) as typeof import("../../../src/serve/project-store.ts");
const { Registry, requireCompatibleReader } = (await import(
  new URL("../../../dist/src/serve/registry.js", import.meta.url).href
)) as typeof import("../../../src/serve/registry.ts");
const { createServeServer } = (await import(
  new URL("../../../dist/src/serve/server.js", import.meta.url).href
)) as typeof import("../../../src/serve/server.ts");
const { createWsServerPort } = (await import(
  new URL("../../../dist/src/adapters/ws-server/index.js", import.meta.url).href
)) as typeof import("../../../src/adapters/ws-server/index.ts");
const { createServeV3Host } = (await import(
  new URL("../../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../../src/assembly/serve/commands.ts");

interface BrutalResult {
  readonly caseId: string;
  readonly pass: boolean;
  readonly seed: number;
  readonly failures: readonly string[];
  readonly metrics: Record<string, unknown>;
}

const ROOT = resolve(import.meta.dirname, "../../..");
const SERVE_TS = resolve(ROOT, "tools/e2e/handoff/serve.ts");
const FORGE_HOP_TS = resolve(ROOT, "tools/e2e/handoff/forge-hop.ts");

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("freePort failed");
  const port = addr.port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

function wrapDb(path: string): SqlDatabase & { close(): void } {
  const raw = new Database(path, { create: true });
  let depth = 0;
  let counter = 0;
  return {
    exec: (sql) => raw.exec(sql),
    run: (sql, params: readonly SqlValue[] = []) => {
      const stmt = raw.prepare(sql);
      try {
        const res = stmt.run(...(params as never[]));
        return { changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid };
      } finally {
        stmt.finalize();
      }
    },
    get: (sql, params: readonly SqlValue[] = []) => {
      const stmt = raw.prepare(sql);
      try {
        return (stmt.get(...(params as never[])) as Record<string, SqlValue> | null) ?? undefined;
      } finally {
        stmt.finalize();
      }
    },
    all: (sql, params: readonly SqlValue[] = []) => {
      const stmt = raw.prepare(sql);
      try {
        return stmt.all(...(params as never[])) as Record<string, SqlValue>[];
      } finally {
        stmt.finalize();
      }
    },
    transaction<T>(body: () => T): T {
      if (depth > 0) {
        const sp = `sp_${++counter}`;
        raw.exec(`SAVEPOINT ${sp}`);
        depth++;
        try {
          const out = body();
          raw.exec(`RELEASE ${sp}`);
          return out;
        } catch (err) {
          raw.exec(`ROLLBACK TO ${sp}`);
          raw.exec(`RELEASE ${sp}`);
          throw err;
        } finally {
          depth--;
        }
      }
      raw.exec("BEGIN IMMEDIATE");
      depth = 1;
      try {
        const out = body();
        raw.exec("COMMIT");
        return out;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      } finally {
        depth = 0;
      }
    },
    close: () => raw.close(),
  };
}

async function startLocalServer(stateDir: string, env: Record<string, string>, port: number) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [SERVE_TS, stateDir, String(port)], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let line = "";
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error("local serve timeout")), 10_000);
    child.stdout?.on("data", (d) => {
      line += String(d);
      if (line.includes("\n")) {
        clearTimeout(t);
        res();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(t);
      rej(new Error(`serve exit ${code}`));
    });
  });
  const parsed = JSON.parse(line.split("\n")[0]!) as { url: string };
  return {
    url: parsed.url,
    async kill() {
      if (child.exitCode !== null) return;
      child.kill("SIGKILL");
      await new Promise<void>((res) => {
        const t = setTimeout(() => res(), 4_000);
        child.once("exit", () => {
          clearTimeout(t);
          res();
        });
      });
    },
  };
}

async function post(url: string, tool: string, input: Record<string, unknown>, principal: string) {
  try {
    const r = await fetch(`${url}/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool, input, principal }),
    });
    const body = (await r.json().catch(() => null)) as Record<string, unknown> | null;
    const err =
      body && typeof body.error === "object" && body.error !== null
        ? (body.error as Record<string, unknown>)
        : undefined;
    return {
      status: r.status,
      ok: r.ok && body?.ok === true,
      code: typeof err?.code === "string" ? err.code : undefined,
      body,
    };
  } catch {
    return { status: 0, ok: false, code: "NETWORK_ERROR", body: null };
  }
}

async function runA3ClaimReleaseStorm(soakBase: string, seed: number): Promise<BrutalResult> {
  const failures: string[] = [];
  const dir = join(soakBase, `a3-${seed}`);
  const env = buildIsolatedEnv({
    baseDir: join(soakBase, `a3-env-${seed}`),
    deviceId: "a3-dev",
    sessionId: "a3-sess",
  });
  const port = await freePort();
  const srv = await startLocalServer(dir, env, port);
  let lastGen = 0;
  let acquired = 0;
  let released = 0;
  let busyOrInternal = 0;
  const codeCounts: Record<string, number> = {};
  try {
    const cr = await post(srv.url, "issue_create", { title: "Hot lease issue" }, "setup");
    const id = (cr.body?.result as { id?: string } | undefined)?.id!;
    const workers = Array.from({ length: 10 }, async (_, idx) => {
      for (let step = 0; step < 15; step++) {
        const principal = `hot-${idx}`;
        const cl = await post(
          srv.url,
          "issue_claim",
          { id, ttlSeconds: 30, intent_id: `a3-c-${seed}-${idx}-${step}` },
          principal,
        );
        if (cl.ok) {
          acquired++;
          const gen = Number((cl.body?.result as { generation?: number })?.generation ?? 0);
          if (gen <= lastGen) {
            failures.push(`non-monotonic generation: ${gen} <= ${lastGen}`);
          }
          if (gen > lastGen) lastGen = gen;
          const rel = await post(
            srv.url,
            "issue_release",
            { id, leaseGeneration: gen, intent_id: `a3-r-${seed}-${idx}-${step}` },
            principal,
          );
          if (rel.ok) released++;
          else {
            const k = rel.code ?? `http-${rel.status}`;
            codeCounts[k] = (codeCounts[k] ?? 0) + 1;
            if (k === "INTERNAL" || k === "UNAVAILABLE") busyOrInternal++;
          }
        } else {
          const k = cl.code ?? `http-${cl.status}`;
          codeCounts[k] = (codeCounts[k] ?? 0) + 1;
          if (k === "INTERNAL" || k === "UNAVAILABLE") busyOrInternal++;
        }
      }
    });
    await Promise.all(workers);
    if (acquired !== released) {
      failures.push(`acquired (${acquired}) !== released (${released})`);
    }
    if (busyOrInternal > 0) {
      failures.push(`saw ${busyOrInternal} INTERNAL/UNAVAILABLE errors`);
    }
  } finally {
    await srv.kill();
  }
  return {
    caseId: "A3-hot-claim-release-storm",
    pass: failures.length === 0,
    seed,
    failures,
    metrics: { acquired, released, lastGen, busyOrInternal, codeCounts },
  };
}

async function runD1bMultiCrashLoop(soakBase: string, seed: number): Promise<BrutalResult> {
  const rng = createPrng(seed);
  const failures: string[] = [];
  const dir = join(soakBase, `d1b-${seed}`);
  const env = buildIsolatedEnv({
    baseDir: join(soakBase, `d1b-env-${seed}`),
    deviceId: "d1b-dev",
    sessionId: "d1b-sess",
  });
  const port = await freePort();
  let srv = await startLocalServer(dir, env, port);
  const expectedIds = new Set<string>();
  let totalPreCrashOk = 0;
  const cycles = 8;

  try {
    const cr = await post(srv.url, "issue_create", { title: "Multi-crash issue" }, "setup");
    const issueId = (cr.body?.result as { id?: string } | undefined)?.id!;
    for (let c = 0; c < cycles; c++) {
      const batch = Array.from({ length: 6 }, (_, i) => {
        const intentId = `d1b-${seed}-${c}-${i}`;
        expectedIds.add(intentId);
        return post(
          srv.url,
          "issue_comment",
          { id: issueId, body: `${intentId}-${"x".repeat(randInt(rng, 200, 1500))}`, intent_id: intentId },
          "crasher",
        );
      });
      await Bun.sleep(randInt(rng, 5, 60));
      await srv.kill();
      const settled = await Promise.all(batch);
      totalPreCrashOk += settled.filter((r) => r.ok).length;
      srv = await startLocalServer(dir, env, port);
      const db = new Database(join(dir, "project.sqlite"), { readonly: true });
      const integrity = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check;
      db.close();
      if (integrity !== "ok") failures.push(`cycle ${c}: integrity=${integrity}`);
    }
    for (const intentId of expectedIds) {
      const dbCheck = await fetch(`${srv.url}/inspect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ issue: issueId }),
      });
      void dbCheck;
      const rep = await post(
        srv.url,
        "issue_comment",
        { id: issueId, body: `${intentId}-replay-probe`, intent_id: intentId },
        "crasher",
      );
      if (rep.code === "INTERNAL") failures.push(`INTERNAL on replay ${intentId}`);
    }
    const inspect = await fetch(`${srv.url}/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ issue: issueId }),
    }).then((r) => r.json() as Promise<{ total: number; comments: Array<{ body: string }> }>);
    const seenPrefixes = new Set(inspect.comments.map((cm) => cm.body.split("-replay-")[0]));
    if (seenPrefixes.size !== inspect.comments.length) {
      failures.push(`duplicate comment detected: ${inspect.comments.length} total vs ${seenPrefixes.size} unique`);
    }
    if (inspect.total !== expectedIds.size) {
      failures.push(`expected ${expectedIds.size} comments after ${cycles} crashes, got ${inspect.total}`);
    }
  } finally {
    await srv.kill();
  }
  return {
    caseId: "D1b-8x-crash-restart-loop",
    pass: failures.length === 0,
    seed,
    failures,
    metrics: { cycles, totalIntended: expectedIds.size, totalPreCrashOk },
  };
}

async function runE2WsCapAndBadFrames(soakBase: string, seed: number): Promise<BrutalResult> {
  const failures: string[] = [];
  const dir = join(soakBase, `e2-${seed}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const regDb = wrapDb(join(dir, "registry.sqlite"));
  const registry = new Registry(regDb);
  const adminToken = registry.init();
  const project = "wsstorm";
  registry.register(project, join(dir, `${project}.sqlite`), Date.now());
  const projects = new ProjectStore(
    registry,
    dir,
    async (p) => wrapDb(p),
    (db) => (db as { close?: () => void }).close?.(),
  );
  const host = await createServeV3Host();
  const sockets = createWsServerPort({ maxPayload: 64 * 1024 });
  const server = createServeServer({
    registry,
    projects,
    handler: host.handler,
    tokens: host.tokens,
    sync: host.sync,
    sockets,
    syncHeartbeatMs: 250,
    syncSocketCap: 16,
    closeRegistry: () => regDb.close(),
  });
  const port = await freePort();
  await server.listen(port, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/p/${project}/sync`;

  let openedCount = 0;
  let rejectedOverCap = 0;
  let badFrameCloseCode = -1;
  const openSockets: WebSocket[] = [];
  try {
    await fetch(`${baseUrl}/p/${project}/provision`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: "{}",
    });
    const devRes = await fetch(`${baseUrl}/p/${project}/devices`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ device: "ws-dev", session: "ws-sess", ttlMs: 3600_000 }),
    });
    const dev = (await devRes.json()) as { value: { id: string; token: string } };
    const token = dev.value.token;

    const attempts = Array.from({ length: 24 }, () =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } } as never);
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          if (ok) openSockets.push(ws);
          resolve(ok);
        };
        ws.addEventListener("open", () => finish(true));
        ws.addEventListener("close", () => finish(false));
        ws.addEventListener("error", () => finish(false));
        setTimeout(() => finish(false), 3000);
      }),
    );
    const outcomes = await Promise.all(attempts);
    openedCount = outcomes.filter(Boolean).length;
    rejectedOverCap = outcomes.filter((x) => !x).length;
    if (openedCount > 16) failures.push(`exceeded syncSocketCap=16: opened=${openedCount}`);
    if (rejectedOverCap === 0) failures.push("expected some sockets rejected over cap");

    const victim = openSockets.pop();
    if (victim) {
      const closedPromise = new Promise<number>((res) => {
        victim.addEventListener("close", (ev) => res(ev.code ?? -1));
        setTimeout(() => res(-1), 3000);
      });
      victim.send(JSON.stringify({ type: "hello", epoch: "x".repeat(5000), head: 0 }));
      badFrameCloseCode = await closedPromise;
      if (badFrameCloseCode !== 4400) {
        failures.push(`oversized hello expected 4400, got ${badFrameCloseCode}`);
      }
    }

    const healthy = openSockets[0];
    if (healthy) {
      const ok = await new Promise<boolean>((res) => {
        healthy.addEventListener("message", (ev) => {
          if (String(ev.data).includes('"reply":"hello"')) res(true);
        });
        healthy.send(JSON.stringify({ type: "hello", epoch: "", head: 0 }));
        setTimeout(() => res(false), 3000);
      });
      if (!ok) failures.push("healthy socket failed after bad-frame neighbor");
    }
  } finally {
    for (const ws of openSockets) {
      try {
        ws.close();
      } catch {}
    }
    await server.close();
  }
  return {
    caseId: "E2-ws-cap-and-bad-frames",
    pass: failures.length === 0,
    seed,
    failures,
    metrics: { openedCount, rejectedOverCap, badFrameCloseCode },
  };
}

async function runG2FormatGuardEdgeCases(seed: number): Promise<BrutalResult> {
  const failures: string[] = [];
  const badConfigs = [undefined, "", "0", "-1", "abc", "9999999999", 0, -5, 1.5] as const;
  for (const raw of badConfigs) {
    const res = checkIngressFormat({ FORGE_CLOUD_MIN_FORMAT_VERSION: raw });
    if (raw === undefined || raw === "") {
      if (!res.ok) failures.push(`empty config should be ok, got ${JSON.stringify(res)}`);
    } else if (res.ok || res.reason !== "invalid_config") {
      failures.push(`bad config ${String(raw)} expected invalid_config, got ${JSON.stringify(res)}`);
    }
  }
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE ${PRAGMA_TABLE} (name TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    for (const marker of ["not-a-number", 0, -1, STORAGE_READER_VERSION + 100]) {
      db.run(`INSERT OR REPLACE INTO ${PRAGMA_TABLE} (name, value) VALUES (?, ?)`, [
        MIN_READER_RECORD,
        marker as never,
      ]);
      const storage = {
        sql: {
          exec: (sql: string, ...bindings: unknown[]) => ({
            toArray: () => db.query(sql).all(...(bindings as never[])),
          }),
        },
      } as unknown as DurableStorage;
      const checked = checkStoredFormat(storage);
      if (checked.ok) failures.push(`invalid/future marker ${marker} was accepted`);
    }
  } finally {
    db.close();
  }

  for (const badMeta of ["0", "-2", "abc", "01", "99"]) {
    const sdb = wrapDb(":memory:");
    try {
      sdb.exec("CREATE TABLE serve_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      sdb.run("INSERT INTO serve_meta (key, value) VALUES ('min_reader_version', ?)", [badMeta]);
      let refused = false;
      try {
        requireCompatibleReader(sdb);
      } catch {
        refused = true;
      }
      if (!refused) failures.push(`serve accepted invalid/future min_reader_version=${badMeta}`);
    } finally {
      sdb.close();
    }
  }
  return {
    caseId: "G2-format-guard-fuzz",
    pass: failures.length === 0,
    seed,
    failures,
    metrics: { badConfigsTested: badConfigs.length, serveMetaTested: 5 },
  };
}

async function runF2TornJournalRecovery(soakBase: string, seed: number): Promise<BrutalResult> {
  const failures: string[] = [];
  const dir = join(soakBase, `f2-${seed}`);
  const journalDir = join(soakBase, `f2-journal-${seed}`);
  const env = buildIsolatedEnv({
    baseDir: join(soakBase, `f2-env-${seed}`),
    deviceId: "f2-dev",
    sessionId: "f2-sess",
  });
  rmSync(journalDir, { recursive: true, force: true });
  mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const srv = await startLocalServer(dir, env, port);
  try {
    const cr = await post(srv.url, "issue_create", { title: "Torn journal issue" }, "setup");
    const issueId = (cr.body?.result as { id?: string } | undefined)?.id!;
    const lost = spawnSync(
      process.execPath,
      [
        FORGE_HOP_TS,
        "head-write",
        "--server",
        srv.url,
        "--session",
        "f2-agent",
        "--journal",
        journalDir,
        "--input",
        JSON.stringify({ id: issueId, expectRevision: 0, current: "before-torn" }),
      ],
      { cwd: ROOT, env: { ...env, FORGE_HOP_FAULT: "lost-reply" }, encoding: "utf8", timeout: 20_000, windowsHide: true },
    );
    if (lost.status === 0) failures.push("expected non-zero exit for lost-reply");
    const journalPath = join(journalDir, "journal.jsonl");
    appendFileSync(journalPath, '{"intent_id":"torn-garbage-tail"');
    const rec = spawnSync(
      process.execPath,
      [FORGE_HOP_TS, "recover", "--journal", journalDir],
      { cwd: ROOT, env, encoding: "utf8", timeout: 20_000, windowsHide: true },
    );
    const pending = JSON.parse(rec.stdout.trim() || "[]") as Array<{ intent_id: string }>;
    if (pending.length !== 1) failures.push(`expected 1 pending intent, got ${pending.length}`);
    for (const p of pending) {
      const rep = spawnSync(
        process.execPath,
        [FORGE_HOP_TS, "replay", p.intent_id, "--journal", journalDir, "--server", srv.url],
        { cwd: ROOT, env, encoding: "utf8", timeout: 20_000, windowsHide: true },
      );
      if (rep.status !== 0) failures.push(`replay failed: ${rep.stderr.slice(0, 180)}`);
    }
    const textAfter = existsSync(journalPath) ? readFileSync(journalPath, "utf8") : "";
    if (textAfter.includes("torn-garbage-tail")) failures.push("torn tail not truncated");
  } finally {
    await srv.kill();
  }
  return {
    caseId: "F2-torn-journal-recovery",
    pass: failures.length === 0,
    seed,
    failures,
    metrics: { truncatedTail: failures.length === 0 },
  };
}

if (import.meta.main) {
  const soakBase = process.argv[2];
  const seed = Number(process.argv[3] ?? 20261228);
  if (!soakBase) {
    process.stderr.write("Usage: brutal-round2.ts <soakBase> [seed]\n");
    process.exit(2);
  }
  const results = [
    await runA3ClaimReleaseStorm(soakBase, seed),
    await runD1bMultiCrashLoop(soakBase, seed),
    await runE2WsCapAndBadFrames(soakBase, seed),
    await runG2FormatGuardEdgeCases(seed),
    await runF2TornJournalRecovery(soakBase, seed),
  ];
  writeFileSync(join(soakBase, "brutal-round2-results.json"), JSON.stringify(results, null, 2));
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  if (results.some((r) => !r.pass)) process.exit(1);
}
