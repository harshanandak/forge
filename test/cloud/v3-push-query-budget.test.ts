import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { writableStore } from "../../cloud/src/store.ts";
import { authenticV3Tokens } from "../../cloud/src/v3-tokens.ts";
import { guardFixture } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const ttlMs = 3_600_000;
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  DIRECTORY: {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: () =>
        Promise.resolve(Response.json({ ok: true, value: { active: true } })),
    }),
  },
};
const actor = { kind: "agent", id: "fixture" };

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Issued = { id: string; token: string; expiresAt: string };
type Fixture = ReturnType<typeof guardFixture>;
type PushFrame = { epoch?: string; head?: number; issues?: string[] };

const parseFrame = (text: string): PushFrame => JSON.parse(text) as PushFrame;

async function issueDevice(f: Fixture, device: string): Promise<Issued> {
  const reply = await f.send("devices", {
    device,
    session: "fixture",
    ttlMs,
  });
  expect(reply.status).toBe(200);
  return (reply.body as { value: Issued }).value;
}

async function connectSocket(f: Fixture, issued: Issued) {
  const response = await f.fetch(
    f.request("sync", undefined, {
      authorization: `Bearer ${issued.token}`,
      upgrade: "websocket",
    }),
  );
  expect(response.status).toBe(101);
  const socket = f.socketHub.open().at(-1);
  expect(socket).toBeDefined();
  return socket!;
}

test("push across 8 sockets uses cached attachments and one batched token query", async () => {
  const f = guardFixture(env);
  expect((await f.send("test-v3", {})).status).toBe(200);
  const sockets = [];
  const tokens: Issued[] = [];
  for (let index = 0; index < 8; index++) {
    const issued = await issueDevice(f, `device-${index}`);
    tokens.push(issued);
    sockets.push(await connectSocket(f, issued));
  }

  let deserializeCalls = 0;
  for (const socket of sockets) {
    const original = socket.deserializeAttachment.bind(socket);
    socket.deserializeAttachment = () => {
      deserializeCalls++;
      return original();
    };
  }

  const tokenQueries: string[] = [];
  const runSql = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    if (
      statement.includes("FROM cloud_v3_tokens") &&
      statement.includes("WHERE id IN")
    )
      tokenQueries.push(statement);
    return runSql(statement, ...bindings);
  };

  const reply = await f.send(
    "command",
    {
      op: "issue.create",
      requestId: "batch-push-create",
      input: { title: "Batched push" },
      context: { actor },
    },
    { authorization: `Bearer ${tokens[0]!.token}` },
  );
  expect(reply.status).toBe(200);
  expect(deserializeCalls).toBe(0);
  expect(tokenQueries).toHaveLength(1);
  for (const socket of sockets) {
    expect(socket.sent).toHaveLength(1);
    expect(parseFrame(socket.sent[0]!).issues).toEqual(["forge-1"]);
  }

  f.project().webSocketMessage(sockets[0]!, "ping");
  expect(sockets[0]!.sent.at(-1)).toBe("pong");
  expect(deserializeCalls).toBe(0);

  const frame = parseFrame(sockets[0]!.sent[0]!);
  f.project().webSocketMessage(
    sockets[0]!,
    JSON.stringify({ type: "hello", epoch: frame.epoch, head: frame.head }),
  );
  expect(deserializeCalls).toBe(0);
  expect(
    (sockets[0]!.deserializeAttachment() as { helloed: boolean }).helloed,
  ).toBe(true);
}, 30_000);

test("batched push isolates revoked and corrupt token rows from healthy sockets", async () => {
  const f = guardFixture(env);
  expect((await f.send("test-v3", {})).status).toBe(200);
  const healthyToken = await issueDevice(f, "healthy");
  const revokedToken = await issueDevice(f, "revoked");
  const corruptToken = await issueDevice(f, "corrupt");
  const healthy = await connectSocket(f, healthyToken);
  const revoked = await connectSocket(f, revokedToken);
  const corrupt = await connectSocket(f, corruptToken);

  expect((await f.send("revoke", { id: revokedToken.id })).status).toBe(200);
  revoked.readyState = 1;
  revoked.closes.length = 0;

  f.db.run("UPDATE cloud_v3_tokens SET mac = ? WHERE id = ?", [
    `sha256:${"0".repeat(64)}`,
    corruptToken.id,
  ]);

  const reply = await f.send(
    "command",
    {
      op: "issue.create",
      requestId: "isolated-push-create",
      input: { title: "Isolated push" },
      context: { actor },
    },
    { authorization: `Bearer ${healthyToken.token}` },
  );
  expect(reply.status).toBe(200);
  expect(healthy.sent).toHaveLength(1);
  expect(parseFrame(healthy.sent[0]!).issues).toEqual(["forge-1"]);
  expect(revoked.sent).toEqual([]);
  expect(revoked.closes.at(-1)?.code).toBe(4401);
  expect(corrupt.sent).toEqual([]);
  expect(corrupt.closes.at(-1)?.code).toBe(4400);
}, 30_000);

test("push with no open sockets skips batched token queries", async () => {
  const f = guardFixture(env);
  expect((await f.send("test-v3", {})).status).toBe(200);
  const issued = await issueDevice(f, "quiet");

  let batchQueries = 0;
  const runSql = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    if (statement.includes("WHERE id IN")) batchQueries++;
    return runSql(statement, ...bindings);
  };

  const reply = await f.send(
    "command",
    {
      op: "issue.create",
      requestId: "quiet-push-create",
      input: { title: "Quiet push" },
      context: { actor },
    },
    { authorization: `Bearer ${issued.token}` },
  );
  expect(reply.status).toBe(200);
  expect(batchQueries).toBe(0);
}, 30_000);

test("authenticV3Tokens chunks lookups past 64 ids to stay within DO bind limits", async () => {
  const f = guardFixture(env);
  expect((await f.send("test-v3", {})).status).toBe(200);
  const issued = await issueDevice(f, "chunk-target");
  const ids = [
    issued.id,
    ...Array.from({ length: 69 }, (_, i) => i.toString(16).padStart(16, "f")),
  ];

  const bindCounts: number[] = [];
  const runSql = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    if (statement.includes("WHERE id IN")) bindCounts.push(bindings.length);
    return runSql(statement, ...bindings);
  };

  const result = authenticV3Tokens(writableStore(f.storage), f.seal(), ids);
  expect(bindCounts).toEqual([64, 6]);
  const found = result.get(issued.id);
  expect(found).toBeDefined();
  expect(found).not.toBe("corrupt");
  expect(result.size).toBe(1);
}, 30_000);
