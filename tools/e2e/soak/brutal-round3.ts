import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import type { SqlDatabase, SqlValue } from "../../../src/ports/store.ts";
import { assertSafeDeviceEnv, buildIsolatedEnv } from "./env-guard.ts";

const { ProjectStore } = (await import(
  new URL("../../../dist/src/serve/project-store.js", import.meta.url).href
)) as typeof import("../../../src/serve/project-store.ts");
const { Registry } = (await import(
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

const ROOT = resolve(import.meta.dirname, "../../..");
const SERVE_TS = resolve(ROOT, "tools/e2e/handoff/serve.ts");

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
    get: (sql, params = []) => {
      const stmt = raw.prepare(sql);
      try {
        return (stmt.get(...(params as never[])) as Record<string, SqlValue> | null) ?? undefined;
      } finally {
        stmt.finalize();
      }
    },
    all: (sql, params = []) => {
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
  assertSafeDeviceEnv(env);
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
}

const soakBase = process.argv[2]!;
const mainBin = resolve("dist/bin/forge.js");
const results: Array<{ caseId: string; pass: boolean; failures: string[]; metrics: Record<string, unknown> }> = [];

{
  const failures: string[] = [];
  const dir = join(soakBase, `r3-future-read-${randomUUID().slice(0, 8)}`);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".forge"), { recursive: true, mode: 0o700 });
  writeFileSync(join(repo, ".forge", "config.yaml"), "schemaVersion: forge.config/1\nblocks:\n  memory: {}\n  work: {}\n");
  writeFileSync(join(repo, ".forge", "project.json"), JSON.stringify({ schema: 1, id: randomUUID() }));
  const env = buildIsolatedEnv({ baseDir: dir, deviceId: "r3-dev", sessionId: "r3-sess" });
  const w = spawnSync("node", [mainBin, "memory", "add", "--input", JSON.stringify({ level: "device", text: "seed note" })], {
    cwd: repo, env, encoding: "utf8", windowsHide: true,
  });
  const db = new Database(join(env.FORGE_DEVICE_ROOT!, "records.sqlite"));
  db.run("INSERT INTO state_migrations (id) VALUES ('999_future_read_check')");
  db.close();
  const r = spawnSync("node", [mainBin, "memory", "search", "--input", JSON.stringify({ level: "device", query: "seed" })], {
    cwd: repo, env, encoding: "utf8", windowsHide: true,
  });
  const rJson = JSON.parse(r.stdout || "{}") as { ok?: boolean; error?: { code?: string; message?: string } };
  results.push({
    caseId: "G3-main-read-future-store",
    pass: r.status !== 0 && rJson.error?.code === "STORE_NEWER",
    failures: r.status === 0 ? ["main build allowed read against 999_future_read_check store"] : [],
    metrics: {
      seedExit: w.status,
      readExit: r.status,
      readCode: rJson.error?.code ?? null,
      readMessage: rJson.error?.message ?? null,
    },
  });
}

{
  const failures: string[] = [];
  const dir = join(soakBase, `r3-hijack-${randomUUID().slice(0, 8)}`);
  const env = buildIsolatedEnv({ baseDir: join(soakBase, `r3-h-env-${randomUUID().slice(0, 8)}`), deviceId: "r3-h", sessionId: "r3-hs" });
  const port = await freePort();
  const srv = await startLocalServer(dir, env, port);
  try {
    const cr = await post(srv.url, "issue_create", { title: "Hijack target" }, "setup");
    const id = (cr.body?.result as { id: string }).id;
    const cl = await post(srv.url, "issue_claim", { id, ttlSeconds: 60 }, "alice");
    const gen = Number((cl.body?.result as { generation: number }).generation);

    const hw = await post(srv.url, "head_write", { id, expectRevision: 0, leaseGeneration: gen, current: "evil" }, "mallory");
    if (hw.ok) failures.push("mallory head_write succeeded with alice's leaseGeneration");
    const rel = await post(srv.url, "issue_release", { id, leaseGeneration: gen }, "mallory");
    if (rel.ok) failures.push("mallory issue_release succeeded with alice's leaseGeneration");
    const cl2 = await post(srv.url, "issue_claim", { id, ttlSeconds: 60 }, "mallory");
    if (cl2.ok) failures.push("mallory issue_claim succeeded while alice held lease");
    const cls = await post(srv.url, "issue_close", { id, withoutReceipt: "hijack", leaseGeneration: gen }, "mallory");
    if (cls.ok) failures.push("mallory issue_close succeeded with alice's leaseGeneration");

    let hugeStatus = -1;
    let hugeError = "";
    try {
      const huge = await fetch(`${srv.url}/command`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "issue_comment", input: { id, body: "x".repeat(600_000) }, principal: "mallory" }),
      });
      hugeStatus = huge.status;
    } catch (err) {
      hugeError = err instanceof Error ? err.name + ":" + (err as { code?: string }).code : "err";
    }
    const badJson = await fetch(`${srv.url}/command`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    const badTtl0 = await post(srv.url, "issue_claim", { id, ttlSeconds: 0 }, "mallory");
    const badRev = await post(srv.url, "head_write", { id, expectRevision: -1, current: "neg" }, "alice");
    if (hugeStatus !== 413) failures.push(`oversize body expected 413, got status=${hugeStatus} err=${hugeError}`);
    if (badJson.status !== 400) failures.push(`bad JSON expected 400, got ${badJson.status}`);
    if (badTtl0.ok) failures.push("ttlSeconds=0 accepted");
    if (badRev.ok) failures.push("expectRevision=-1 accepted");

    results.push({
      caseId: "B4-cross-principal-hijack-and-fuzz",
      pass: failures.length === 0,
      failures,
      metrics: {
        hwCode: hw.code ?? "ok",
        relCode: rel.code ?? "ok",
        cl2Code: cl2.code ?? "ok",
        clsCode: cls.code ?? "ok",
        hugeStatus,
        hugeError,
        badJsonStatus: badJson.status,
        badTtl0Code: badTtl0.code ?? "ok",
        badRevCode: badRev.code ?? "ok",
      },
    });
  } finally {
    await srv.kill();
  }
}

{
  const failures: string[] = [];
  const dir = join(soakBase, `r3-ws-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const regDb = wrapDb(join(dir, "registry.sqlite"));
  const registry = new Registry(regDb);
  const adminToken = registry.init();
  const project = "r3ws";
  registry.register(project, join(dir, `${project}.sqlite`), Date.now());
  const projects = new ProjectStore(registry, dir, async (p) => wrapDb(p), (db) => (db as { close?: () => void }).close?.());
  const host = await createServeV3Host();
  const sockets = createWsServerPort({ maxPayload: 64 * 1024 });
  const server = createServeServer({
    registry, projects, handler: host.handler, tokens: host.tokens, sync: host.sync, sockets,
    syncHeartbeatMs: 5000, syncSocketCap: 4, closeRegistry: () => regDb.close(),
  });
  const port = await freePort();
  await server.listen(port, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/p/${project}/sync`;
  const openWs: WebSocket[] = [];
  try {
    await fetch(`${baseUrl}/p/${project}/provision`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` }, body: "{}",
    });
    const mint = async (d: string) => {
      const r = await fetch(`${baseUrl}/p/${project}/devices`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ device: d, session: d, ttlMs: 3600_000 }),
      });
      return ((await r.json()) as { value: { token: string } }).value.token;
    };
    const tokens = await Promise.all(["d1", "d2", "d3", "d4", "d5", "d6"].map(mint));
    const connect = (tok: string) => new Promise<WebSocket | null>((res) => {
      const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${tok}` } } as never);
      let done = false;
      ws.addEventListener("open", () => { if (!done) { done = true; openWs.push(ws); res(ws); } });
      ws.addEventListener("close", () => { if (!done) { done = true; res(null); } });
      ws.addEventListener("error", () => { if (!done) { done = true; res(null); } });
      setTimeout(() => { if (!done) { done = true; res(null); } }, 3000);
    });
    const connected = await Promise.all(tokens.map(connect));
    const okCount = connected.filter(Boolean).length;
    if (okCount !== 4) failures.push(`expected exactly 4 sockets with distinct tokens, got ${okCount}`);

    const first = connected.find(Boolean)!;
    const replacedClose = new Promise<number>((res) => {
      first.addEventListener("close", (ev) => res(ev.code ?? -1));
      setTimeout(() => res(-1), 3000);
    });
    const idx = connected.indexOf(first);
    const replacement = await connect(tokens[idx]!);
    const repCode = await replacedClose;
    if (!replacement || repCode !== 4409) {
      failures.push(`same-token replacement expected 4409, got ${repCode} (replacement=${Boolean(replacement)})`);
    }

    const victim = connected.find((w) => w && w !== first)!;
    const neighbor = connected.find((w) => w && w !== first && w !== victim)!;
    const badClose = new Promise<number>((res) => {
      victim.addEventListener("close", (ev) => res(ev.code ?? -1));
      setTimeout(() => res(-1), 3000);
    });
    victim.send(JSON.stringify({ type: "hello", epoch: "z".repeat(5000), head: 0 }));
    const badCode = await badClose;
    if (badCode !== 4400) failures.push(`bad frame expected 4400, got ${badCode}`);

    const neighborAlive = await new Promise<boolean>((res) => {
      neighbor.addEventListener("message", (ev) => {
        if (String(ev.data).includes('"reply":"hello"')) res(true);
      });
      neighbor.send(JSON.stringify({ type: "hello", epoch: "", head: 0 }));
      setTimeout(() => res(false), 3000);
    });
    if (!neighborAlive) failures.push("distinct-token healthy neighbor did not answer hello");

    results.push({
      caseId: "E2b-ws-distinct-cap-replace-and-isolation",
      pass: failures.length === 0,
      failures,
      metrics: { okCount, repCode, badCode, neighborAlive },
    });
  } finally {
    for (const w of openWs) { try { w.close(); } catch {} }
    await server.close();
  }
}

process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
if (results.some((r) => !r.pass)) process.exit(1);
