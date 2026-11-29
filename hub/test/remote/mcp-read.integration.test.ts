import { expect, setDefaultTimeout, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRemoteHandler, hashSecret } from "../../src/remote/index.ts";
import { createHubHttpListener } from "../../src/service/routes.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { a, b, onFixtureCleanup, p1 } from "../core/fixture.ts";
import { mainFixture } from "../main/main-fixture.ts";
import { denied, eras, fail, json, rpc, token, tool } from "./mcp-wire.ts";

setDefaultTimeout(30_000);
const timeoutMs = 20_000;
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
  const req = rpc("tools/call", input, undefined, token, url, signal);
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
  const send = (
    name: string,
    args: object,
    era = eras[1] as (typeof eras)[number],
    bearer = token,
  ) => remote.handle(rpc("tools/call", params(name, args), era, bearer));
  const state = { remote, config, sessionId, alpha };
  return { ...f, ...state, entered, ended, snapshot, send };
}

test("E2 foreign reads and acknowledgements leave both sessions intact", async () => {
  const f = await setup();
  const { sessionId } = f;
  const foreign = f.unbound({ projectId: p1 }, b).sessionId;
  await f.emit("untrusted", { slackUserId: "U00000002" });
  const before = f.snapshot();
  const code = "SESSION_NOT_YOURS";
  const error = fail(code, "The session belongs to another person.");
  const targets = { [sessionId]: betaToken, [foreign]: token };
  f.advance(1);
  for (const era of eras)
    for (const name of ["inbox", "wait"])
      for (const [sessionId, bearer] of Object.entries(targets)) {
        const args = { sessionId, ackItemIds: ["itm_wrong"] };
        const res = await f.send(name, args, era, bearer);
        expect<unknown>(await tool(res)).toEqual(denied(error, `hub.${name}`));
      }
  expect(f.snapshot()).toEqual(before);
  const read = await tool(await f.send("inbox", { sessionId }));
  const items = [{ trust: "not_your_owner", text: "untrusted" }];
  expect(read).toMatchObject({ result: { mode: "reply_only", items } });
  expect(f.col("inbox_items", "delivered_to_session_id")).toEqual([sessionId]);
});

test.each(eras)(
  "E4 Slack delivery wakes a registered JSON wait in %s",
  async (era) => {
    const f = await setup();
    const { sessionId } = f;
    const waiting = f.send("wait", { sessionId, timeoutMs }, era);
    await f.entered.promise;
    expect(f.context.waiters.pending.size).toBe(1);
    expect(f.rows("inbox_items")).toEqual([]);
    const sent = performance.now();
    await f.emit("wake", { slackUserId: "U00000002" });
    const result = await tool(await waiting);
    const delivered = f.rows("inbox_items", "item_id, delivered_to_session_id");
    const itemId = delivered[0]?.item_id ?? "";
    expect(delivered).toEqual([
      { item_id: itemId, delivered_to_session_id: sessionId },
    ]);
    const item = { itemId, text: "wake", redelivered: false };
    expect(result).toMatchObject({
      op: "hub.wait",
      ok: true,
      result: { status: "ready", mode: "reply_only", items: [item] },
    });
    expect(f.context.waiters.pending.size).toBe(0);
    expect(performance.now() - sent).toBeLessThan(5_000);
  },
);

test.each(["disconnect", "shutdown", "revoke"] as const)(
  "%s ends a registered wait without committing its acknowledgements",
  async (reason) => {
    const f = await setup();
    const { sessionId } = f;
    await f.emit("outstanding");
    const itemId = f.read(sessionId).items[0]?.itemId;
    if (!itemId) throw new Error("Expected an outstanding item");
    const before = f.snapshot();
    f.advance(1);
    const stop = new AbortController();
    const args = { sessionId, timeoutMs, ackItemIds: [itemId] };
    const waiting =
      reason === "disconnect"
        ? loopback(f, args, stop.signal)
        : f.send("wait", args);
    void waiting.catch(() => undefined);
    try {
      await f.entered.promise;
      expect(f.context.waiters.pending.size).toBe(1);
      expect(f.snapshot()).toEqual(before);
      if (reason === "disconnect") {
        stop.abort();
        await expect(waiting).rejects.toHaveProperty("name", "AbortError");
      } else if (reason === "shutdown") {
        await f.remote.close();
        expect(await json(await waiting, 503)).toEqual(
          denied(fail("INPUT_INVALID")),
        );
      } else {
        expect(f.core.revokeToken(f.alpha.tokenId)).toBe(true);
        f.context.waiters.wake(a.personId, p1, sessionId);
        const error = fail("UNAUTHENTICATED", "Authentication required.");
        expect<unknown>(await tool(await waiting)).toEqual(
          denied(error, "hub.wait"),
        );
        const caller = { person: a, tokenId: f.alpha.tokenId };
        expect<unknown>(f.core.inbox(caller, args)).toEqual({
          ok: false,
          error,
        });
      }
      await f.ended.promise;
      expect(f.context.waiters.pending.size).toBe(0);
      expect(f.snapshot()).toEqual(before);
    } finally {
      stop.abort();
    }
  },
);
