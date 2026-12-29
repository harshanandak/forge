import { timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, test } from "bun:test";
import { Project } from "../../cloud/src/project.ts";
import {
  checkStoredFormat,
  formatStampedStorage,
  MIN_READER_RECORD,
  STORAGE_READER_VERSION,
  WORKER_FORMAT_VERSION,
} from "../../cloud/src/format-guard.ts";
import { PRAGMA_TABLE } from "../../cloud/src/store.ts";
import {
  fakeSyncSocket,
  guardFixture,
  noWrites,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
};

const create = {
  op: "issue.create",
  requestId: "claim-1",
  input: { title: "Before" },
  context: { actor: { kind: "agent", id: "fixture" } },
};

const markerOf = (f: ReturnType<typeof guardFixture>) =>
  f.db
    .query<{ value: unknown }, [string]>(
      `SELECT value FROM ${PRAGMA_TABLE} WHERE name=?`,
    )
    .get(MIN_READER_RECORD)?.value;

const raiseMarker = (
  f: ReturnType<typeof guardFixture>,
  value: number | string,
) =>
  f.db.run(`UPDATE ${PRAGMA_TABLE} SET value=? WHERE name=?`, [
    value,
    MIN_READER_RECORD,
  ]);

const ready = async () => {
  const f = guardFixture(env);
  expect((await f.send("test-v3", {})).status).toBe(200);
  const reply = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(reply.status).toBe(200);
  const issued = (reply.body as { value: { token: string } }).value;
  const command = (body: unknown) =>
    f.send("command", body, { authorization: `Bearer ${issued.token}` });
  const connect = () =>
    f.fetch(
      f.request("sync", undefined, {
        authorization: `Bearer ${issued.token}`,
        upgrade: "websocket",
      }),
    );
  return { f, issued, command, connect };
};

test("the stored format check accepts an unwritten or unmarked store", () => {
  const f = guardFixture(env);
  expect(checkStoredFormat(f.storage)).toEqual({
    ok: true,
    requiredVersion: undefined,
  });
  f.db.run(
    `CREATE TABLE ${PRAGMA_TABLE} (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
  );
  expect(checkStoredFormat(f.storage)).toEqual({
    ok: true,
    requiredVersion: undefined,
  });
});

test("the stored format check accepts covered markers and refuses newer or malformed ones", () => {
  const f = guardFixture(env);
  f.db.run(
    `CREATE TABLE ${PRAGMA_TABLE} (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
  );
  f.db.run(`INSERT INTO ${PRAGMA_TABLE} VALUES (?, ?)`, [
    MIN_READER_RECORD,
    WORKER_FORMAT_VERSION,
  ]);
  expect(checkStoredFormat(f.storage)).toEqual({
    ok: true,
    requiredVersion: WORKER_FORMAT_VERSION,
  });
  expect(checkStoredFormat(f.storage, WORKER_FORMAT_VERSION - 1)).toMatchObject(
    { ok: false, reason: "binary_too_old" },
  );
  raiseMarker(f, STORAGE_READER_VERSION + 1);
  expect(checkStoredFormat(f.storage)).toMatchObject({
    ok: false,
    reason: "binary_too_old",
  });
  expect(
    checkStoredFormat(f.storage, STORAGE_READER_VERSION + 1),
  ).toMatchObject({ ok: true, requiredVersion: STORAGE_READER_VERSION + 1 });
  for (const bad of ["junk", 2.5, 0, -1, 1_000_000_000]) {
    raiseMarker(f, bad);
    expect(checkStoredFormat(f.storage), String(bad)).toMatchObject({
      ok: false,
      reason: "invalid_marker",
    });
  }
});

test("a read on a project that was never written allocates no storage", async () => {
  const f = guardFixture(env);
  const observed = f.observeEffects();
  expect((await f.send("status")).status).toBe(200);
  expect(observed()).toEqual(noWrites);
  expect(f.db.query("SELECT name FROM sqlite_schema").all()).toEqual([]);
  expect([...f.values]).toEqual([]);
});

test("the first write stamps the running format version and writes keep answering at an equal version", async () => {
  const f = guardFixture(env);
  const observed = f.observeEffects();
  expect((await f.send("test-v3", {})).status).toBe(200);
  expect(markerOf(f)).toBe(WORKER_FORMAT_VERSION);
  expect((await f.send("status")).status).toBe(200);
  expect(markerOf(f)).toBe(WORKER_FORMAT_VERSION);
  const effects = observed();
  expect(effects.sqlAndKvIntact).toBe(false);
  f.restart();
  expect((await f.send("status")).status).toBe(200);
});

test("a warm project refuses every entry once a newer worker raised the stored marker", async () => {
  const { f, command, connect } = await ready();
  expect(markerOf(f)).toBe(WORKER_FORMAT_VERSION);
  const first = await command(create);
  expect(first.status).toBe(200);
  const replay = await command(create);
  expect(replay.status).toBe(200);
  expect(replay.body).toEqual(first.body);
  expect((await connect()).status).toBe(101);
  const socket = f.socketHub.open().at(-1)!;
  raiseMarker(f, STORAGE_READER_VERSION + 1);
  const observed = f.observeEffects();
  const refusedReplay = await command(create);
  expect(refusedReplay.status).toBe(503);
  expect(refusedReplay.body).toEqual({
    ok: false,
    error: {
      code: "UNAVAILABLE",
      message:
        "Cloud Worker binary is older than the project storage format version",
      retry: "safe",
    },
  });
  const refusedWrite = await command({ ...create, requestId: "fresh-write" });
  expect(refusedWrite.status).toBe(503);
  expect((await connect()).status).toBe(503);
  expect(socket.closes).toEqual([]);
  f.project().webSocketMessage(socket, "ping");
  expect(socket.closes).toEqual([
    { code: 4411, reason: "storage format too new" },
  ]);
  await f.alarm();
  expect(observed()).toEqual(noWrites);
});

test("a binary older than the stored marker refuses requests, sockets and alarms", async () => {
  const { f } = await ready();
  const older = new Project(
    { ...f.context, formatVersion: WORKER_FORMAT_VERSION - 1 },
    f.env,
  );
  const response = await older.fetch(f.request("status"));
  expect(response.status).toBe(503);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE", retry: "safe" },
  });
  const socket = fakeSyncSocket();
  older.webSocketMessage(socket, "ping");
  expect(socket.closes).toEqual([
    { code: 4411, reason: "storage format too new" },
  ]);
  const observed = f.observeEffects();
  await older.alarm();
  expect(observed()).toEqual(noWrites);
});

test("a malformed stored marker refuses requests while leaving storage untouched", async () => {
  const { f, command } = await ready();
  raiseMarker(f, "junk");
  const observed = f.observeEffects();
  const response = await command(create);
  expect(response.status).toBe(503);
  expect(observed()).toEqual(noWrites);
});

test("a rolled back first write leaves the next write to stamp the marker", () => {
  const f = guardFixture(env);
  const storage = formatStampedStorage(f.storage);
  expect(() =>
    storage.transactionSync(() => {
      storage.sql.exec("CREATE TABLE sample (id INTEGER)");
      throw new Error("abort");
    }),
  ).toThrow("abort");
  expect(f.db.query("SELECT name FROM sqlite_schema").all()).toEqual([]);
  storage.sql.exec("CREATE TABLE sample (id INTEGER)");
  expect(markerOf(f)).toBe(WORKER_FORMAT_VERSION);
});

test("a write that starts with a common table expression stamps the marker and a read does not", () => {
  const f = guardFixture(env);
  f.db.run("CREATE TABLE sample (id INTEGER)");
  const storage = formatStampedStorage(f.storage);
  storage.sql.exec("WITH rows AS (SELECT 1 AS id) SELECT id FROM rows");
  storage.sql.exec(
    "WITH rows AS (SELECT 'it''s update' AS \"delete\") SELECT * FROM rows -- insert\n/* replace into */",
  );
  expect(checkStoredFormat(f.storage)).toEqual({
    ok: true,
    requiredVersion: undefined,
  });
  storage.sql.exec(
    "WITH rows AS (SELECT 1 AS id) INSERT INTO sample SELECT id FROM rows",
  );
  expect(markerOf(f)).toBe(WORKER_FORMAT_VERSION);
});

test("a storage limit hit while reading the marker is named in each route's own reply shape", async () => {
  const f = guardFixture(env);
  for (const [message, error] of [
    [
      "Exceeded allowed rows read in Durable Objects free tier.",
      {
        code: "QUOTA_EXHAUSTED",
        message: "Durable Object daily quota exhausted; retry after 00:00 UTC",
        retry: "safe",
      },
    ],
    [
      "database or disk is full: SQLITE_FULL",
      {
        code: "STORAGE_LIMIT_EXCEEDED",
        message: "Project storage limit exceeded",
        retry: "never",
      },
    ],
  ] as const) {
    f.storage.sql.exec = () => {
      throw new Error(message);
    };
    for (const [route, body] of [
      ["status", undefined],
      ["dump", undefined],
      ["devices", { device: "laptop", ttlMs: 60_000 }],
      ["restore", {}],
    ] as const) {
      const reply = await f.send(route, body);
      expect(reply.status).toBe(503);
      expect(reply.body).toEqual({ ok: false, error });
    }
    for (const route of ["state/read", "command"])
      expect(await f.send(route, create)).toMatchObject({
        status: 503,
        body: { ok: false, status: "FAIL", warnings: [], error },
      });
  }
});

test("serve refuses unsupported storage before reading history", async () => {
  const { createV3Host } = await import("../../cloud/src/serve-bridge.ts");
  const { writableStore } = await import("../../cloud/src/store.ts");
  const { f } = await ready();
  raiseMarker(f, STORAGE_READER_VERSION + 1);
  const host = createV3Host();
  expect(() =>
    host.sync.info(writableStore(f.storage), String(f.env.V3_SEAL_KEY)),
  ).toThrow(
    "Cloud Worker binary is older than the project storage format version",
  );
});
