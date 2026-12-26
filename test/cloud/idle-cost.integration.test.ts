import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, test, setSystemTime } from "bun:test";
import {
  type FakeSyncSocket,
  guardFixture,
  probe,
} from "./v3-project.fixture.ts";
if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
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
const sayHello = (
  f: Fixture,
  socket: FakeSyncSocket,
  epoch: string,
  head: number,
) =>
  f
    .project()
    .webSocketMessage(socket, JSON.stringify({ type: "hello", epoch, head }));
async function commitIssue(f: Fixture, key: string, revision: number) {
  const result = await f.send(`${probe}/commits`, {
    frames: [
      put([{ key, revision, value: { title: `${key} at ${revision}` } }]),
    ],
  });
  expect(result.status).toBe(200);
  return (result.body as { value: { head: number } }).value.head;
}
test.if(process.env["FORGE_IDLE_COST"] === "1")(
  "worker idle cost and fanout",
  async () => {
    const { f } = await ready();
    const head = await commitIssue(f, "r1", 1);
    const sockets: FakeSyncSocket[] = [];
    for (let i = 1; i <= 16; i++) {
      const minted = await f.send("devices", {
        device: "device" + i,
        session: "fixture" + i,
        ttlMs,
      });
      const s = await acceptedSocket(
        f,
        (minted.body as { value: Issued }).value,
      );
      sayHello(f, s, attachment(s).epoch, head);
      sockets.push(s);
      if (![1, 4, 16].includes(i)) continue;
      expect(f.socketHub.open()).toHaveLength(i);
      const stats = () => [
        process.cpuUsage().user,
        process.cpuUsage().system,
        process.memoryUsage.rss(),
        f.reads.rows,
        f.alarms.length,
        sockets.reduce((n, s) => n + s.sent.length, 0),
      ];
      const effects = f.observeEffects(),
        a = stats();
      await Bun.sleep(60000);
      console.log(
        i,
        a[2],
        stats().map((v, j) => v - a[j]!),
        effects().sqlWriteAttempts,
      );
    }
    const t = performance.now();
    await commitIssue(f, "r1", 2);
    console.log(
      "commit",
      performance.now() - t,
      sockets.map((s) => s.sent.length),
    );
  },
  220000,
);
