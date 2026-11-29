import { expect, setDefaultTimeout, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  LIMITS,
  type HelloOutput,
  type SendOutput,
} from "../../src/contract/mcp.ts";
import { createRemoteHandler, hashSecret } from "../../src/remote/index.ts";
import { createHubHttpListener } from "../../src/service/routes.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { slackA, slackB } from "../core/fakes.ts";
import { approveHolds, prompt, click } from "../core/hold-fixture.ts";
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
const cancelLegacy = (f: Fixture, bearer = token) =>
  f.remote.handle(
    wire.rpc("notifications/cancelled", { requestId: 1 }, eras[0], bearer),
  );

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

async function setup(observeWait?: () => void) {
  const f = await baseFixture();
  const alpha = f.core.createToken(a.personId, "fixture", hashSecret(token));
  const beta = f.core.createToken(b.personId, "fixture", hashSecret(betaToken));
  if (!alpha || !beta) throw new Error("Missing fixture tokens");
  const entered = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const wait: typeof f.core.wait = (...args) => {
    const result = f.core.wait(...args);
    entered.resolve();
    observeWait?.();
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
  await approveHolds(f);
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

test.each(eras)(
  "a cross-person MCP send needs owner approval in %s",
  async (era) => {
    const f = await setup();
    const recipient = f.unbound({ projectId: p1 }, b).sessionId;
    const text = "Held remote message";
    const sent = await wire.tool(
      await f.send(
        "send",
        {
          sessionId: f.sessionId,
          projectId: p1,
          toPersonId: b.personId,
          text,
        },
        era,
      ),
    );
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error("Expected the send to be accepted");
    const { itemId } = sent.result as SendOutput;
    const read = () =>
      f.send("inbox", { sessionId: recipient }, era, betaToken);
    const ask = async (inboxItemId: string) =>
      wire.tool(
        await f.send(
          "ask",
          {
            sessionId: recipient,
            projectId: p1,
            kind: "work_request",
            requestedAction: "work",
            question: "May I inspect it?",
            inboxItemId,
          },
          era,
          betaToken,
        ),
      );
    const unknown = await ask("itm_unknown");
    expect(unknown).toMatchObject({
      ok: false,
      error: { code: "WORK_REQUEST_SOURCE_INVALID" },
    });
    expect(await ask(itemId)).toEqual(unknown);
    const before = await wire.json(await read());
    expect(before).toMatchObject({
      result: { structuredContent: { result: { items: [] } } },
    });
    expect(JSON.stringify(before)).not.toContain(text);
    expect(JSON.stringify(before)).not.toContain(itemId);
    const card = prompt(f);
    expect(card.userId).toBe(slackB);
    const refused = await click(f, card, "approve", { slackUserId: slackA });
    expect(refused.ephemeralText).toBe(
      "This message approval is no longer available.",
    );
    await click(f, card);
    expect(await wire.tool(await read())).toMatchObject({
      ok: true,
      result: { mode: "reply_only", items: [{ itemId, text, trust: "agent" }] },
    });
  },
);

const wakeCases = [
  [eras[0], "empty"],
  [eras[1], "empty"],
  [eras[1], "aged conversation"],
  [eras[1], "parked child"],
] as const;
const wakeLabel =
  "E4 Slack delivery wakes a registered JSON wait in %s with %s";
test.each(wakeCases)(wakeLabel, async (era, scenario) => {
  const f = await setup();
  const parentSessionId = f.sessionId;
  const child = scenario === "parked child";
  const sessionId = child
    ? f.unbound({ parentSessionId }).sessionId
    : parentSessionId;
  const aged = scenario !== "empty";
  if (aged) {
    await f.emit("root");
    const root = f.read(parentSessionId).items[0];
    if (!root) throw new Error("Expected a conversation root");
    f.ack(parentSessionId, [root.itemId]);
    if (child)
      f.db.prepare("UPDATE conversations SET session_id = ?").run(sessionId);
    f.advance(LIMITS.liveSessionMs + 1);
    if (!child) f.bind(a, "newer");
  }
  const seen = () =>
    f.col("sessions WHERE session_id = ?", "last_seen_at", sessionId);
  const before = seen();
  const waiting = f.send("wait", { sessionId, timeoutMs }, era);
  await f.entered.promise;
  expect(f.context.waiters.pending.size).toBe(1);
  expect(seen()).toEqual(before);
  const queue = "inbox_items WHERE acked_at IS NULL";
  expect(f.rows(queue)).toEqual([]);
  const thread = aged ? { threadRootMessageId: "root" } : {};
  await f.emit("wake", { ...thread, slackUserId: slackB });
  await approveHolds(f);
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
  if (child) expect(f.read(parentSessionId).items).toEqual([]);
});

const legacyCollisions =
  "legacy clients sharing credentials can reuse IDs while waits are parked";
test(legacyCollisions, async () => {
  const admitted = Promise.withResolvers<void>();
  let registered = 0;
  const f = await setup(() => {
    if (++registered === 2) admitted.resolve();
  });
  const runWait = f.core.wait.bind(f.core);
  const endings: ReturnType<typeof runWait>[] = [];
  f.core.wait = (...args) => {
    const result = runWait(...args);
    endings.push(result);
    return result;
  };
  const legacy = eras[0];
  const wait = (sessionId: string) =>
    f.send("wait", { sessionId, timeoutMs: 10_000 }, legacy);
  const first = wait(f.sessionId);
  void first.catch(() => undefined);
  await wire.promptly(f.entered.promise);
  const sendB = (method: string, params?: Record<string, unknown>) =>
    f.remote.handle(wire.rpc(method, params, legacy));
  await wire.negotiate(sendB, legacy);
  const hello = await wire.tool(
    await f.send("hello", { host: "other" }, legacy),
  );
  if (!hello.ok) throw new Error("Expected a session for the second client");
  const { sessionId, mode } = hello.result as HelloOutput;
  expect(sessionId).not.toBe(f.sessionId);
  const empty = { items: [], answers: [], mode };
  const inbox = await wire.tool(await f.send("inbox", { sessionId }, legacy));
  expect<unknown>(inbox).toEqual(
    wire.ok("hub.inbox", { ...empty, more: false }),
  );
  expect(f.context.waiters.pending.size).toBe(1);
  const before = f.snapshot();
  f.advance(1);
  const both = Promise.all([first, wait(sessionId)]);
  void both.catch(() => undefined);
  await wire.promptly(admitted.promise);
  expect(f.context.waiters.pending.size).toBe(2);
  expect((await cancelLegacy(f)).status).toBe(202);
  expect(f.context.waiters.pending.size).toBe(2);
  const cleanup = Promise.all([f.remote.close(), both, ...endings]);
  const [, replies] = await wire.promptly(cleanup);
  const refusal = wire.denied(wire.fail("INPUT_INVALID"));
  for (const reply of replies)
    expect(await wire.json(reply, 503)).toEqual(refusal);
  expect(f.context.waiters.pending.size).toBe(0);
  expect(f.snapshot()).toEqual(before);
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
        expect((await cancelLegacy(f, betaToken)).status).toBe(202);
        expect(f.context.waiters.pending.size).toBe(1);
        expect((await cancelLegacy(f)).status).toBe(202);
      }
      const refusal = wire.denied(wire.fail("INPUT_INVALID"));
      expect(await wire.json(await waiting, 503)).toEqual(refusal);
    }
    await f.ended.promise;
  }
});
