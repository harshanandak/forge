import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { SqlDatabase, SqlValue } from "../../../src/ports/store.ts";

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

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("freePort failed");
  const port = addr.port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

const soakBase = process.argv[2]!;
const cap = 4;
const totalClients = 16;

async function runOnce(runIdx: number) {
  const dir = join(soakBase, `ws-cap-repro-${runIdx}-${crypto.randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const regDb = wrapDb(join(dir, "registry.sqlite"));
  const registry = new Registry(regDb);
  const adminToken = registry.init();
  const project = "captest";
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
    syncHeartbeatMs: 5000,
    syncSocketCap: cap,
    closeRegistry: () => regDb.close(),
  });
  const port = await freePort();
  await server.listen(port, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/p/${project}/sync`;
  const openSockets: WebSocket[] = [];
  try {
    await fetch(`${baseUrl}/p/${project}/provision`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: "{}",
    });
    const tokens: string[] = [];
    for (let i = 0; i < totalClients; i++) {
      const res = await fetch(`${baseUrl}/p/${project}/devices`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ device: `dev-${i}`, session: `sess-${i}`, ttlMs: 3600_000 }),
      });
      const data = (await res.json()) as { value: { token: string } };
      tokens.push(data.value.token);
    }

    await Promise.all(
      tokens.map(
        (token) =>
          new Promise<void>((resolve) => {
            const ws = new WebSocket(wsUrl, {
              headers: { authorization: `Bearer ${token}` },
            } as never);
            let done = false;
            const finish = () => {
              if (!done) {
                done = true;
                resolve();
              }
            };
            ws.addEventListener("open", () => {
              openSockets.push(ws);
              finish();
            });
            ws.addEventListener("close", finish);
            ws.addEventListener("error", finish);
            setTimeout(finish, 3000);
          }),
      ),
    );
    await Bun.sleep(500);
    const liveStillOpen = openSockets.filter((ws) => ws.readyState === WebSocket.OPEN).length;
    return { runIdx, cap, totalClients, liveStillOpen, violated: liveStillOpen > cap };
  } finally {
    for (const ws of openSockets) {
      try {
        ws.close();
      } catch {}
    }
    await server.close();
  }
}

const r1 = await runOnce(1);
const r2 = await runOnce(2);
process.stdout.write(`${JSON.stringify({ r1, r2 }, null, 2)}\n`);
if (r1.violated || r2.violated) process.exit(1);
