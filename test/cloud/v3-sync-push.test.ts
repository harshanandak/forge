import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { createDeviceLogin } from "../../cloud/src/auth/device-login.ts";
import {
  importLoginKey,
  loginStore,
} from "../../cloud/src/auth/project-login.ts";
import { createWorker } from "../../cloud/src/worker.ts";
import { Project, syncCommitIssues } from "../../cloud/src/project.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  issueToken,
  TOKEN_APPROVER_MIGRATION,
  TOKEN_MIGRATION,
} from "../../cloud/src/tokens.ts";
import { SYNC_HISTORY_CAP } from "../../cloud/src/v3-push.ts";
import { leaseV3, readV3Root } from "../../cloud/src/v3-store.ts";
import { type ApprovalFields, signApproval } from "../../cloud/src/v3-seal.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import { digestBytes } from "../../src/core/config/pointer.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";
import {
  fakeSyncSocket,
  type FakeSyncSocket,
  guardFixture,
  portableOf,
  portableUpload,
  probe,
  recovered,
} from "./v3-project.fixture.ts";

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
  const socket = f.socketHub.open().at(-1);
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
        JSON.parse(text) as {
          type?: string;
          epoch?: string;
          issues?: string[];
          head?: number;
        },
    )
    .filter((frame) => frame.type === "changed");

const command = (f: Fixture, issued: Issued, body: object) =>
  f.send("command", body, { authorization: `Bearer ${issued.token}` });

const failureCode = async (response: Response) =>
  ((await response.json()) as { error?: { code?: string } }).error?.code;

const put = (
  events: readonly { key: string; revision: number; value: unknown }[],
) => ({
  operation: "fixture.put",
  time,
  events: [...events],
  changes: events.map(({ key, revision, value }) => ({
    key,
    value: { revision, value },
  })),
});

const ownerHeaders = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + ttlMs),
};

const typed = (f: Fixture, body: object) =>
  f.send(`${probe}/command`, body, ownerHeaders);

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

test("sync gives unauthenticated callers the same refusal across project states", async () => {
  const { f } = await ready();
  const empty = guardFixture(env);
  for (const token of [
    undefined,
    "invalid",
    `fct_${"0".repeat(16)}.${"A".repeat(43)}`,
  ]) {
    f.restart(true);
    const selected = await connect(f, token);
    const code = await failureCode(selected);
    f.restart(false);
    for (const target of [f, empty]) {
      const refusal = await connect(target, token);
      expect(refusal.status).toBe(selected.status);
      expect(await failureCode(refusal)).toBe(code);
    }
  }
});

test("sync maintenance closes idle sockets at expiry", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  await f.alarm();
  expect(socket.closes).toEqual([]);
  setSystemTime(time + ttlMs);
  await f.alarm();
  expect(socket.closes.at(-1)?.code).toBe(4403);
});

test("sync rejects an empty hello from an earlier attachment epoch after restart", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  socket.serializeAttachment({ ...attachment(socket), epoch: "previous" });
  f.restart();
  sayHello(f, socket, "", 0);
  expect(socket.closes.at(-1)?.code).toBe(4410);
  expect(socket.sent).toEqual([]);
});

test("sync refuses an unselected project or a project without a v3 root", async () => {
  const { f, issued } = await ready();
  f.restart(false);
  expect((await connect(f, issued.token)).status).toBe(409);
  f.restart(true);
  const empty = guardFixture(env);
  empty.values.set("provisioned", true);
  const db = writableStore(empty.storage);
  for (const migration of [TOKEN_MIGRATION, TOKEN_APPROVER_MIGRATION])
    for (const statement of migration.statements) db.exec(statement);
  const device = await issueToken(
    db,
    {
      device: "laptop",
      session: "fixture",
      agent: "agent",
      harness: "cli",
      ttlMs,
    },
    time,
  );
  const refusal = await connect(empty, String(device.token));
  expect(refusal.status).toBe(409);
  expect(await failureCode(refusal)).toBe("INPUT_CONFLICT");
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
  expect(f.autoResponses).toEqual([]);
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
  const { f } = await ready();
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

test("sync keeps a valid socket when lease release rolls back the revoke", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect(
    (
      await f.send(
        "claim",
        {
          requestId: "revoke-claim",
          subject: "issue:work-1",
          holder: { actor, session },
          ttlMs: 60_000,
        },
        { authorization: `Bearer ${issued.token}` },
      )
    ).status,
  ).toBe(200);
  await checkpoint(f);
  const tail = f.db
    .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM cloud_v3_commits")
    .get()!.n;
  expect(tail).toBe(0);
  f.restart();
  expect((await f.send(probe)).status).toBe(200);
  const corrupt = f.db.run(
    "UPDATE cloud_v3_pages SET body = zeroblob(length(body)) WHERE id LIKE 'snapshot:%'",
  );
  expect(corrupt.changes).toBeGreaterThan(0);
  const valuePages: string[] = [];
  const runStatement = f.storage.sql.exec.bind(f.storage.sql);
  f.storage.sql.exec = (statement, ...bindings) => {
    const page = bindings[2];
    if (
      statement.includes("substr(CAST(body AS BLOB), ?, ?)") &&
      typeof page === "string"
    )
      valuePages.push(page);
    return runStatement(statement, ...bindings);
  };
  const reply = await f.send("revoke", { id: issued.id });
  expect(reply.status).toBe(503);
  expect(valuePages.some((page) => page.startsWith("snapshot:"))).toBe(true);
  expect(socket.closes).toEqual([]);
  f.project().webSocketMessage(socket, "ping");
  expect(socket.closes).toEqual([]);
});

for (const by of ["id", "approver"])
  test(`sync fails closed when the ${by} revoke fallback cannot read tokens`, async () => {
    const { f, issued } = await ready();
    const socket = await acceptedSocket(f, issued);
    f.db.run("UPDATE cloud_v3_tokens SET mac='broken'");
    const reply = await f.send(
      "revoke",
      by === "id" ? { id: issued.id } : { approver: "a".repeat(64) },
    );
    expect(reply.status).toBe(503);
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
  try {
    for (let index = 0; index < 63; index++)
      f.socketHub.accept(fakeSyncSocket(), [`token:fake-${index}`]);
    await acceptedSocket(f, issued);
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
    const distinctReply = await f.send("devices", {
      device: "distinct",
      session: "fixture",
      ttlMs,
    });
    expect(distinctReply.status).toBe(200);
    const distinct = (distinctReply.body as { value: Issued }).value;
    expect((await connect(f, distinct.token)).status).toBe(429);
  } finally {
    for (const socket of f.socketHub.open()) socket.close();
  }
});

test("sync lets a token reconnect at the cap by replacing its own socket", async () => {
  const { f, issued } = await ready();
  const first = await acceptedSocket(f, issued);
  for (let index = 0; index < 63; index++)
    f.socketHub.accept(fakeSyncSocket(), [`token:fake-${index}`]);
  expect(
    f.socketHub.open().filter((socket) => socket.readyState === 1),
  ).toHaveLength(64);
  const second = await acceptedSocket(f, issued);
  expect(first.closes.at(-1)).toMatchObject({ code: 4409 });
  expect(second.closes).toEqual([]);
  const distinctReply = await f.send("devices", {
    device: "distinct",
    session: "fixture",
    ttlMs,
  });
  expect(distinctReply.status).toBe(200);
  const distinct = (distinctReply.body as { value: Issued }).value;
  expect((await connect(f, distinct.token)).status).toBe(429);
});

const sayHello = (
  f: Fixture,
  socket: FakeSyncSocket,
  epoch: string,
  head: number,
) =>
  f
    .project()
    .webSocketMessage(socket, JSON.stringify({ type: "hello", epoch, head }));

const parsedFrames = (socket: FakeSyncSocket) =>
  socket.sent.map(
    (text) =>
      JSON.parse(text) as {
        type?: string;
        reply?: "hello";
        last?: true;
        epoch?: string;
        issues?: string[];
        head?: number;
      },
  );

for (const kind of ["binary", "text"]) {
  test(`sync accepts a 4096-byte ${kind} hello and refuses 4097 bytes`, async () => {
    const { f, issued } = await ready();
    for (const size of [4096, 4097]) {
      const socket = await acceptedSocket(f, issued);
      try {
        const hello = JSON.stringify({
          type: "hello",
          epoch: attachment(socket).epoch,
          head: 0,
        }).padEnd(size);
        f.project().webSocketMessage(
          socket,
          kind === "binary" ? new TextEncoder().encode(hello).buffer : hello,
        );
        if (size === 4096) {
          expect(socket.closes).toEqual([]);
          expect(parsedFrames(socket)).toMatchObject([{ type: "ok" }]);
        } else {
          expect(socket.closes.at(-1)?.code).toBe(4400);
          expect(socket.sent).toEqual([]);
        }
      } finally {
        socket.close();
      }
    }
  });
}

test("sync closes bad oversize malformed-shape and double hello frames with 4400 while ping stays open", async () => {
  const { f, issued } = await ready();
  const oversized = await acceptedSocket(f, issued);
  f.project().webSocketMessage(
    oversized,
    `{"type":"hello","epoch":"${"x".repeat(4096)}","head":0}`,
  );
  expect(oversized.closes.at(-1)).toMatchObject({ code: 4400 });
  const repeated = await acceptedSocket(f, issued);
  sayHello(f, repeated, attachment(repeated).epoch, 0);
  expect(repeated.closes).toEqual([]);
  expect(attachment(repeated).helloed).toBe(true);
  sayHello(f, repeated, attachment(repeated).epoch, 0);
  expect(repeated.closes.at(-1)).toMatchObject({ code: 4400 });
  const malformed = await acceptedSocket(f, issued);
  f.project().webSocketMessage(malformed, "not-json");
  expect(malformed.closes.at(-1)).toMatchObject({ code: 4400 });
  for (const bad of [
    JSON.stringify({ type: "hello", epoch: "e", head: -1 }),
    JSON.stringify({ type: "hello", epoch: "e", head: 1.5 }),
    JSON.stringify({ type: "hello", epoch: 7, head: 0 }),
    JSON.stringify({ type: "hello", epoch: "e", head: 0, extra: true }),
    JSON.stringify({ type: "changed", epoch: "e", head: 0, issues: [] }),
  ]) {
    const socket = await acceptedSocket(f, issued);
    f.project().webSocketMessage(socket, bad);
    expect(socket.closes.at(-1)).toMatchObject({ code: 4400 });
    expect(socket.sent).toEqual([]);
  }
  const pinging = await acceptedSocket(f, issued);
  f.project().webSocketMessage(pinging, "ping");
  expect(pinging.closes).toEqual([]);
  expect(pinging.sent).toEqual(["pong"]);
});

test("sync hello catch-up returns the missed range and ok at the current head", async () => {
  const { f, issued } = await ready();
  const first = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  const seen = changed(first).at(-1)!;
  const epoch = seen.epoch!;
  const head = seen.head!;
  first.close();
  expect(
    (
      await command(f, issued, {
        ...create,
        requestId: "create-second",
        input: { title: "Second" },
      })
    ).status,
  ).toBe(200);
  const second = await acceptedSocket(f, issued);
  sayHello(f, second, epoch, head);
  expect(second.closes).toEqual([]);
  expect(seen).not.toHaveProperty("reply");
  expect(seen).not.toHaveProperty("last");
  expect(changed(second)[0]).toMatchObject({ reply: "hello", last: true });
  expect(changed(second)).toHaveLength(1);
  expect(changed(second)[0]?.issues).toEqual(["forge-2"]);
  expect(changed(second)[0]?.head).toBeGreaterThan(head);
  const currentHead = changed(second)[0]!.head!;
  const third = await acceptedSocket(f, issued);
  sayHello(f, third, epoch, currentHead);
  expect(parsedFrames(third)).toEqual([
    { type: "ok", epoch, head: currentHead, reply: "hello", last: true },
  ]);
});

test("sync hello with a changed epoch closes 4410 and a future head closes 4400", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  const seen = changed(socket).at(-1)!;
  const wrongEpoch = await acceptedSocket(f, issued);
  sayHello(f, wrongEpoch, `sha256:${"0".repeat(64)}`, seen.head!);
  expect(wrongEpoch.closes.at(-1)).toMatchObject({ code: 4410 });
  expect(wrongEpoch.sent).toEqual([]);
  const future = await acceptedSocket(f, issued);
  sayHello(f, future, seen.epoch!, seen.head! + 5);
  expect(future.closes.at(-1)).toMatchObject({ code: 4400 });
  expect(future.sent).toEqual([]);
});

test("sync hello older than the retained tail after a restart answers resync", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  const seen = changed(socket).at(-1)!;
  f.restart(true);
  const reconnected = await acceptedSocket(f, issued);
  sayHello(f, reconnected, seen.epoch!, 0);
  expect(reconnected.closes).toEqual([]);
  expect(parsedFrames(reconnected)).toEqual([
    {
      type: "resync",
      epoch: seen.epoch!,
      head: seen.head!,
      reply: "hello",
      last: true,
    },
  ]);
});

async function commitIssue(f: Fixture, key: string, revision: number) {
  const result = await f.send(`${probe}/commits`, {
    frames: [
      put([{ key, revision, value: { title: `${key} at ${revision}` } }]),
    ],
  });
  expect(result.status).toBe(200);
  return (result.body as { value: { head: number } }).value.head;
}

test("sync hello resyncs below the eviction floor and catches up at the floor", async () => {
  const { f, issued } = await ready();
  const before = await commitIssue(f, "r1", 1);
  const floor = await commitIssue(f, "r2", 1);
  let head = floor;
  for (let revision = 1; revision <= SYNC_HISTORY_CAP; revision++)
    head = await commitIssue(f, "r3", revision);
  const stale = await acceptedSocket(f, issued);
  const { epoch } = attachment(stale);
  sayHello(f, stale, epoch, before);
  expect(parsedFrames(stale)).toEqual([
    { type: "resync", epoch, head, reply: "hello", last: true },
  ]);
  const retained = await acceptedSocket(f, issued);
  sayHello(f, retained, epoch, floor);
  expect(parsedFrames(retained)).toEqual([
    {
      type: "changed",
      issues: ["forge-3"],
      epoch,
      head,
      reply: "hello",
      last: true,
    },
  ]);
});

test("sync hello catches up distinct issues after each project position", async () => {
  const { f, issued } = await ready();
  const first = await commitIssue(f, "r1", 1);
  const second = await commitIssue(f, "r2", 1);
  await commitIssue(f, "r3", 1);
  const head = await commitIssue(f, "r1", 2);
  for (const [position, issues] of [
    [first, ["forge-1", "forge-2", "forge-3"]],
    [second, ["forge-1", "forge-3"]],
  ] as const) {
    const socket = await acceptedSocket(f, issued);
    const { epoch } = attachment(socket);
    sayHello(f, socket, epoch, position);
    expect(parsedFrames(socket)).toEqual([
      {
        type: "changed",
        issues: [...issues],
        epoch,
        head,
        reply: "hello",
        last: true,
      },
    ]);
  }
});

test("sync rejects an expired hello before sending data", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  setSystemTime(time + ttlMs);
  sayHello(f, socket, "", 0);
  expect(socket.closes.at(-1)?.code).toBe(4403);
  expect(socket.sent).toEqual([]);
});

test("sync rejects a hello on a still-open revoked socket before sending data", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect((await f.send("revoke", { id: issued.id })).status).toBe(200);
  socket.readyState = 1;
  socket.closes.length = 0;
  sayHello(f, socket, "", 0);
  expect(socket.closes.at(-1)?.code).toBe(4401);
  expect(socket.sent).toEqual([]);
});

test("sync oversize hello catch-up answers resync and keeps the socket usable", async () => {
  const { f, issued } = await ready();
  const first = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  const seen = changed(first).at(-1)!;
  first.close();
  for (let offset = 0; offset < 600; offset += 50) {
    const events = Array.from({ length: 50 }, (_unused, index) => ({
      key: `r${offset + index + 2}`,
      revision: 1,
      value: { title: `Seed ${offset + index + 2}` },
    }));
    const seed = await f.send(`${probe}/commits`, { frames: [put(events)] });
    expect(seed.status).toBe(200);
  }
  const second = await acceptedSocket(f, issued);
  sayHello(f, second, seen.epoch!, seen.head!);
  expect(second.closes).toEqual([]);
  const frames = parsedFrames(second);
  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({
    type: "resync",
    reply: "hello",
    last: true,
  });
  expect(frames[0]?.head).toBeGreaterThan(seen.head!);
  for (const text of second.sent)
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(4096);
  f.project().webSocketMessage(second, "ping");
  expect(second.sent.at(-1)).toBe("pong");
});

test("sync rechecks token liveness on every inbound frame after revoke and expiry", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect((await f.send("revoke", { id: issued.id })).status).toBe(200);
  expect(socket.closes.at(-1)).toMatchObject({ code: 4401 });
  socket.closes.length = 0;
  f.project().webSocketMessage(socket, "ping");
  expect(socket.closes).toEqual([{ code: 4401, reason: "token revoked" }]);
  const second = await ready();
  const expiring = await acceptedSocket(second.f, second.issued);
  setSystemTime(time + ttlMs);
  second.f.project().webSocketMessage(expiring, "ping");
  expect(expiring.closes.at(-1)).toMatchObject({ code: 4403 });
});

test("sync closes a hello on a socket without an authenticated attachment", async () => {
  const { f, issued } = await ready();
  void issued;
  const stranger = fakeSyncSocket();
  f.socketHub.accept(stranger, []);
  sayHello(f, stranger, `sha256:${"a".repeat(64)}`, 0);
  expect(stranger.closes.at(-1)).toMatchObject({ code: 4400 });
  expect(stranger.sent).toEqual([]);
  const corrupt = fakeSyncSocket();
  corrupt.serializeAttachment({ tokenId: 7, expiresAt: "soon" });
  f.socketHub.accept(corrupt, []);
  f.project().webSocketMessage(corrupt, "ping");
  expect(corrupt.closes.at(-1)).toMatchObject({ code: 4400 });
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
  try {
    for (const page of [0, 1, 2]) {
      const reply = await upload(page);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ value: { verified: page === 2 } });
      expect(socket.closes.map(({ code }) => code)).toEqual(
        page === 2 ? [4410] : [],
      );
    }
  } finally {
    socket.close();
  }
});

test("sync closes sockets with 4410 on the first alarm after deselection", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  try {
    f.restart(false);
    expect(socket.closes).toEqual([]);
    await f.project().alarm();
    expect(socket.closes.at(-1)?.code).toBe(4410);
  } finally {
    socket.close();
  }
});

test("sync closes sockets with 4410 on the next request after deselection", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  f.restart(false);
  await f.fetch(f.request("status"));
  expect(socket.closes.at(-1)).toMatchObject({ code: 4410 });
});

test("sync refuses a wrong revoked or expired secret before a socket exists", async () => {
  const { f, issued } = await ready();
  const secret = issued.token.split(".")[1]!;
  const wrong = `fct_${issued.id}.${secret[0] === "A" ? "B" : "A"}${secret.slice(1)}`;
  const wrongReply = await connect(f, wrong);
  expect(wrongReply.status).toBe(401);
  expect(await failureCode(wrongReply)).toBe("AUTH_INVALID");

  const revokedReply = await f.send("devices", {
    device: "revoked-laptop",
    session: "fixture",
    ttlMs,
  });
  expect(revokedReply.status).toBe(200);
  const revoked = (revokedReply.body as { value: Issued }).value;
  expect((await f.send("revoke", { id: revoked.id })).status).toBe(200);
  const revokedConnect = await connect(f, revoked.token);
  expect(revokedConnect.status).toBe(401);
  expect(await failureCode(revokedConnect)).toBe("AUTH_REVOKED");

  const expiredReply = await f.send("devices", {
    device: "expired-laptop",
    session: "fixture",
    ttlMs: 1,
  });
  expect(expiredReply.status).toBe(200);
  const expired = (expiredReply.body as { value: Issued }).value;
  setSystemTime(time + 2);
  const expiredConnect = await connect(f, expired.token);
  expect(expiredConnect.status).toBe(401);
  expect(await failureCode(expiredConnect)).toBe("AUTH_EXPIRED");
  expect(f.socketHub.open()).toEqual([]);
});

test("sync pushes one sorted deduplicated issue list for a multi-issue batch", async () => {
  const { f, issued } = await ready();
  const seed = await f.send(`${probe}/commits`, {
    frames: [
      put([
        { key: "r2", revision: 1, value: { title: "Two" } },
        { key: "r10", revision: 1, value: { title: "Ten" } },
      ]),
    ],
  });
  expect(seed.status).toBe(200);
  const socket = await acceptedSocket(f, issued);
  const reply = await f.send(`${probe}/commits`, {
    frames: [
      put([{ key: "r10", revision: 2, value: { title: "Ten again" } }]),
      put([
        { key: "r10", revision: 3, value: { title: "Ten final" } },
        { key: "r2", revision: 2, value: { title: "Two again" } },
      ]),
    ],
  });
  expect(reply.status).toBe(200);
  expect(changed(socket)).toHaveLength(1);
  expect(changed(socket)[0]?.issues).toEqual(["forge-2", "forge-10"]);
});

test("sync push frames carry the exact project epoch digest and committed head", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  const root = JSON.parse(
    f.db
      .query<{ body: string }, []>("SELECT body FROM cloud_v3_root WHERE id=1")
      .get()!.body,
  ) as { incarnation: string; restoreEpoch: string };
  const reply = await f.send(`${probe}/commits`, {
    frames: [put([{ key: "r1", revision: 1, value: { title: "One" } }])],
  });
  expect(reply.status).toBe(200);
  const head = (reply.body as { value: { head: number } }).value.head;
  const frame = changed(socket).at(-1);
  expect(frame?.epoch).toBe(
    digestBytes(`${root.incarnation}:${root.restoreEpoch}`),
  );
  expect(frame?.head).toBe(head);
});

test("sync isolates throwing and corrupt sockets from a later valid socket", async () => {
  const { f, issued } = await ready();
  const throwing = fakeSyncSocket();
  throwing.serializeAttachment({
    tokenId: issued.id,
    expiresAt: time + ttlMs,
    epoch: `sha256:${"0".repeat(64)}`,
    helloed: false,
  });
  throwing.send = () => {
    throw new Error("send failed");
  };
  f.socketHub.accept(throwing, []);
  const missing = fakeSyncSocket();
  f.socketHub.accept(missing, []);
  const corrupt = fakeSyncSocket();
  corrupt.serializeAttachment({ tokenId: 7, expiresAt: "soon" });
  f.socketHub.accept(corrupt, []);
  const valid = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  expect(changed(valid)).toHaveLength(1);
  expect(changed(valid)[0]?.issues).toEqual(["forge-1"]);
  expect(throwing.closes).toEqual([{ code: undefined, reason: undefined }]);
  expect(missing.closes.at(-1)).toMatchObject({ code: 4400 });
  expect(corrupt.closes.at(-1)).toMatchObject({ code: 4400 });
});

test("sync closes a socket whose attachment read throws and still pushes a later valid socket", async () => {
  const { f, issued } = await ready();
  const bad = fakeSyncSocket();
  bad.deserializeAttachment = () => {
    throw new Error("attachment failed");
  };
  f.socketHub.accept(bad, []);
  const valid = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  expect(changed(valid)).toHaveLength(1);
  expect(changed(valid)[0]?.issues).toEqual(["forge-1"]);
  expect(bad.closes.at(-1)).toMatchObject({ code: 4400 });
});

test("sync revoking one token closes only its socket while another token still receives pushes", async () => {
  const { f, issued: first } = await ready();
  const secondReply = await f.send("devices", {
    device: "tablet",
    session: "fixture",
    ttlMs,
  });
  expect(secondReply.status).toBe(200);
  const second = (secondReply.body as { value: Issued }).value;
  const firstSocket = await acceptedSocket(f, first);
  const secondSocket = await acceptedSocket(f, second);
  expect((await f.send("revoke", { id: first.id })).status).toBe(200);
  expect(firstSocket.closes.at(-1)).toMatchObject({ code: 4401 });
  expect(secondSocket.closes).toEqual([]);
  expect((await command(f, second, create)).status).toBe(200);
  expect(changed(firstSocket)).toEqual([]);
  expect(changed(secondSocket).at(-1)?.issues).toEqual(["forge-1"]);
});

const LOGIN_KEY = Buffer.alloc(32, 7).toString("base64url");
const loginEnv = {
  ...env,
  DEVICE_LOGIN_HMAC_KEY: LOGIN_KEY,
  CLERK_ISSUER: "https://clerk.example",
  FORGE_OWNER_SUBJECT: "user_Owner1",
  CLERK_CLIENT_ID: "client",
};
const memberSubject = "user_Member1";

async function approveLogin(f: Fixture, userCode: string, subject: string) {
  const now = Date.now();
  const verified = await testIdentityVerifier(
    new Map([
      [
        "member",
        {
          issuer: loginEnv.CLERK_ISSUER,
          subject,
          audience: loginEnv.CLERK_CLIENT_ID,
          expiresAt: now + ttlMs,
          authenticatedAt: now - 1_000,
        },
      ],
    ]),
  ).verify("member", loginEnv.CLERK_CLIENT_ID, now);
  if (!verified.ok) throw new Error(verified.reason);
  const db = writableStore(f.storage);
  const engine = createDeviceLogin({
    store: loginStore(db),
    project: loginEnv.FORGE_CLOUD_PROJECT,
    incarnation: String(readV3Root(db, f.seal()).incarnation),
    userCodeKey: await importLoginKey(LOGIN_KEY),
    now: () => Date.now(),
    random: (length) => crypto.getRandomValues(new Uint8Array(length)),
    issue: () => Promise.resolve("unused"),
  });
  return engine.approve(userCode, verified.identity);
}

test("sync closes a login-minted token socket when the minter revoke callback runs", async () => {
  const minted: { fixture?: Fixture } = {};
  let socket: FakeSyncSocket | undefined;
  let memberChecks = 0;
  const directory = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: (request: Request) => {
        if (new URL(request.url).pathname !== "/member")
          return Promise.resolve(Response.json({ ok: false }, { status: 500 }));
        memberChecks++;
        if (memberChecks === 2) {
          const project = minted.fixture;
          const row = project?.db
            .query<{ id: string }, []>("SELECT id FROM cloud_v3_tokens")
            .get();
          if (project !== undefined && row) {
            socket = fakeSyncSocket();
            project.socketHub.accept(socket, [`token:${row.id}`]);
          }
        }
        return Promise.resolve(
          Response.json({
            ok: true,
            value: { active: memberChecks === 1 },
          }),
        );
      },
    }),
  };
  const f = guardFixture({ ...loginEnv, DIRECTORY: directory });
  minted.fixture = f;
  expect((await f.send(probe, {})).status).toBe(200);
  const started = await f.send(
    "loginstart",
    { device: "laptop", session: "run-1" },
    { "CF-Connecting-IP": "203.0.113.1" },
  );
  expect(started.status).toBe(200);
  const challenge = started.body as { device_code: string; user_code: string };
  expect((await approveLogin(f, challenge.user_code, memberSubject)).ok).toBe(
    true,
  );
  const polled = await f.send("loginpoll", {
    device_code: challenge.device_code,
  });
  expect(polled.status).toBe(500);
  expect(polled.body).toEqual({ ok: false, error: "issuance_failed" });
  expect(memberChecks).toBe(2);
  expect(socket?.closes.at(-1)).toMatchObject({ code: 4401 });
});

async function minterRelease(failPush: boolean) {
  let memberChecks = 0;
  const directory = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: (request: Request) => {
        if (new URL(request.url).pathname !== "/member")
          return Promise.resolve(Response.json({ ok: false }, { status: 500 }));
        memberChecks++;
        return Promise.resolve(
          Response.json({
            ok: true,
            value: { active: memberChecks === 1 },
          }),
        );
      },
    }),
  };
  const f = guardFixture({ ...loginEnv, DIRECTORY: directory });
  expect((await f.send(probe, {})).status).toBe(200);
  const observerReply = await f.send("devices", {
    device: "tablet",
    session: "fixture",
    ttlMs,
  });
  expect(observerReply.status).toBe(200);
  const observer = (observerReply.body as { value: Issued }).value;
  const image = recovered(writableStore(f.storage), f.seal());
  const seeded = Project.admitLeaseRequest(
    "claim",
    JSON.stringify({
      requestId: "seed-claim",
      subject: "issue:work-1",
      holder: { actor, session: { id: "run-1" } },
      ttlMs: 60_000,
    }),
    "laptop",
    "run-1",
    ["token", "seed", "laptop"] as const,
    time + ttlMs,
    time,
  );
  leaseV3(
    writableStore(f.storage),
    f.seal(),
    image,
    seeded,
    time + ttlMs,
    time,
  );
  f.restart(true);
  const socket = await acceptedSocket(f, observer);
  const open = f.socketHub.open.bind(f.socketHub);
  let failed = false;
  f.socketHub.open = (tag) => {
    if (failPush && tag === undefined) {
      failed = true;
      throw new Error("push unavailable");
    }
    return open(tag);
  };
  const started = await f.send(
    "loginstart",
    { device: "laptop", session: "run-1" },
    { "CF-Connecting-IP": "203.0.113.1" },
  );
  expect(started.status).toBe(200);
  const challenge = started.body as { device_code: string; user_code: string };
  expect((await approveLogin(f, challenge.user_code, memberSubject)).ok).toBe(
    true,
  );
  if (failPush) {
    f.alarms.length = 0;
    f.restart(true);
  }
  const polled = await f.send("loginpoll", {
    device_code: challenge.device_code,
  });
  expect(polled.status).toBe(500);
  if (failPush) {
    expect(f.alarms.at(-1)).toBe(time + 60_000);
    expect(failed).toBe(true);
    return;
  }
  expect(changed(socket)).toHaveLength(1);
  expect(changed(socket)[0]?.issues).toEqual(["forge-1"]);
}

test("sync pushes a lease release when the minter revoke callback runs", () =>
  minterRelease(false));
test("sync handles a rejected push after the minter releases a lease", () =>
  minterRelease(true));

test("sync pushes the issue id for raw lease claim renew and release commits", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  const holder = { actor, session };
  const auth = { authorization: `Bearer ${issued.token}` };
  const subject = "issue:work-1";
  expect(
    (
      await f.send(
        "claim",
        { requestId: "raw-claim", subject, holder, ttlMs: 60_000 },
        auth,
      )
    ).status,
  ).toBe(200);
  expect(changed(socket)).toHaveLength(1);
  expect(changed(socket).at(-1)?.issues).toEqual(["forge-1"]);
  expect(
    (
      await f.send(
        "renew",
        {
          requestId: "raw-renew-early",
          subject,
          holder,
          generation: 1,
          ttlMs: 60_000,
        },
        auth,
      )
    ).status,
  ).toBe(200);
  expect(changed(socket)).toHaveLength(1);
  setSystemTime(time + 40_000);
  expect(
    (
      await f.send(
        "renew",
        {
          requestId: "raw-renew",
          subject,
          holder,
          generation: 1,
          ttlMs: 60_000,
        },
        auth,
      )
    ).status,
  ).toBe(200);
  expect(changed(socket)).toHaveLength(2);
  expect(changed(socket).at(-1)?.issues).toEqual(["forge-1"]);
  expect(
    (
      await f.send(
        "release",
        { requestId: "raw-release", subject, holder, generation: 1 },
        auth,
      )
    ).status,
  ).toBe(200);
  expect(changed(socket)).toHaveLength(3);
  expect(changed(socket).at(-1)?.issues).toEqual(["forge-1"]);
});

async function checkpoint(f: Fixture) {
  for (let index = 0; index < 8; index++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) break;
  }
}

type ApprovalRow = Record<string, unknown> & { id: string };

const fieldsOf = (row: ApprovalRow): ApprovalFields => ({
  id: row.id,
  project: row.project as string,
  incarnation: row.incarnation as string,
  restoreEpoch: row.restore_epoch as string,
  activationDigest: row.activation_digest as string,
  operation: row.operation as ApprovalFields["operation"],
  operationDigest: row.operation_digest as string,
  tokenId: row.token_id as string,
  device: row.device as string,
  session: row.session as string,
  controlEpoch: row.control_epoch as 1,
  policyIdentity: row.policy_identity as string,
  status: row.status as ApprovalFields["status"],
  requestedAt: row.requested_at as number,
  expiresAt: row.expires_at as number,
  decidedAt: row.decided_at as number | null,
  deciderIssuer: row.decider_issuer as string | null,
  deciderSubject: row.decider_subject as string | null,
  spentAt: row.spent_at as number | null,
});

function approveRow(f: Fixture, id: string) {
  const row = f.db
    .query<ApprovalRow, [string]>("SELECT * FROM cloud_v3_approvals WHERE id=?")
    .get(id);
  if (!row) throw new Error("missing approval");
  const approved: ApprovalFields = {
    ...fieldsOf(row),
    status: "approved",
    decidedAt: Date.now(),
    deciderIssuer: loginEnv.CLERK_ISSUER,
    deciderSubject: loginEnv.FORGE_OWNER_SUBJECT,
  };
  f.db.run(
    "UPDATE cloud_v3_approvals SET status='approved', decided_at=?, decider_issuer=?, decider_subject=?, mac=? WHERE id=?",
    [
      approved.decidedAt,
      approved.deciderIssuer,
      approved.deciderSubject,
      signApproval(f.seal(), approved),
      id,
    ],
  );
}

async function restoredWithLease() {
  const source = guardFixture(env);
  expect((await source.send(probe, {})).status).toBe(200);
  expect((await typed(source, create)).status).toBe(200);
  expect((await typed(source, claim)).status).toBe(200);
  await checkpoint(source);
  const portable = portableOf(source);
  const target = guardFixture(loginEnv);
  const upload = portableUpload(target, portable);
  for (const page of portable.pages.keys())
    expect((await upload(page)).status).toBe(200);
  source.db.close();
  return target;
}

async function promoteAndResume(f: Fixture, issued: Issued) {
  const auth = { authorization: `Bearer ${issued.token}` };
  const request = async (route: "promotion" | "promote" | "resume") => {
    if (route === "promotion") {
      const reply = await f.send(route, {}, auth);
      expect(reply.status).toBe(200);
      const approval = (reply.body as { value: { approval: string } }).value
        .approval;
      approveRow(f, approval);
      return approval;
    }
    const approval = await request("promotion");
    const reply = await f.send(route, { approval }, auth);
    expect(reply.status).toBe(200);
  };
  await request("promote");
  await request("resume");
}

test("sync activation drops restored lease writes and empty hello reports the newest head", async () => {
  const target = await restoredWithLease();
  const image = recovered(writableStore(target.storage), target.seal());
  expect(image.root.activationDigest).toBeDefined();
  expect([...image.changed]).toEqual([]);
  const reply = await target.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs,
  });
  expect(reply.status).toBe(200);
  const issued = (reply.body as { value: Issued }).value;
  const socket = await acceptedSocket(target, issued);
  await promoteAndResume(target, issued);
  expect(
    (
      await command(target, issued, {
        ...create,
        requestId: "after-restore",
        input: { title: "After restore" },
      })
    ).status,
  ).toBe(200);
  expect(changed(socket).map(({ issues }) => issues)).toEqual([["forge-2"]]);
  const { epoch, head } = changed(socket)[0]!;
  const next = await acceptedSocket(target, issued);
  sayHello(target, next, "", 0);
  expect(parsedFrames(next)).toEqual([
    { type: "resync", epoch: epoch!, head: head!, reply: "hello", last: true },
  ]);
});

test("sync hello after reprovision answers resync instead of replaying pre-reprovision issues", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  const seed = await f.send(`${probe}/commits`, {
    frames: [put([{ key: "r1", revision: 1, value: { title: "One" } }])],
  });
  expect(seed.status).toBe(200);
  const seen = changed(socket).at(-1)!;
  expect(seen.issues).toEqual(["forge-1"]);
  expect((await f.send(probe, {})).status).toBe(200);
  const reconnected = await acceptedSocket(f, issued);
  const epoch = attachment(reconnected).epoch;
  sayHello(f, reconnected, "", 0);
  expect(reconnected.closes).toEqual([]);
  expect(parsedFrames(reconnected)).toEqual([
    { type: "resync", epoch, head: seen.head!, reply: "hello", last: true },
  ]);
});

test("sync hello catch-up for about 300 missed issues answers resync above the client node budget", async () => {
  const { f, issued } = await ready();
  const first = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  const seen = changed(first).at(-1)!;
  first.close();
  for (let offset = 0; offset < 300; offset += 50) {
    const events = Array.from({ length: 50 }, (_unused, index) => ({
      key: `r${offset + index + 2}`,
      revision: 1,
      value: { title: `Seed ${offset + index + 2}` },
    }));
    const seed = await f.send(`${probe}/commits`, { frames: [put(events)] });
    expect(seed.status).toBe(200);
  }
  const second = await acceptedSocket(f, issued);
  sayHello(f, second, seen.epoch!, seen.head!);
  expect(second.closes).toEqual([]);
  const frames = parsedFrames(second);
  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({
    type: "resync",
    reply: "hello",
    last: true,
  });
  expect(frames[0]?.head).toBeGreaterThan(seen.head!);
  for (const text of second.sent)
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(4096);
});

test("sync refuses and accepts no socket when a token is revoked while membership lookup is pending", async () => {
  const approver = "a".repeat(64);
  let releaseLookup!: () => void;
  const lookupGate = new Promise<void>((resolve) => {
    releaseLookup = resolve;
  });
  let notifyEntered!: () => void;
  const lookupEntered = new Promise<void>((resolve) => {
    notifyEntered = resolve;
  });
  const directory = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (request: Request) => {
        if (new URL(request.url).pathname === "/approver-member") {
          notifyEntered();
          await lookupGate;
          return Response.json({ ok: true, value: { active: true } });
        }
        return Response.json({ ok: false }, { status: 500 });
      },
    }),
  };
  const f = guardFixture({ ...env, DIRECTORY: directory });
  expect((await f.send("test-v3", {})).status).toBe(200);
  const memberToken = (await issueV3Token(
    writableStore(f.storage),
    f.seal(),
    { device: "tablet", session: "fixture", agent: null, harness: null, ttlMs },
    Date.now(),
    approver,
  )) as unknown as Issued;
  const connecting = connect(f, memberToken.token);
  await lookupEntered;
  expect((await f.send("revoke", { id: memberToken.id })).status).toBe(200);
  releaseLookup();
  const response = await connecting;
  expect(response.status).toBe(401);
  expect(await failureCode(response)).toBe("AUTH_REVOKED");
  expect((response as { webSocket?: unknown }).webSocket).toBeUndefined();
  expect(f.socketHub.open()).toEqual([]);
});

test("sync empty hello after successive pushes uses only the newest committed head", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  expect((await command(f, issued, create)).status).toBe(200);
  expect(
    (
      await command(f, issued, {
        ...create,
        requestId: "create-next",
        input: { title: "Next" },
      })
    ).status,
  ).toBe(200);
  const latest = changed(socket).at(-1)!;
  sayHello(f, socket, "", 0);
  expect(parsedFrames(socket).at(-1)?.head).toBe(latest.head);
  expect(socket.sent).toHaveLength(3);
});

test("sync hello waits for an in-flight revoke before replying", async () => {
  const { f, issued } = await ready();
  const socket = await acceptedSocket(f, issued);
  const revoke = f.send("revoke", { id: issued.id });
  sayHello(f, socket, "", 0);
  expect(socket.sent).toEqual([]);
  expect((await revoke).status).toBe(200);
  expect(socket.closes.at(-1)?.code).toBe(4401);
  expect(socket.sent).toEqual([]);
});

test("sync push rechecks a revoked token even when its socket remains open", async () => {
  const { f, issued } = await ready();
  const other = await f.send("devices", {
    device: "tablet",
    session: "fixture",
    ttlMs,
  });
  const live = (other.body as { value: Issued }).value;
  const socket = await acceptedSocket(f, issued);
  const healthy = await acceptedSocket(f, live);
  expect((await f.send("revoke", { id: issued.id })).status).toBe(200);
  socket.readyState = 1;
  socket.closes.length = 0;
  expect((await command(f, live, create)).status).toBe(200);
  expect(socket.sent).toEqual([]);
  expect(socket.closes.at(-1)?.code).toBe(4401);
  expect(changed(healthy).at(-1)?.issues).toEqual(["forge-1"]);
});

test("sync one commit with more than 251 distinct ids degrades before history retention", () => {
  const keys = new Set(Array.from({ length: 251 }, (_, i) => `r${i + 1}`));
  keys.add("h1");
  expect(syncCommitIssues(keys, "forge")).toHaveLength(251);
  keys.add("r252");
  expect(syncCommitIssues(keys, "forge")).toBeUndefined();
});

test("sync a push during revoke reaches only the surviving device", async () => {
  const { f, issued } = await ready();
  const other = await f.send("devices", {
    device: "tablet",
    session: "fixture",
    ttlMs,
  });
  const live = (other.body as { value: Issued }).value;
  const socket = await acceptedSocket(f, issued);
  const healthy = await acceptedSocket(f, live);
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const writer = body.writable.getWriter();
  const revoke = f.fetch(
    new Request(f.request("revoke").url, {
      method: "POST",
      body: body.readable,
    }),
  );
  expect((await command(f, live, create)).status).toBe(200);
  expect(socket.sent).toEqual([]);
  await writer.write(
    new TextEncoder().encode(JSON.stringify({ id: issued.id })),
  );
  await writer.close();
  expect((await revoke).status).toBe(200);
  expect(socket.sent).toEqual([]);
  expect(socket.closes.at(-1)?.code).toBe(4401);
  expect(changed(healthy).at(-1)?.issues).toEqual(["forge-1"]);
});
