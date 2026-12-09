import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { createWorker } from "../../cloud/src/worker.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import { digestBytes } from "../../src/core/config/pointer.ts";
import {
  fakeSyncSocket,
  type FakeSyncSocket,
  guardFixture,
  portableUpload,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const ttlMs = 3_600_000;
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const actor = { kind: "agent", id: "fixture" };
const session = { id: "fixture" };
const leaseContext = { actor, session, leaseGeneration: 1 };

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Issued = { id: string; token: string; expiresAt: string };

async function ready() {
  const f = guardFixture(env);
  expect((await f.send("test-v3", {})).status).toBe(200);
  const reply = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs,
  });
  expect(reply.status).toBe(200);
  return { f, issued: (reply.body as { value: Issued }).value };
}

const upgradeHeaders = (
  token?: string,
  headers: Record<string, string> = {},
) => ({
  ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  upgrade: "websocket",
  ...headers,
});

function connect(f: Fixture, token?: string, headers?: Record<string, string>) {
  return f.fetch(f.request("sync", undefined, upgradeHeaders(token, headers)));
}

function accepted(f: Fixture): FakeSyncSocket {
  const socket = f.socketHub.open().at(-1) as FakeSyncSocket | undefined;
  expect(socket).toBeDefined();
  return socket!;
}

async function acceptedSocket(f: Fixture, issued: Issued) {
  const response = await connect(f, issued.token);
  expect(response.status).toBe(101);
  return accepted(f);
}

type Attachment = {
  tokenId: string;
  expiresAt: number;
  epoch: string;
  helloed: boolean;
};

const attachment = (socket: FakeSyncSocket) =>
  socket.deserializeAttachment() as Attachment;

const changed = (socket: FakeSyncSocket) =>
  socket.sent
    .map(
      (text) =>
        JSON.parse(text) as { type?: string; issues?: string[]; head?: number },
    )
    .filter((frame) => frame.type === "changed");

const command = (f: Fixture, issued: Issued, body: object) =>
  f.send("command", body, { authorization: `Bearer ${issued.token}` });

const create = {
  op: "issue.create",
  requestId: "create",
  input: { title: "Before" },
  context: { actor },
};
const claim = {
  op: "issue.claim",
  requestId: "claim",
  input: { id: "forge-1", ttlSeconds: 60 },
  context: { actor, session },
};
const update = {
  op: "issue.update",
  requestId: "update",
  input: { id: "forge-1", expectRevision: 1, title: "After" },
  context: leaseContext,
};
const comment = {
  op: "issue.comment",
  requestId: "comment",
  input: { id: "forge-1", body: "A note" },
  context: { actor },
};
const close = {
  op: "issue.close",
  requestId: "close",
  input: { id: "forge-1", withoutReceipt: "manual" },
  context: leaseContext,
};
const release = {
  op: "issue.release",
  requestId: "release",
  input: { id: "forge-1" },
  context: leaseContext,
};

test("sync refuses missing, malformed and foreign tokens before a socket exists", async () => {
  const { f, issued } = await ready();
  const malformed = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
  const cases: [string, string | undefined, Record<string, string>, number][] =
    [
      ["missing", undefined, {}, 401],
      ["malformed", "not-a-token", {}, 403],
      ["foreign-v2", malformed, {}, 401],
      ["origin", issued.token, { origin: "https://fixture.example" }, 403],
      ["owner", issued.token, { "X-Forge-Owner": "owner" }, 403],
      [
        "owner-expiry",
        issued.token,
        { "X-Forge-Owner-Expires": String(time + ttlMs) },
        403,
      ],
    ];
  for (const [label, token, headers, status] of cases) {
    const response = await connect(f, token, headers);
    expect(response.status, label).toBe(status);
    expect(
      (response as { webSocket?: unknown }).webSocket,
      label,
    ).toBeUndefined();
  }
  expect(f.socketHub.open()).toEqual([]);
});

test("sync refuses a query string, a non-GET method and a missing upgrade header", async () => {
  const { f, issued } = await ready();
  const query = await f.fetch(
    new Request("https://fixture.example/p/a/sync?x=1", {
      headers: upgradeHeaders(issued.token),
    }),
  );
  expect(query.status).toBe(400);
  const posted = await f.fetch(
    new Request("https://fixture.example/p/a/sync", {
      method: "POST",
      headers: upgradeHeaders(issued.token),
    }),
  );
  expect(posted.status).toBe(405);
  const plain = await f.fetch(
    f.request("sync", undefined, { authorization: `Bearer ${issued.token}` }),
  );
  expect(plain.status).toBe(400);
  expect(f.socketHub.open()).toEqual([]);
});

test("sync refuses an unselected project or a project without a v3 root", async () => {
  const { f, issued } = await ready();
  f.restart(false);
  expect((await connect(f, issued.token)).status).toBe(409);
  f.restart(true);
  const empty = guardFixture(env);
  expect((await connect(empty, issued.token)).status).toBe(409);
  expect(f.socketHub.open()).toEqual([]);
  expect(empty.socketHub.open()).toEqual([]);
});

test("the worker refuses a sync token for another admitted project without creating an object", async () => {
  let resolved = 0;
  const worker = createWorker();
  const response = await worker.fetch(
    new Request("https://fixture.example/p/b/sync", {
      headers: upgradeHeaders(`fct_${"0".repeat(16)}.${"A".repeat(43)}`),
    }),
    {
      FORGE_CLOUD_PROJECT: "a",
      PROJECTS: {
        idFromName: (name: string) => {
          resolved++;
          return name;
        },
        get: () => {
          throw new Error("must not resolve");
        },
      },
    },
  );
  expect(response.status).toBe(403);
  expect(resolved).toBe(0);
});

test("sync accepts one tagged socket without labels or secrets in its attachment", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect(socket.tags).toEqual([`token:${issued.id}`]);
  expect(f.autoResponses).toContainEqual(["ping", "pong"]);
  const state = attachment(socket);
  expect(state.tokenId).toBe(issued.id);
  expect(state.expiresAt).toBe(Date.parse(issued.expiresAt));
  expect(state.helloed).toBe(false);
  expect(state.epoch).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(Object.keys(state).sort()).toEqual([
    "epoch",
    "expiresAt",
    "helloed",
    "tokenId",
  ]);
  expect(JSON.stringify(state)).not.toContain("laptop");
  expect(JSON.stringify(state)).not.toContain(issued.token.slice(5));
});

test("sync pushes changed issue ids for create claim update comment close and release", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  for (const body of [create, claim, update, comment, close, release]) {
    expect((await command(f, issued, body)).status).toBe(200);
    const frames = changed(socket);
    expect(frames.at(-1)).toMatchObject({ issues: ["forge-1"] });
  }
  expect(changed(socket)).toHaveLength(6);
  const heads = changed(socket).map((frame) => frame.head);
  expect(heads).toEqual([...heads].sort((a, b) => (a ?? 0) - (b ?? 0)));
});

test("sync pushes nothing for a refusal frame", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  const count = changed(socket).length;
  expect(
    (
      await command(f, issued, {
        ...update,
        requestId: "missing",
        input: { ...update.input, id: "forge-9" },
      })
    ).status,
  ).toBe(404);
  expect(changed(socket)).toHaveLength(count);
});

test("sync closes a revoked token socket on the id revoke path", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect((await f.send("revoke", { id: issued.id })).status).toBe(200);
  expect(socket.closes.at(-1)).toMatchObject({ code: 4401 });
});

test("sync closes revoked token sockets on the approver revoke path", async () => {
  const { f, issued } = await ready();
  const approver = "a".repeat(64);
  const other = (await issueV3Token(
    writableStore(f.storage),
    f.seal(),
    { device: "tablet", session: "fixture", agent: null, harness: null, ttlMs },
    Date.now(),
    approver,
  )) as unknown as Issued;
  const socket = await acceptedSocket(f, other);
  expect((await f.send("revoke", { approver })).status).toBe(200);
  expect(socket.closes.at(-1)).toMatchObject({ code: 4401 });
});

test("sync closes an expired token at the next push", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  const liveReply = await f.send("devices", {
    device: "tablet",
    session: "fixture",
    ttlMs: 2 * ttlMs,
  });
  expect(liveReply.status).toBe(200);
  const live = (liveReply.body as { value: Issued }).value;
  setSystemTime(time + ttlMs);
  expect((await command(f, live, create)).status).toBe(200);
  expect(socket.closes.at(-1)).toMatchObject({ code: 4403 });
  expect(changed(socket)).toEqual([]);
});

test("sync closes the older socket when a token connects again", async () => {
  const { f, issued } = await ready();
  const first = await acceptedSocket(f, issued);
  const second = await acceptedSocket(f, issued);
  expect(first.closes.at(-1)).toMatchObject({ code: 4409 });
  expect(second.closes).toEqual([]);
});

test("sync counts only open sockets toward the 64 socket cap", async () => {
  const { f, issued } = await ready();
  await acceptedSocket(f, issued);
  for (let index = 0; index < 63; index++)
    f.socketHub.accept(fakeSyncSocket(), [`token:fake-${index}`]);
  expect(
    f.socketHub.open().filter((socket) => socket.readyState === 1),
  ).toHaveLength(64);
  for (const socket of f.socketHub.open().slice(1, 11)) socket.readyState = 2;
  expect(f.socketHub.open()).toHaveLength(64);
  expect((await connect(f, issued.token)).status).toBe(101);
  for (let index = 0; index < 10; index++)
    f.socketHub.accept(fakeSyncSocket(), [`token:extra-${index}`]);
  expect(
    f.socketHub.open().filter((socket) => socket.readyState === 1),
  ).toHaveLength(64);
  expect((await connect(f, issued.token)).status).toBe(429);
});

test("sync closes bad oversize repeated and post-hello non-ping frames with 4400", async () => {
  const { f, issued } = await ready();
  const oversized = await acceptedSocket(f, issued);
  f.project().webSocketMessage(
    oversized,
    `{"type":"hello","epoch":"${"x".repeat(4096)}","head":0}`,
  );
  expect(oversized.closes.at(-1)).toMatchObject({ code: 4400 });
  const repeated = await acceptedSocket(f, issued);
  f.project().webSocketMessage(
    repeated,
    JSON.stringify({
      type: "hello",
      epoch: attachment(repeated).epoch,
      head: 0,
    }),
  );
  expect(repeated.closes.at(-1)).toMatchObject({ code: 4400 });
  const other = await acceptedSocket(f, issued);
  f.project().webSocketMessage(
    other,
    JSON.stringify({ type: "hello", epoch: attachment(other).epoch, head: 0 }),
  );
  expect(other.closes.at(-1)).toMatchObject({ code: 4400 });
  const malformed = await acceptedSocket(f, issued);
  f.project().webSocketMessage(malformed, "not-json");
  expect(malformed.closes.at(-1)).toMatchObject({ code: 4400 });
  const pinging = await acceptedSocket(f, issued);
  f.project().webSocketMessage(pinging, "ping");
  expect(pinging.closes).toEqual([]);
});

test("sync closes sockets with 4410 when restore activation finishes", async () => {
  const target = guardFixture(env);
  const pages = [
    { id: "directory:0", body: "[]" },
    { id: "snapshot:0", body: "" },
    { id: "transcript:0", body: "[]" },
  ];
  const upload = portableUpload(target, {
    pages,
    head: 0,
    eventWatermark: 0,
    recordFloor: 0,
    publicDigest: digestBytes("[]"),
    source: "sync-restore-fixture",
  });
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  const reply = await target.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs,
  });
  expect(reply.status).toBe(200);
  const issued = (reply.body as { value: Issued }).value;
  const socket = await acceptedSocket(target, issued);
  for (const page of [0, 1, 2]) expect((await upload(page)).status).toBe(200);
  expect(socket.closes.at(-1)).toMatchObject({ code: 4410 });
});

test("sync closes sockets with 4410 on the next request after deselection", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  f.restart(false);
  await f.fetch(f.request("status"));
  expect(socket.closes.at(-1)).toMatchObject({ code: 4410 });
});
