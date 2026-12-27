import { afterEach, expect, spyOn, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { McpCandidate } from "../../src/contract/mcp.ts";
import type { SchemaObject } from "../../src/contract/schema.ts";
import type { OperationDeclaration } from "../../src/generated/types.ts";
import { freePort } from "./support.ts";
import manifest from "../../src/blocks/serve/forge.block.json" with { type: "json" };
import initInput from "../../src/blocks/serve/schemas/init-input.json" with { type: "json" };
import registerInput from "../../src/blocks/serve/schemas/register-input.json" with { type: "json" };
import mintInput from "../../src/blocks/serve/schemas/device-mint-input.json" with { type: "json" };
import revokeInput from "../../src/blocks/serve/schemas/device-revoke-input.json" with { type: "json" };
import startInput from "../../src/blocks/serve/schemas/start-input.json" with { type: "json" };

const { foreground } = (await import(
  new URL("../../dist/src/assembly/serve/commands.js", import.meta.url).href
)) as typeof import("../../src/assembly/serve/commands.ts");

const schemas: Readonly<Record<string, unknown>> = {
  "serve.init": initInput,
  "serve.register": registerInput,
  "serve.device-mint": mintInput,
  "serve.device-revoke": revokeInput,
  "serve.start": startInput,
};
const WRONG = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
const ROUTES = ["status", "command", "members", "mcp", "state/read", "sync"];
const ADMIN_ONLY = "status";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 30_000);

const invoke = async (
  op: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> => {
  const target: McpCandidate = {
    op,
    admitted: true,
    declaration: manifest.operations[
      op as keyof typeof manifest.operations
    ] as unknown as OperationDeclaration,
    docs: { title: op, summary: op },
    inputSchema: schemas[op] as SchemaObject,
  };
  const envelope = await foreground.get(op)!(
    {
      schemaVersion: "forge.invocation/1",
      requestId: `test-${op}`,
      op,
      input,
      caller: "human",
      context: {},
    },
    target,
    { root: "", stateRoot: "", manifestRoot: "", deviceRoot: "" },
    signal,
  );
  return envelope.result as Record<string, unknown>;
};

const dataFolder = async (...projects: string[]) => {
  const root = mkdtempSync(join(tmpdir(), "forge-serve-token-first-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const admin = String((await invoke("serve.init", { dataDir })).adminToken);
  for (const project of projects)
    await invoke("serve.register", { dataDir, project });
  return { dataDir, admin };
};

const mint = async (dataDir: string, project: string) => {
  const minted = await invoke("serve.device-mint", {
    dataDir,
    project,
    device: "laptop",
    session: "s1",
    ttlMs: 3_600_000,
  });
  return { id: String(minted.id), token: String(minted.token) };
};

const start = async (dataDir: string): Promise<number> => {
  const port = await freePort();
  const controller = new AbortController();
  const running = invoke("serve.start", { dataDir, port }, controller.signal);
  cleanups.push(async () => {
    controller.abort();
    await running;
  });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const healthy = await fetch(`http://127.0.0.1:${port}/healthz`).then(
      (response) => response.ok,
      () => false,
    );
    if (healthy) return port;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Serve did not start");
};

const ask = (port: number, project: string, route: string, token: string) =>
  new Promise<{ status: number; body: string; headers: object }>(
    (resolve, reject) => {
      const upgrade = route === "sync";
      const request = httpRequest(
        `http://127.0.0.1:${port}/p/${project}/${route}`,
        {
          method: upgrade ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${token}`,
            ...(upgrade
              ? {
                  connection: "upgrade",
                  upgrade: "websocket",
                  "sec-websocket-version": "13",
                  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
                }
              : {}),
          },
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () => {
            const { date: _date, ...headers } = response.headers;
            resolve({ status: response.statusCode ?? 0, body, headers });
          });
        },
      );
      request.on("upgrade", (response, socket) => {
        socket.destroy();
        resolve({ status: response.statusCode ?? 0, body: "", headers: {} });
      });
      request.on("error", reject);
      request.end(
        upgrade
          ? undefined
          : JSON.stringify({
              requestId: crypto.randomUUID(),
              op: "issue.create",
              input: { title: "Token first" },
              context: { actor: { kind: "agent", id: "agent-1" } },
            }),
      );
    },
  );

const contents = (dataDir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dataDir)
      .sort()
      .map((name) => [
        name,
        name.endsWith("-shm")
          ? "shared memory"
          : readFileSync(join(dataDir, name)).toString("base64"),
      ]),
  );

const edit = <T>(
  dataDir: string,
  project: string,
  body: (db: DatabaseSync) => T,
): T => {
  const db = new DatabaseSync(join(dataDir, `${project}.sqlite`));
  try {
    return body(db);
  } finally {
    db.close();
  }
};

const captureLog = (): (() => string) => {
  const spy = spyOn(console, "error").mockImplementation(() => undefined);
  cleanups.push(() => spy.mockRestore());
  return () => spy.mock.calls.flat().map(String).join("\n");
};

test("a refused token leaves the data folder unchanged on never-opened and empty projects", async () => {
  const { dataDir } = await dataFolder("fresh", "hollow");
  writeFileSync(join(dataDir, "hollow.sqlite"), "");
  const log = captureLog();
  const port = await start(dataDir);
  const before = contents(dataDir);
  for (const route of ROUTES) {
    const missing = await ask(port, "ghost", route, WRONG);
    expect(missing.status).toBe(401);
    expect(await ask(port, "fresh", route, WRONG)).toEqual(missing);
    expect(await ask(port, "hollow", route, WRONG)).toEqual(missing);
  }
  expect(contents(dataDir)).toEqual(before);
  expect(log()).toBe("");
}, 60_000);

test("wrong, revoked and other-project tokens change nothing in an old database, then its own token prepares it", async () => {
  const { dataDir } = await dataFolder("proj", "other");
  const good = await mint(dataDir, "proj");
  const revoked = await mint(dataDir, "proj");
  const other = await mint(dataDir, "other");
  await invoke("serve.device-revoke", {
    dataDir,
    project: "proj",
    id: revoked.id,
  });
  edit(dataDir, "proj", (db) => {
    db.exec(
      "ALTER TABLE cloud_v3_tokens DROP COLUMN approver; DROP TABLE forge_serve_kv; PRAGMA journal_mode=DELETE",
    );
  });
  const port = await start(dataDir);
  const before = contents(dataDir);
  for (const route of ROUTES) {
    const missing = await ask(port, "ghost", route, WRONG);
    for (const token of [WRONG, other.token])
      expect(await ask(port, "proj", route, token)).toEqual(missing);
    expect((await ask(port, "proj", route, revoked.token)).status).toBe(401);
  }
  expect(contents(dataDir)).toEqual(before);
  const accepted = await Promise.all([
    ask(port, "proj", "command", good.token),
    ask(port, "proj", "command", good.token),
  ]);
  expect(accepted.map(({ status }) => status)).toEqual([200, 200]);
  expect(
    edit(
      dataDir,
      "proj",
      (db) => db.prepare("PRAGMA journal_mode").get()?.journal_mode,
    ),
  ).toBe("wal");
  expect((await ask(port, "proj", "sync", good.token)).status).toBe(101);
}, 60_000);

test("a refused token adds no table after an admin opened the project", async () => {
  const { dataDir, admin } = await dataFolder("proj");
  const port = await start(dataDir);
  const opened = await fetch(`http://127.0.0.1:${port}/p/proj/hold`, {
    headers: { authorization: `Bearer ${admin}` },
  });
  expect(opened.status).toBe(409);
  const tables = () =>
    edit(dataDir, "proj", (db) =>
      db.prepare("SELECT name FROM sqlite_schema ORDER BY name").all(),
    );
  expect(tables()).toEqual([]);
  for (const route of ROUTES)
    expect((await ask(port, "proj", route, WRONG)).status).toBe(401);
  expect(tables()).toEqual([]);
}, 60_000);

test("a token whose approver is not a member is refused without a write, and an old member row is accepted", async () => {
  const { dataDir, admin } = await dataFolder("proj");
  const setup = await start(dataDir);
  const minted = await fetch(`http://127.0.0.1:${setup}/p/proj/devices`, {
    method: "POST",
    headers: { authorization: `Bearer ${admin}` },
    body: JSON.stringify({
      device: "laptop",
      session: "s1",
      agent: null,
      harness: null,
      ttlMs: 3_600_000,
      approver: "a".repeat(64),
    }),
  });
  expect(minted.status).toBe(200);
  const { value } = (await minted.json()) as { value: { token: string } };
  await cleanups.pop()!();
  edit(dataDir, "proj", (db) => {
    db.exec("DROP TABLE forge_serve_kv; PRAGMA journal_mode=DELETE");
  });
  const port = await start(dataDir);
  const before = contents(dataDir);
  expect((await ask(port, "proj", "command", value.token)).status).toBe(403);
  expect(contents(dataDir)).toEqual(before);
  edit(dataDir, "proj", (db) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS domain_cloud_members (project TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL, approver TEXT NOT NULL, role TEXT NOT NULL, invite_hash TEXT NOT NULL, added_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY (project, issuer, subject)); INSERT INTO domain_cloud_members VALUES ('proj', 'issuer', 'subject', '${"a".repeat(64)}', 'tester', 'hash', 1, NULL)`,
    );
  });
  expect((await ask(port, "proj", "command", value.token)).status).toBe(200);
}, 60_000);

test("a project saved by a newer Forge is refused without a write, and only a valid token learns why", async () => {
  const { dataDir } = await dataFolder("proj");
  const { token } = await mint(dataDir, "proj");
  edit(dataDir, "proj", (db) => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS domain_cloud_pragma (name TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT OR REPLACE INTO domain_cloud_pragma VALUES ('min_reader_version', 999); DROP TABLE forge_serve_kv; PRAGMA journal_mode=DELETE",
    );
  });
  const port = await start(dataDir);
  const before = contents(dataDir);
  for (const route of ROUTES.filter((name) => name !== ADMIN_ONLY)) {
    expect((await ask(port, "proj", route, token)).status).toBe(503);
    expect(await ask(port, "proj", route, WRONG)).toEqual(
      await ask(port, "ghost", route, WRONG),
    );
  }
  expect(contents(dataDir)).toEqual(before);
}, 60_000);

test("a broken project answers exactly like a missing one and logs only the error code", async () => {
  const { dataDir, admin } = await dataFolder("brokenproj", "damaged");
  const token = (await mint(dataDir, "brokenproj")).token;
  const damaged = await mint(dataDir, "damaged");
  writeFileSync(
    join(dataDir, "brokenproj.sqlite"),
    "not a database".repeat(99),
  );
  edit(dataDir, "damaged", (db) => {
    db.exec("UPDATE cloud_v3_tokens SET hash='short'");
  });
  const log = captureLog();
  const port = await start(dataDir);
  for (const route of ROUTES)
    for (const [project, presented] of [
      ["brokenproj", token],
      ["brokenproj", WRONG],
      ["damaged", damaged.token],
    ] as const)
      expect(await ask(port, project, route, presented)).toEqual(
        await ask(port, "ghost", route, presented),
      );
  const lines = log().split("\n");
  expect(lines).toHaveLength(
    ROUTES.filter((route) => route !== ADMIN_ONLY).length * 3,
  );
  for (const line of lines) {
    const entry = JSON.parse(line) as Record<string, unknown>;
    expect(entry.event).toBe("serve.project_storage_failed");
    expect(entry.errorCode).toMatch(
      /^(SQLITE_NOTADB|SQLITE_CANTOPEN|ERR_SQLITE_ERROR|UNAVAILABLE)$/,
    );
    for (const secret of ["brokenproj", "damaged", "fct_", ".sqlite", "data"])
      expect(line).not.toContain(secret);
  }
  expect((await ask(port, "brokenproj", ADMIN_ONLY, admin)).status).toBe(500);
}, 60_000);
