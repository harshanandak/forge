import { expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { Server, type ListToolsResult } from "@modelcontextprotocol/server";
import type { HubCore } from "../../src/contract/core.ts";
import { HOST_KEY_PREFIX } from "../../src/contract/ids.ts";
import {
  ASK_DELIVERY_PENDING,
  SEND_POST_FAILED,
  type AskOutput,
} from "../../src/contract/mcp.ts";
import type { HubConfig } from "../../src/contract/runtime.ts";
import { createHubCore } from "../../src/core/index.ts";
import { createRemoteHandler, hashSecret } from "../../src/remote/index.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { a, b, onFixtureCleanup, p1 } from "../core/fixture.ts";
import { slackB } from "../core/fakes.ts";
import { click, prompt } from "../core/hold-fixture.ts";
import { mainFixture } from "../main/main-fixture.ts";
import * as wire from "./mcp-wire.ts";

setDefaultTimeout(30_000);
const session = { sessionId: "ses_a" },
  project = { ...session, projectId: p1 };
const text = "Check the fixture.",
  conversationId = "cnv_a";
const args = {
  ask: {
    ...project,
    kind: "choice",
    requestedAction: "choice",
    question: text,
  },
  reply: { ...session, conversationId, text },
  report: { ...project, requestAskId: "ask_a", state: "working", text },
  send: { ...project, toPersonId: a.personId, text },
};
type Name = keyof typeof args;
const names = Object.keys(args) as Name[];
const outputs = {
  ask: {
    askId: "ask_a",
    status: "open",
    deliveredTo: [],
    pendingTo: [],
    expiresAt: "fixture",
  },
  reply: { conversationId, chatMessageId: "msg_a", postedAs: "Fixture" },
  report: { permitId: "pmt_a", summaryRevision: 1, summary: "edited" },
  send: { itemId: "itm_a" },
} as const;
const done = <T>(value: T) => Promise.resolve({ ok: true, value } as const);
const caller = { person: a, tokenId: "tok_a" };
const key = HOST_KEY_PREFIX + "b".repeat(43);

function setup(era: wire.Era) {
  const { config, core } = mainFixture();
  core.findToken = () => ({
    tokenHash: hashSecret(wire.token),
    tokenId: caller.tokenId,
    personId: a.personId,
    label: "fixture",
  });
  core.person = () => a;
  const fakes = {
    ask: mock(() => done(outputs.ask)),
    reply: mock(() => done(outputs.reply)),
    report: mock(() => done(outputs.report)),
    send: mock(() => done(outputs.send)),
  };
  const coreMock: HubCore = { ...core, ...fakes };
  const log = { error: mock(), info: mock(), warn: mock() };
  const remote = createRemoteHandler({ config, core: coreMock, log });
  onFixtureCleanup(() => remote.close());
  const call = (
    name: Name,
    input: unknown = args[name],
    signal?: AbortSignal,
  ) => {
    const req = wire.rpc("tools/call", { name, arguments: input }, era);
    return remote.handle(signal ? new Request(req, { signal }) : req);
  };
  const ledger = () =>
    names.flatMap((name) =>
      fakes[name].mock.calls.map((call) => [name, ...call]),
    );
  const match = <T extends { ok: boolean }>(response: Response, body: T) =>
    wire.tool(response, { era, body });
  return { remote, core: coreMock, call, ledger, log, match };
}

function registeredRemote(
  f: Awaited<ReturnType<typeof baseFixture>>,
  config: HubConfig = f.config,
) {
  const core = createHubCore({ ...f.deps, config });
  onFixtureCleanup(() => core.close());
  const remote = createRemoteHandler({ ...f, config, core });
  onFixtureCleanup(() => remote.close());
  expect(
    core.createToken(a.personId, "fixture", hashSecret(wire.token)),
  ).toBeDefined();
  return { core, remote };
}

const telegram = "H1 Telegram hello agrees with tool discovery in %s";
test.each(wire.eras)(telegram, async (era) => {
  const f = await baseFixture();
  const { remote } = registeredRemote(f, {
    ...f.config,
    chat: { adapter: "telegram" },
    slack: { mode: "off", buttons: false },
  });
  const res = await remote.handle(wire.rpc("tools/list", {}, era));
  const { result } = await wire.json<{ result: ListToolsResult }>(res);
  expect(result.tools.map(({ name }) => name)).toEqual(
    "hello inbox ask wait report send".split(" "),
  );
  const hello = await wire.tool(
    await remote.handle(
      wire.rpc(
        "tools/call",
        { name: "hello", arguments: { host: "claude" } },
        era,
      ),
    ),
  );
  expect(hello).toMatchObject({ ok: true });
  if (!hello.ok) throw new Error("Expected hello rules");
  const { rules } = hello.result as { rules: readonly string[] };
  const instructions = rules.join("\n");
  expect(instructions).toMatch(
    /work_request ask.*approval in Telegram.*report/,
  );
  expect(instructions).toContain("The reply tool is unavailable.");
  expect(instructions).not.toMatch(
    /Slack|ask, reply and report are unavailable/,
  );
});

const invalidInput = "H1 write validation preserves raw objects in %s";
test.each(wire.eras)(invalidInput, async (era) => {
  const f = setup(era);
  const changes = {
    ask: [{ requestedAction: "ship" }, "/requestedAction"],
    reply: [{ projectId: p1 }, ""],
    report: [{ requestAskId: undefined }, "/requestAskId"],
    send: [{ conversationId: "bad" }, "/conversationId"],
  } as const;
  for (const name of names) {
    const [change, pointer] = changes[name];
    const invalid = (ptr: string) =>
      wire.denied(
        wire.fail("INPUT_INVALID", "INPUT_INVALID", ptr),
        `hub.${name}`,
      );
    await f.match(
      await f.call(name, { ...args[name], ...change }),
      invalid(pointer),
    );
    for (const field of ["__proto__", wire.token, key])
      await f.match(
        await f.call(name, { ...args[name], [field]: null }),
        invalid(""),
      );
    const error = { code: -32602, message: "Invalid params" };
    expect(await wire.json(await f.call(name, null))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error,
    });
  }
  expect(f.ledger()).toEqual([]);
  for (const name of names)
    await f.match(await f.call(name), wire.ok(`hub.${name}`, outputs[name]));
  expect<unknown>(f.ledger()).toEqual(
    names.map((name) => [name, caller, args[name]]),
  );
});

test.each(wire.eras)("H1 write warnings reach the wire in %s", async (era) => {
  const f = setup(era),
    recipient = { personId: a.personId, name: a.displayName };
  for (const pendingTo of [[], [recipient]]) {
    const result = { ...outputs.ask, pendingTo };
    f.core.ask = () => done(result);
    const warnings = pendingTo.length ? [ASK_DELIVERY_PENDING] : [];
    await f.match(await f.call("ask"), {
      ...wire.ok("hub.ask", result),
      warnings,
    });
  }
  for (const [threadPost, id] of [
    ["posted", conversationId],
    ["failed", conversationId],
    ["failed", undefined],
    [undefined, undefined],
  ] as const) {
    const result = { ...outputs.send, ...(threadPost && { threadPost }) };
    f.core.send = () => done(result);
    const input = { ...args.send, conversationId: id };
    const warnings = id && threadPost === "failed" ? [SEND_POST_FAILED] : [];
    await f.match(await f.call("send", input), {
      ...wire.ok("hub.send", result),
      warnings,
    });
  }
});

const refusals = "H1 write refusals and INTERNAL stay complete in %s";
test.each(wire.eras)(refusals, async (era) => {
  const f = setup(era);
  const codes = {
    ask: "AUTHORITY_ASK_REFUSED",
    reply: "REPLY_ONLY",
    report: "PERMIT_REQUIRED",
    send: "CONVERSATION_UNKNOWN",
  } as const;
  const fixed = {
    code: "INTERNAL",
    message: "The hub could not complete the request.",
    retry: "reconcile_first",
  } as const;
  const secret = wire.token + key;
  function thrown(): never {
    throw new Error(secret);
  }
  const reject = (): Promise<never> => Promise.reject(new Error(secret));
  const internal = () =>
    Promise.resolve({
      ok: false,
      error: { ...fixed, message: secret, repair: key },
    } as const);
  for (const name of names) {
    const code = codes[name],
      op = `hub.${name}`;
    const error = {
      code,
      message: code,
      retry: "never",
      pointer: "/text",
      repair: "Check first.",
    } as const;
    const blocked = () => Promise.resolve({ ok: false, error } as const);
    f.core[name] = blocked;
    await f.match(await f.call(name), wire.denied(error, op));
    f.core[name] =
      name === "ask" ? thrown : name === "reply" ? reject : internal;
    await f.match(await f.call(name), wire.denied(fixed, op));
  }
  const errorId: unknown = expect.stringMatching(
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/,
  );
  expect(f.log.error.mock.calls).toEqual(
    names.map(() => ["hub.remote", { code: "INTERNAL", errorId }]),
  );
});

const cancellations = wire.eras.flatMap((era) =>
  names.flatMap((name) => [false, true].map((close) => ({ era, name, close }))),
);
const cancellation = "H1 cancelled delivered writes record nothing in %j";
test.each(cancellations)(cancellation, async ({ era, name, close }) => {
  const f = setup(era),
    stop = new AbortController();
  await f.match(await f.call(name), wire.ok(`hub.${name}`, outputs[name]));
  const before = f.ledger();
  const held = Promise.withResolvers<Server>();
  const release = Promise.withResolvers<void>(),
    ended = Promise.withResolvers<void>();
  const original: unknown = Reflect.get(Server.prototype, "setRequestHandler");
  if (typeof original !== "function")
    throw new Error("Expected a handler registration method");
  const tap = spyOn(Server.prototype, "setRequestHandler");
  tap.mockImplementation(function (this: Server, ...args: unknown[]) {
    const handler = args[2] as (...call: unknown[]) => unknown;
    if (args[0] === "tools/call")
      args[2] = async (...call: unknown[]) => {
        held.resolve(this);
        try {
          await release.promise;
          return await handler(...call);
        } finally {
          ended.resolve();
        }
      };
    return Reflect.apply(original, this, args) as unknown;
  });
  try {
    const pending = f.call(name, args[name], stop.signal),
      server = await held.promise;
    if (close) await f.remote.close();
    else stop.abort();
    expect(await wire.json(await pending, 503)).toEqual(
      wire.denied(wire.fail("INPUT_INVALID")),
    );
    release.resolve();
    await ended.promise;
    expect(f.ledger()).toEqual(before);
    expect(server.transport).toBeUndefined();
  } finally {
    release.resolve();
    tap.mockRestore();
  }
});

test.each(wire.eras)(
  "H1 remote close drains the admitted ask in %s",
  async (era) => {
    const f = await baseFixture(),
      post = f.chat.postAskDm.bind(f.chat);
    const posted = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    f.chat.postAskDm = async (...input) => {
      const ref = await post(...input);
      posted.resolve();
      await release.promise;
      return ref;
    };
    const { remote } = registeredRemote(f);
    const pending = remote.handle(
      wire.rpc(
        "tools/call",
        {
          name: "ask",
          arguments: {
            ...args.ask,
            sessionId: f.bind().sessionId,
            to: [a.personId],
            choices: [
              { id: "first", label: "First" },
              { id: "second", label: "Second" },
            ],
          },
        },
        era,
      ),
    );
    try {
      await posted.promise;
      const statusAtClose = remote
        .close()
        .then(() => f.col("ask_deliveries", "delivery_state"));
      expect((await pending).status).toBe(503);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      expect(await statusAtClose).toEqual(["delivered"]);
    } finally {
      release.resolve();
    }
  },
);

const approval = "H1 E3 approval reaches report over MCP in %s";
test.each(wire.eras)(approval, async (era) => {
  const f = await baseFixture();
  const { core, remote } = registeredRemote(f);
  await core.start();
  async function call(name: string, input: object) {
    const response = await remote.handle(
      wire.rpc("tools/call", { name, arguments: input }, era),
    );
    const cloned = new Response(response.clone().body, response);
    expect(await wire.json(cloned)).toMatchObject({
      result: { structuredContent: { ok: true, op: `hub.${name}` } },
    });
    return wire.tool(response);
  }
  const project = { projectId: p1, sessionId: f.bind().sessionId };
  const ask = {
    ...project,
    issueId: "demo-12",
    kind: "work_request",
    requestedAction: "work",
    question: "May I investigate?",
  };
  const opened = await call("ask", ask);
  if (!opened.ok) throw new Error("Expected an open request");
  const { askId } = opened.result as AskOutput;
  await f.action(askId, "approve", "approve");
  const privateText = "Held callback context";
  await f.emit("root");
  await f.follow("held callback", { slackUserId: slackB, text: privateText });
  const heldIds = f.col("message_holds", "item_id").map(String);
  expect(heldIds).toHaveLength(1);
  const reply = await call("reply", { ...project, text: "Working on it." });
  const result = await call("report", {
    ...project,
    requestAskId: askId,
    state: "working",
    text,
  });
  const output = JSON.stringify([reply, result]);
  for (const hidden of [privateText, ...heldIds])
    expect(output).not.toContain(hidden);
  const [permitId] = f.col("permits", "permit_id");
  expect(typeof permitId).toBe("string");
  expect(result).toMatchObject({
    ok: true,
    result: { permitId, summaryRevision: 1 },
  });
});

test.each(["chat_message_id", "prompt_message_id"] as const)(
  "a Slack send returns its posted receipt when persisting %s fails",
  async (column) => {
    const f = await baseFixture();
    const { core, remote } = registeredRemote(f);
    await core.start();
    const { sessionId } = f.bind();
    await f.emit("root");
    const conversationId = f.read(sessionId).items[0]!.conversationId;
    f.db
      .exec(`CREATE TRIGGER block_hold_reference BEFORE UPDATE OF ${column} ON message_holds
    BEGIN SELECT RAISE(ABORT, 'injected hold reference write failure'); END`);
    const input = {
      ...args.send,
      sessionId,
      conversationId,
      toPersonId: b.personId,
    };
    const req = wire.rpc("tools/call", { name: "send", arguments: input });
    const result = await wire.tool(await remote.handle(req));
    const [itemId] = f.col("inbox_items WHERE kind='agent_message'", "item_id");
    expect(typeof itemId).toBe("string");
    expect(f.writes("postText")).toHaveLength(1);
    expect(f.chat.holdDms).toHaveLength(1);
    const sourceFailed = column === "chat_message_id";
    expect(result).toMatchObject({
      ok: true,
      result: { itemId, threadPost: "posted" },
      warnings: [
        {
          code: sourceFailed
            ? "SEND_HOLD_SOURCE_UNBOUND"
            : "SEND_APPROVAL_STATE_UNSAVED",
        },
      ],
    });
    const card = prompt(f);
    expect(card.userId).toBe(slackB);
    expect(await click(f, card)).toEqual({
      ephemeralText: "This message approval is no longer available.",
    });
    expect(f.read(f.unbound({ projectId: p1 }, b).sessionId, b).items).toEqual(
      [],
    );
    await click(f, card, "deny");
    expect(f.col("message_holds", "state")).toEqual([
      sourceFailed ? "denied" : "held",
    ]);
  },
);
