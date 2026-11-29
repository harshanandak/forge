import { expect, setDefaultTimeout, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { LIMITS } from "../../src/contract/mcp.ts";
import { createRemoteHandler, hashSecret } from "../../src/remote/index.ts";
import { createHubHttpListener } from "../../src/service/routes.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { slackB } from "../core/fakes.ts";
import { a, b, onFixtureCleanup, p1 } from "../core/fixture.ts";
import { mainFixture } from "../main/main-fixture.ts";
import * as wire from "./mcp-wire.ts";

setDefaultTimeout(30_000);
const timeoutMs = 20_000;
const { eras, token } = wire;
const betaToken = token.slice(0, -1) + "b";
const endpointHost = "127.0.0.1";
const params = (name: string, args: object) => ({ name, arguments: args });

type Fixture = Awaited<ReturnType<typeof setup>>;
async function loopback(f: Fixture, args: object, signal: AbortSignal) {
  const listener = createHubHttpListener(f);
  const server = createServer((req, res) => void listener(req, res));
  const closed = once(server, "close");
  onFixtureCleanup(async () => {
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, endpointHost);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Expected a loopback port");
  const url = `http://${endpointHost}:${address.port}/mcp`;
  const input = params("wait", args);
  const req = wire.rpc("tools/call", input, undefined, token, url, signal);
  req.headers.set("host", endpointHost);
  return fetch(req);
}

async function setup() {
  const f = await baseFixture();
  const alpha = f.core.createToken(a.personId, "fixture", hashSecret(token));
  const beta = f.core.createToken(b.personId, "fixture", hashSecret(betaToken));
  if (!alpha || !beta) throw new Error("Missing fixture tokens");
  const entered = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const wait: typeof f.core.wait = (...args) => {
    const result = f.core.wait(...args);
    entered.resolve();
    return result.finally(ended.resolve);
  };
  const core = { ...mainFixture().core, ...f.core, wait };
  const config = { ...f.config, allowedHosts: [endpointHost] };
  const remote = createRemoteHandler({ ...f, config, core });
  onFixtureCleanup(() => remote.close());
  const { sessionId } = f.bind();
  const snapshot = () =>
    ["sessions", "inbox_items", "ask_answers"].map((table) => f.rows(table));
  function send(name: string, args: object, era?: wire.Era, bearer = token) {
    return remote.handle(
      wire.rpc("tools/call", params(name, args), era, bearer),
    );
  }
  const state = { remote, config, sessionId, alpha };
  return { ...f, ...state, entered, ended, snapshot, send };
}

test("E2 foreign reads and acknowledgements leave both sessions intact", async () => {
  const f = await setup();
  const { sessionId } = f;
  const foreign = f.unbound({ projectId: p1 }, b).sessionId;
  await f.emit("untrusted", { slackUserId: slackB });
  await f.dm("beta", "Beta's item", slackB);
  const alpha = f.read(sessionId).items[0];
  const beta = f.read(foreign, b).items[0];
  if (!alpha || !beta) throw new Error("Expected an item for each owner");
  const before = f.snapshot();
  const error = wire.fail(
    "SESSION_NOT_YOURS",
    "The session belongs to another person.",
  );
  f.advance(1);
  const targets = [
    ["inbox", sessionId, alpha.itemId, eras[0], betaToken],
    ["wait", foreign, beta.itemId, eras[1], token],
  ] as const;
  for (const [name, sessionId, itemId, era, bearer] of targets) {
    const args = { sessionId, ackItemIds: [itemId] };
    const res = await f.send(name, args, era, bearer);
    const body = await wire.tool(res);
    expect<unknown>(body).toEqual(wire.denied(error, `hub.${name}`));
  }
  expect(f.snapshot()).toEqual(before);
  const read = await wire.tool(await f.send("inbox", { sessionId }));
  const items = [{ ...alpha, redelivered: true }];
  expect(read).toMatchObject({ result: { mode: "reply_only", items } });
  expect(f.read(foreign, b).items).toEqual([{ ...beta, redelivered: true }]);
});

const wakeCases = [
  [eras[0], "empty"],
  [eras[1], "empty"],
  [eras[1], "aged conversation"],
] as const;
const wakeLabel =
  "E4 Slack delivery wakes a registered JSON wait in %s with %s";
test.each(wakeCases)(wakeLabel, async (era, scenario) => {
  const f = await setup();
  const { sessionId } = f;
  const aged = scenario === "aged conversation";
  if (aged) {
    await f.emit("root");
    const root = f.read(sessionId).items[0];
    if (!root) throw new Error("Expected a conversation root");
    f.ack(sessionId, [root.itemId]);
    f.advance(LIMITS.liveSessionMs + 1);
    f.bind(a, "newer");
  }
  const waiting = f.send("wait", { sessionId, timeoutMs }, era);
  await f.entered.promise;
  expect(f.context.waiters.pending.size).toBe(1);
  const queue = "inbox_items WHERE acked_at IS NULL";
  expect(f.rows(queue)).toEqual([]);
  const thread = aged ? { threadRootMessageId: "root" } : {};
  await f.emit("wake", { ...thread, slackUserId: slackB });
  const result = await wire.tool(await wire.promptly(waiting));
  expect(f.col(queue, "delivered_to_session_id")).toEqual([sessionId]);
  const [itemId] = f.col(queue, "item_id");
  const item = { itemId, text: "wake", redelivered: false };
  expect(result).toMatchObject({
    op: "hub.wait",
    ok: true,
    result: { status: "ready", mode: "reply_only", items: [item] },
  });
  expect(f.context.waiters.pending.size).toBe(0);
  expect(f.col("conversations", "session_id")).toEqual([sessionId]);
});

const stopCases = ["disconnect", "shutdown", "cancel", "revoke"] as const;
const stopLabel =
  "%s ends a registered wait without committing its acknowledgements";
test.each(stopCases)(stopLabel, async (reason) => {
  const f = await setup();
  const { sessionId } = f;
  await f.emit("outstanding");
  const itemId = f.read(sessionId).items[0]?.itemId;
  if (!itemId) throw new Error("Expected an outstanding item");
  const before = f.snapshot();
  f.advance(1);
  const stop = new AbortController();
  onFixtureCleanup(() => Promise.resolve(stop.abort()));
  const args = { sessionId, timeoutMs, ackItemIds: [itemId] };
  const legacy = reason === "cancel";
  const waiting =
    reason === "disconnect"
      ? loopback(f, args, stop.signal)
      : f.send("wait", args, legacy ? eras[0] : eras[1]);
  void waiting.catch(() => undefined);
  await f.entered.promise;
  expect(f.context.waiters.pending.size).toBe(1);
  expect(f.snapshot()).toEqual(before);
  await wire.promptly(finish());
  expect(f.context.waiters.pending.size).toBe(0);
  expect(f.snapshot()).toEqual(before);
  if (legacy) {
    const again = f.send("wait", { sessionId, timeoutMs }, eras[0]);
    expect(await wire.tool(await wire.promptly(again))).toMatchObject({
      result: { status: "ready", items: [{ itemId, redelivered: true }] },
    });
  }

  async function finish() {
    if (reason === "disconnect") {
      stop.abort();
      await expect(waiting).rejects.toHaveProperty("name", "AbortError");
    } else if (reason === "revoke") {
      expect(f.core.revokeToken(f.alpha.tokenId)).toBe(true);
      f.context.waiters.wake(a.personId, p1, sessionId);
      const error = wire.fail("UNAUTHENTICATED", "Authentication required.");
      const body = await wire.tool(await waiting);
      expect<unknown>(body).toEqual(wire.denied(error, "hub.wait"));
      const caller = { person: a, tokenId: f.alpha.tokenId };
      const refusal = { ok: false, error };
      expect<unknown>(f.core.inbox(caller, args)).toEqual(refusal);
    } else {
      if (reason === "shutdown") await f.remote.close();
      else {
        const method = "notifications/cancelled";
        const notify = (bearer: string) =>
          f.remote.handle(wire.rpc(method, { requestId: 1 }, eras[0], bearer));
        expect((await notify(betaToken)).status).toBe(202);
        expect(f.context.waiters.pending.size).toBe(1);
        const duplicate = await f.send("wait", args, eras[0]);
        const error = { code: -32600, message: "Invalid request" };
        const refusal = { jsonrpc: "2.0", id: 1, error };
        expect(await wire.json(duplicate, 409)).toEqual(refusal);
        expect((await notify(token)).status).toBe(202);
      }
      const refusal = wire.denied(wire.fail("INPUT_INVALID"));
      expect(await wire.json(await waiting, 503)).toEqual(refusal);
    }
    await f.ended.promise;
  }
});
