import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import type { SqlDatabase, SqlValue } from "../../../src/ports/store.ts";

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

function wrapDb(path: string): SqlDatabase & { close(): void } {
  const raw = new Database(path, { create: true });
  let depth = 0;
  let counter = 0;
  const run = (sql: string, params: readonly SqlValue[] = []) => {
    const stmt = raw.prepare(sql);
    try {
      const res = stmt.run(...(params as never[]));
      return { changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid };
    } finally {
      stmt.finalize();
    }
  };
  return {
    exec: (sql) => raw.exec(sql),
    run,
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

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("freePort failed");
  const port = addr.port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

interface WsSession {
  readonly frames: Record<string, unknown>[];
  readonly opened: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;
  send(data: string): void;
  close(): void;
  waitFrame(pred: (f: Record<string, unknown>) => boolean, label: string, ms?: number): Promise<Record<string, unknown>>;
}

function connectWs(url: string, token: string): WsSession {
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as never);
  const frames: Record<string, unknown>[] = [];
  const waiters: Array<{ pred: (f: Record<string, unknown>) => boolean; resolve: (f: Record<string, unknown>) => void }> = [];
  let resOpen = () => {};
  const opened = new Promise<void>((r) => (resOpen = r));
  let resClose: (v: { code: number; reason: string }) => void = () => {};
  const closed = new Promise<{ code: number; reason: string }>((r) => (resClose = r));
  ws.addEventListener("open", () => resOpen());
  ws.addEventListener("message", (ev) => {
    try {
      const f = JSON.parse(String(ev.data)) as Record<string, unknown>;
      frames.push(f);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.pred(f)) {
          const w = waiters.splice(i, 1)[0]!;
          w.resolve(f);
        }
      }
    } catch {
      return;
    }
  });
  ws.addEventListener("close", (ev) => resClose({ code: ev.code ?? 1006, reason: ev.reason ?? "" }));
  ws.addEventListener("error", () => {});
  return {
    frames,
    opened,
    closed,
    send: (d) => ws.send(d),
    close: () => {
      try {
        ws.close();
      } catch {}
    },
    waitFrame(pred, label, ms = 8000) {
      const hit = frames.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => {
          const idx = waiters.indexOf(w);
          if (idx >= 0) {
            waiters.splice(idx, 1);
            reject(new Error(`timeout waiting for ${label}; got=${JSON.stringify(frames)}`));
          }
        }, ms);
      });
    },
  };
}

const args = process.argv.slice(2);
const flag = (name: string) => {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const soakBase = flag("soak-base");
const remoteA = flag("remote-a");
if (!soakBase) {
  process.stderr.write("Usage: case-c2-ws.ts --soak-base <dir> [--remote-a <alias>]\n");
  process.exit(2);
}

const dir = join(soakBase, `serve-ws-${crypto.randomUUID().slice(0, 8)}`);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const failures: string[] = [];
const regDb = wrapDb(join(dir, "registry.sqlite"));
const registry = new Registry(regDb);
const adminToken = registry.init();
const project = "soakproj";
const projDbPath = join(dir, `${project}.sqlite`);
registry.register(project, projDbPath, Date.now());
const openDbs: Array<{ close(): void }> = [];
const projects = new ProjectStore(
  registry,
  dir,
  async (p) => {
    const db = wrapDb(p);
    openDbs.push(db);
    return db;
  },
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
  syncSocketCap: 32,
  closeRegistry: () => regDb.close(),
});
const port = await freePort();
await server.listen(port, "127.0.0.1");
const baseUrl = `http://127.0.0.1:${port}`;
const wsUrl = `ws://127.0.0.1:${port}/p/${project}/sync`;

const remotePort = 41200;
let tunnelProc: ReturnType<typeof spawn> | undefined;
if (remoteA) {
  tunnelProc = spawn(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-N",
      "-R",
      `127.0.0.1:${remotePort}:127.0.0.1:${port}`,
      remoteA,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  await Bun.sleep(1500);
}

async function adminPost(route: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/p/${project}/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

async function devCmd(
  token: string,
  op: string,
  input: Record<string, unknown>,
  requestId: string,
) {
  const res = await fetch(`${baseUrl}/p/${project}/command`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      requestId,
      op,
      input,
      context: { actor: { kind: "agent", id: "soak-agent" } },
    }),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

let c1: WsSession | undefined;
let c2: WsSession | undefined;
let c2Reconnected: WsSession | undefined;
let revokeCloseCode = -1;
let catchUpIssues: string[] = [];
let remoteWriteStatus = -1;
let readerVersionRefused = false;

try {
  const prov = await adminPost("provision", {});
  if (prov.status !== 200) throw new Error(`provision failed: ${JSON.stringify(prov)}`);
  const dev1 = await adminPost("devices", { device: "dev-a", session: "s-a", ttlMs: 3600_000 });
  const dev2 = await adminPost("devices", { device: "dev-b", session: "s-b", ttlMs: 3600_000 });
  const t1 = (dev1.body?.value as { id: string; token: string } | undefined);
  const t2 = (dev2.body?.value as { id: string; token: string } | undefined);
  if (!t1 || !t2) throw new Error(`device mint failed: ${JSON.stringify([dev1, dev2])}`);

  c1 = connectWs(wsUrl, t1.token);
  c2 = connectWs(wsUrl, t2.token);
  await Promise.all([c1.opened, c2.opened]);
  c1.send(JSON.stringify({ type: "hello", epoch: "", head: 0 }));
  c2.send(JSON.stringify({ type: "hello", epoch: "", head: 0 }));
  const h1 = await c1.waitFrame((f) => f.reply === "hello", "c1 hello");
  const h2 = await c2.waitFrame((f) => f.reply === "hello", "c2 hello");
  const epoch = String(h1.epoch ?? "");
  const head0 = Number(h1.head ?? 0);
  if (!epoch || h2.epoch !== epoch) failures.push("epoch mismatch on initial hello");

  c2.close();
  await c2.closed;

  const created = await devCmd(t1.token, "issue.create", { title: "Missed while offline" }, "c2-create-1");
  if (created.status !== 200 || created.body?.ok !== true) {
    failures.push(`create failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const liveChange = await c1.waitFrame((f) => f.type === "changed" && Number(f.head) > head0, "c1 live change");
  if (!Array.isArray(liveChange.issues) || liveChange.issues.length === 0) {
    failures.push("c1 live change missing issue IDs");
  }

  c2Reconnected = connectWs(wsUrl, t2.token);
  await c2Reconnected.opened;
  c2Reconnected.send(JSON.stringify({ type: "hello", epoch, head: head0 }));
  const catchUp = await c2Reconnected.waitFrame((f) => f.reply === "hello" && f.type === "changed", "c2 catch-up");
  catchUpIssues = Array.isArray(catchUp.issues) ? (catchUp.issues as string[]) : [];
  if (catchUpIssues.length === 0) failures.push("c2 catch-up frame had no missed issues");

  const revoked = await adminPost("revoke", { id: t2.id });
  if (revoked.status !== 200) failures.push(`revoke failed: ${revoked.status}`);
  const closedInfo = await Promise.race([
    c2Reconnected.closed,
    Bun.sleep(4000).then(() => ({ code: -1, reason: "timeout" })),
  ]);
  revokeCloseCode = closedInfo.code;
  if (revokeCloseCode !== 4401) {
    failures.push(`expected revoked socket close 4401, got ${revokeCloseCode} (${closedInfo.reason})`);
  }

  const headBeforeRemote = Number(catchUp.head ?? head0);
  if (remoteA && tunnelProc && tunnelProc.exitCode === null) {
    const payload = JSON.stringify({
      url: `http://127.0.0.1:${remotePort}/p/${project}/command`,
      token: t1.token,
      body: {
        requestId: "c2-create-remote-2",
        op: "issue.create",
        input: { title: "Remote after revoke" },
        context: { actor: { kind: "agent", id: "soak-remote" } },
      },
    });
    const res = spawnSync(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        remoteA,
        "nice -n 10 bun -e 'const d = JSON.parse(await new Response(Bun.stdin.stream()).text()); const r = await fetch(d.url, { method: \"POST\", headers: { \"content-type\": \"application/json\", authorization: \"Bearer \" + d.token }, body: JSON.stringify(d.body) }); console.log(r.status);'",
      ],
      { input: payload, encoding: "utf8", timeout: 15_000, windowsHide: true },
    );
    remoteWriteStatus = Number(res.stdout.trim() || -1);
    if (remoteWriteStatus !== 200) {
      failures.push(`remote write after revoke failed with HTTP ${remoteWriteStatus}`);
    }
  } else {
    const localAfter = await devCmd(t1.token, "issue.create", { title: "Local after revoke" }, "c2-create-local-2");
    remoteWriteStatus = localAfter.status;
  }
  await c1.waitFrame((f) => f.type === "changed" && Number(f.head) > headBeforeRemote, "c1 post-revoke live change");

  const futureDb = wrapDb(":memory:");
  try {
    futureDb.exec("CREATE TABLE serve_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    futureDb.run("INSERT INTO serve_meta (key, value) VALUES ('min_reader_version', '99')");
    try {
      requireCompatibleReader(futureDb);
    } catch {
      readerVersionRefused = true;
    }
  } finally {
    futureDb.close();
  }
  if (!readerVersionRefused) failures.push("serve requireCompatibleReader accepted future version 99");
} finally {
  c1?.close();
  c2?.close();
  c2Reconnected?.close();
  if (tunnelProc && tunnelProc.exitCode === null) tunnelProc.kill("SIGKILL");
  await server.close();
}

const result = {
  caseId: "C2-serve-ws-sync-revoke",
  pass: failures.length === 0,
  failures,
  metrics: {
    catchUpIssuesCount: catchUpIssues.length,
    revokeCloseCode,
    remoteWriteStatus,
    readerVersionRefused,
    remoteTested: Boolean(remoteA),
  },
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
if (!result.pass) process.exit(1);
