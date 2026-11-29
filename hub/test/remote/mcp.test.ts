import { expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { timingSafeEqual } from "node:crypto";
import {
  createMcpHandler,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import type { HubError, HubErrorCode } from "../../src/contract/errors.ts";
import { HOST_KEY_PREFIX } from "../../src/contract/ids.ts";
import {
  HUB_RULES,
  HUB_RULES_NO_SLACK,
  LIMITS,
  type HelloOutput,
  type InboxItemView,
} from "../../src/contract/mcp.ts";
import { createCredentialStore } from "../../src/core/credentials.ts";
import { hashSecret, remoteWith } from "../../src/remote/index.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { onFixtureCleanup, openDb } from "../core/fixture.ts";
import { mainFixture } from "../main/main-fixture.ts";
import { eras, json, ok, rpc, token, tool, type Era } from "./mcp-wire.ts";

setDefaultTimeout(30_000);
const person = { personId: "per_a", displayName: "Alice" };
const caller = { person, tokenId: "tok_a" };
const key = HOST_KEY_PREFIX + "b".repeat(43);
const hash = hashSecret(token);
const secret = token + key + hash;
const origin = "https://hub.example";
const input = { host: "other", projectId: "prj_one" } as const;
const params = { name: "hello", arguments: input };
const output: HelloOutput = {
  sessionId: "ses_a",
  person: { personId: person.personId, name: person.displayName },
  bound: true,
  mode: "normal",
  unread: 0,
  unreadFromOthers: 0,
  rules: HUB_RULES,
  projects: [
    { projectId: input.projectId, name: "One", purpose: "Fixture purpose" },
  ],
};
const op = "hub.hello";
const readNames = ["inbox", "wait"] as const;
const session = { sessionId: output.sessionId };
const empty = { items: [], answers: [], mode: "normal" } as const;
const pendingWait = { ...empty, status: "pending" } as const;
const readReq = (name: string, args: unknown, era?: Era) =>
  rpc("tools/call", { name, arguments: args }, era);
const mode = "hub.hook-mode";
const traceAuth = ["token:" + hash, "person"];
const diagnostic = {
  code: "INTERNAL",
  message: "The hub could not complete the request.",
  retry: "reconcile_first",
} as const;

const failure = (error: HubError, route?: string) => ({
  ok: false,
  status: "FAIL",
  error,
  ...(route === undefined ? {} : { op: route, warnings: [] }),
});
const problem = (code: HubErrorCode = "INPUT_INVALID", pointer?: string) =>
  ({
    code,
    message: code,
    retry: "never",
    ...(pointer === undefined ? {} : { pointer }),
  }) as const;

async function expectRpc(
  res: Response,
  status: number,
  code: number,
  message: string,
  id: number | null = 1,
) {
  const error = { code, message };
  expect(await json(res, status)).toEqual({ jsonrpc: "2.0", id, error });
}

const helloReq = (era?: Era, bearer = token, url?: string) =>
  rpc("tools/call", params, era, bearer, url);
const hook = (bearer: string, args = {}) =>
  new Request("http://127.0.0.1/hook/mode", {
    method: "POST",
    headers: {
      authorization: "Bearer " + bearer,
      "content-type": "application/json",
    },
    body: JSON.stringify({ host: "other", hostSessionId: "s1", ...args }),
  });

type Deps = Parameters<typeof remoteWith>[0];
const mount = (deps: Deps, services: Parameters<typeof remoteWith>[1] = {}) => {
  const remote = remoteWith(deps, services);
  onFixtureCleanup(() => remote.close());
  return remote;
};

function setup(enabled = true, fault?: string) {
  const { core, config, calls } = mainFixture();
  const trace: string[] = [],
    seen: unknown[] = [];
  const state = { person: true, opens: 0, closes: 0 };
  const tokens = new Map([[hash, hash]]),
    hosts = new Set([hashSecret(key)]);
  const failAt = (stage: string) => {
    if (fault === stage) throw Error(secret);
  };
  const row = { personId: person.personId, label: "test" };
  core.findToken = (digest) => {
    failAt("token");
    trace.push("token:" + digest);
    const tokenHash = tokens.get(digest);
    if (tokenHash) return { ...row, tokenHash, tokenId: caller.tokenId };
  };
  core.findHostKey = (keyHash) => {
    trace.push("host:" + keyHash);
    if (hosts.has(keyHash)) return { ...row, keyHash, hostInstanceId: "hst_a" };
  };
  core.person = () => {
    failAt("person");
    trace.push("person");
    return state.person ? person : undefined;
  };
  const hello = mock<typeof core.hello>(() => ({ ok: true, value: output }));
  core.hello = hello;
  const record = mock<Deps["log"]["error"]>(),
    compare = mock(timingSafeEqual);
  const log = { info: record, warn: record, error: record };
  const makeMcp: typeof createMcpHandler = (factory, options) => {
    state.opens++;
    failAt("factory");
    const sdk = createMcpHandler((ctx) => {
      seen.push(ctx.authInfo);
      return factory(ctx);
    }, options);
    if (fault === "fetch") sdk.fetch = () => Promise.reject(Error(secret));
    const close = async () => {
      state.closes++;
      await sdk.close();
    };
    return { ...sdk, close };
  };
  const settings = { ...config, mcp: { enabled }, allowedOrigins: [origin] };
  const remote = mount({ config: settings, core, log }, { compare, makeMcp });
  function noOps() {
    expect(hello).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  }
  return {
    ...remote,
    core,
    trace,
    seen,
    state,
    tokens,
    hosts,
    hello,
    noOps,
    comparisons: compare.mock.calls,
    logs: record.mock.calls,
  };
}

async function refused(
  f: ReturnType<typeof setup>,
  req: Request,
  status: number,
  code?: HubErrorCode,
  route?: string,
) {
  const res = await f.handle(req);
  expect(await json(res, status)).toEqual(failure(problem(code), route));
  if (status !== 401) return;
  expect(res.headers.get("www-authenticate")).toBe("Bearer");
  expect(req.bodyUsed).toBe(false);
}

test.each(eras)("hello and raw inputs in %s", async (era) => {
  const f = setup();
  const tap = spyOn(
    WebStandardStreamableHTTPServerTransport.prototype,
    "handleRequest",
  );
  try {
    await json(await f.handle(rpc("tools/list", {}, era)));
    const seen =
      era === eras[0]
        ? tap.mock.calls.map(([, opts]) => opts?.authInfo)
        : f.seen;
    const ids = { token: caller.tokenId, clientId: person.personId };
    expect(seen).toEqual([{ ...ids, scopes: [], extra: { caller } }]);
  } finally {
    tap.mockRestore();
  }
  const value = {
    ...output,
    rules: era === eras[0] ? HUB_RULES : HUB_RULES_NO_SLACK,
  };
  f.hello.mockReturnValue({ ok: true, value });
  const accept = await tool(await f.handle(helloReq(era)));
  expect(accept).toEqual({
    op,
    ok: true,
    status: "OK",
    warnings: [],
    result: value,
  });
  expect(f.hello.mock.calls).toEqual([[caller, input]]);
  f.hello.mockClear();
  for (const name of ["ask", "merge", "Hello"]) {
    const req = rpc("tools/call", { name, arguments: {} }, era);
    await expectRpc(await f.handle(req), 200, -32602, "Unknown tool");
  }
  const own = JSON.parse('{"host":"other","__proto__":null}') as object;
  expect(Object.hasOwn(own, "__proto__")).toBe(true);
  const secretArgs = [token, key].map(
    (name) => [{ ...input, [name]: true }, ""] as const,
  );
  const bad = [
    [own, ""],
    [{}, "/host"],
    [{ host: 1 }, "/host"],
    ...secretArgs,
  ] as const;
  for (const [args, pointer] of bad) {
    f.trace.length = 0;
    const req = rpc("tools/call", { ...params, arguments: args }, era);
    expect<unknown>(await tool(await f.handle(req))).toEqual(
      failure(problem("INPUT_INVALID", pointer), op),
    );
    expect(f.trace).toEqual([...traceAuth, ...traceAuth]);
  }
  f.noOps();
  expect(f.logs).toEqual([]);
});

test.each(eras)(
  "read tool validation and channel or DM content in %s",
  async (era) => {
    const f = setup();
    const send = async (name: string, args: unknown) =>
      tool(await f.handle(readReq(name, args, era)));
    const at = "2026-01-01T00:00:00Z";
    const from = { kind: "person", name: "Bob", personId: "per_b" } as const;
    const identity = { from: from.name, senderKind: from.kind };
    const flags = { notYourOwner: true, mentionedBot: false };
    const entries = [{ ...identity, ...flags, at, text: "Earlier" }];
    const channel: InboxItemView = {
      itemId: "itm_channel",
      audience: "channel",
      kind: "chat_message",
      trust: "not_your_owner",
      from,
      text: "Read this",
      receivedAt: at,
      redelivered: false,
      threadContext: { entries },
    };
    const { threadContext: _thread, ...dm } = channel;
    const items = [
      channel,
      { ...dm, itemId: "itm_dm", audience: "dm" },
    ] as const;
    const value = { ...empty, items, mode: "reply_only" } as const;
    const inbox = { ...value, more: false };
    const wait = { ...value, status: "ready" } as const;
    const read = mock<typeof f.core.inbox>(() => ({ ok: true, value: inbox }));
    const ready = { ok: true, value: wait } as const;
    const watch = mock<typeof f.core.wait>(() => Promise.resolve(ready));
    f.core.inbox = read;
    f.core.wait = watch;
    const own = JSON.parse('{"sessionId":"ses_a","__proto__":null}') as object;
    expect(Object.hasOwn(own, "__proto__")).toBe(true);
    const shared = [
      [own, ""],
      [null, ""],
      [{}, "/sessionId"],
      [{ ...session, ackItemIds: ["itm_a", "itm_a"] }, "/ackItemIds"],
    ] as const;
    const withSecrets = [token, key].map(
      (name) => [{ ...session, [name]: true }, ""] as const,
    );
    const cases = {
      inbox: [[{ ...session, limit: 51 }, "/limit"]] as const,
      wait: [999, 25_001, 1_000.5].map(
        (timeoutMs) => [{ ...session, timeoutMs }, "/timeoutMs"] as const,
      ),
    };
    for (const name of readNames) {
      const op = `hub.${name}`;
      for (const [args, pointer] of [...shared, ...withSecrets, ...cases[name]])
        expect<unknown>(await send(name, args)).toEqual(
          failure(problem("INPUT_INVALID", pointer), op),
        );
    }
    expect([read.mock.calls, watch.mock.calls]).toEqual([[], []]);
    for (const [name, result] of [
      ["inbox", inbox],
      ["wait", wait],
    ] as const)
      expect<unknown>(await send(name, session)).toEqual(
        ok(`hub.${name}`, result),
      );
    expect(read.mock.calls).toEqual([[caller, session]]);
    expect(watch.mock.calls).toEqual([
      [caller, session, expect.any(AbortSignal)],
    ]);
    expect(f.logs).toEqual([]);
  },
);

test.each([undefined, 1_000])(
  "wait's grace deadline reaches core with timeout %s",
  async (timeoutMs) => {
    const f = setup();
    const entered = Promise.withResolvers<AbortSignal>();
    const stop = new AbortController();
    const deadline = spyOn(AbortSignal, "timeout").mockReturnValue(stop.signal);
    try {
      f.core.wait = async (_caller, _input, signal) => {
        entered.resolve(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { ok: true, value: pendingWait };
      };
      const waiting = f.handle(readReq("wait", { ...session, timeoutMs }));
      expect((await entered.promise).aborted).toBe(false);
      const grace = (timeoutMs ?? LIMITS.waitDefaultMs) + 2_000;
      expect(deadline.mock.calls).toEqual([[grace]]);
      stop.abort();
      expect<unknown>(await tool(await waiting)).toEqual(
        ok("hub.wait", pendingWait),
      );
    } finally {
      stop.abort();
      deadline.mockRestore();
    }
  },
);

test("fixed auth refusals", async () => {
  const f = setup();
  const deny = (req: Request, route?: string) =>
    refused(f, req, 401, "UNAUTHENTICATED", route);
  const unknown = token.slice(0, -1) + "z";
  const request = (bearer = "", url?: string) => helloReq(eras[1], bearer, url);
  await deny(request());
  expect(f.trace).toEqual([]);
  const query = request("", "http://127.0.0.1/mcp?token=" + token);
  for (const req of [request("abc"), request(unknown), query]) await deny(req);
  expect(f.trace).toEqual(
    [hashSecret("abc"), hashSecret(unknown)].map((digest) => "token:" + digest),
  );
  const dummy = Buffer.alloc(32, 255);
  expect(f.comparisons[0]).toEqual([Buffer.alloc(32), dummy]);
  expect(f.comparisons.map(([a, b]) => [a.byteLength, b])).toEqual(
    Array.from({ length: 4 }, () => [32, dummy]),
  );
  for (const name of [token, key]) {
    const res = await f.handle(hook(key, { [name]: true }));
    expect(await json(res, 400)).toEqual(
      failure(problem("INPUT_INVALID", ""), mode),
    );
  }
  await deny(hook(""), mode);
  for (const [personKey, hostKey] of [
    [key, token],
    ["bad-format", "bad-format"],
  ] as const) {
    const a = hashSecret(personKey),
      b = hashSecret(hostKey);
    f.tokens.set(a, a);
    f.hosts.add(b);
    f.trace.length = 0;
    await deny(request(personKey));
    await deny(hook(hostKey), mode);
    expect(f.trace).toEqual(["token:" + a, "host:" + b]);
  }
  f.tokens.set(hash, hashSecret(unknown));
  await deny(request(token));
  expect(f.state.opens).toBe(0);
  f.tokens.set(hash, hash);
  await json(await f.handle(rpc("tools/list")));
  const stored = Buffer.from(hash, "hex");
  expect(f.comparisons.at(-1)).toEqual([stored, stored]);
  f.state.person = false;
  await deny(request(token));
  f.state.person = true;
  f.tokens.delete(hash);
  await deny(request(token));
  f.noOps();
  expect(f.logs).toEqual([]);
});

test.each([false, true])("MCP HTTP enabled=%s", async (enabled) => {
  const f = setup(enabled);
  for (const bearer of ["", token]) {
    const req = helloReq(eras[1], bearer);
    req.headers.set("origin", "https://other.example");
    await refused(f, req, 403, "REQUEST_NOT_ALLOWED");
    expect(req.bodyUsed).toBe(false);
    if (!enabled) await refused(f, helloReq(eras[1], bearer), 404);
  }
  expect(f.trace).toEqual([]);
  if (enabled) {
    const list = rpc("tools/list");
    await json(await f.handle(rpc("tools/list")));
    list.headers.set("origin", origin);
    await json(await f.handle(list));
    f.trace.length = 0;
    const headers = new Headers(helloReq().headers);
    headers.set("content-type", "text/plain");
    const cases = [
      [{ body: "x".repeat(LIMITS.bodyBytes + 1) }, 413],
      [{ method: "GET", body: null }, 405],
      [{ method: "DELETE", body: null }, 405],
      [{ headers }, 415],
    ] as const;
    for (const [init, status] of cases)
      await refused(f, new Request(helloReq(), init), status);
    expect(f.trace).toEqual(cases.flatMap(() => traceAuth));
  }
  f.noOps();
  const done = f.close();
  expect(f.close()).toBe(done);
  await done;
  expect(f.state).toEqual({
    person: true,
    opens: Number(enabled),
    closes: Number(enabled),
  });
});

test.each(eras)("protocol refusals in %s", async (era) => {
  const f = setup(),
    legacy = era === eras[0];
  const tap = spyOn(Server.prototype, "connect");
  try {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    for (const batch of [[message], [message, message]]) {
      const req = new Request(helloReq(era), { body: JSON.stringify(batch) });
      const res = await f.handle(req);
      await expectRpc(res, 400, -32600, "Invalid request", null);
    }
    const parse = new Request(helloReq(era), { body: "{" });
    await expectRpc(await f.handle(parse), 400, -32700, "Parse error", null);
    if (!legacy) {
      const req = rpc("subscriptions/listen", { notifications: [] }, era);
      await expectRpc(await f.handle(req), 404, -32601, "Method not found");
    }
    expect(tap).not.toHaveBeenCalled();
  } finally {
    tap.mockRestore();
  }
  const clientInfo = { name: "fixture", version: "1" };
  for (const name of [token, key]) {
    const capabilities = { experimental: { [name]: true } };
    const req = legacy
      ? rpc(
          "initialize",
          { protocolVersion: era, capabilities, clientInfo },
          era,
        )
      : rpc(
          "server/discover",
          {
            _meta: {
              "io.modelcontextprotocol/clientCapabilities": capabilities,
            },
          },
          era,
        );
    const res = await f.handle(req);
    await expectRpc(res, legacy ? 200 : 400, -32602, "Invalid params");
  }
  if (!legacy) {
    const req = rpc("server/discover", {}, era);
    req.headers.set("Mcp-Method", token);
    await expectRpc(await f.handle(req), 400, -32020, "Request rejected");
  }
  f.noOps();
  expect(f.logs).toEqual([]);
  await tool(await f.handle(helloReq(era)));
  expect(f.hello.mock.calls).toEqual([[caller, input]]);
});

function pauseBody(request: Request, signal?: AbortSignal) {
  const gate =
    Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const cancel = mock(() => undefined);
  const body = new ReadableStream(
    { pull: gate.resolve, cancel },
    { highWaterMark: 0 },
  );
  return {
    request: new Request(request, { body, signal: signal ?? null }),
    read: gate.promise,
    cancel,
  };
}

test.each(["abort", "close"])("%s settles stalled reads", async (action) => {
  const f = setup(),
    signal = new AbortController();
  const early = new Request(helloReq(), { signal: AbortSignal.abort() });
  await refused(f, early, 503);
  expect(f.trace).toEqual([]);
  const body = pauseBody(helloReq(), signal.signal);
  const pending = f.handle(body.request);
  await body.read;
  if (action === "close") await f.close();
  else signal.abort();
  expect(await json(await pending, 503)).toEqual(failure(problem()));
  expect(body.cancel).toHaveBeenCalledTimes(1);
  expect(f.trace).toEqual(traceAuth);
  f.noOps();
});

const arrivals = [...eras, ...eras.map((era) => `wait ${era}`)];
for (const how of ["abort", "close"])
  test.each(arrivals)(`late ${how} after delivery in %s`, async (item) => {
    const era = eras.find((era) => item.endsWith(era));
    const [f, signal] = [setup(), new AbortController()];
    const held = Promise.withResolvers<Server>();
    const ran = Promise.withResolvers<void>();
    const wait = mock(f.core.wait.bind(f.core));
    f.core.wait = wait;
    const register = Reflect.get(Server.prototype, "setRequestHandler");
    const tap = spyOn(Server.prototype, "setRequestHandler");
    onFixtureCleanup(() => Promise.resolve(tap.mockRestore()));
    tap.mockImplementation(function (this: Server, ...args: unknown[]) {
      const handler = args[2] as (...call: unknown[]) => unknown;
      if (args[0] === "tools/call")
        args[2] = async (...call: unknown[]) => {
          held.resolve(this);
          await pending;
          return Promise.resolve(handler(...call)).finally(ran.resolve);
        };
      return Reflect.apply(register, this, args) as unknown;
    });
    const request = item.startsWith("wait")
      ? readReq("wait", session, era)
      : helloReq(era);
    const req = new Request(request, { signal: signal.signal });
    const pending = f.handle(req);
    const server = await held.promise;
    await (how === "close" ? f.close() : signal.abort());
    expect(await json(await pending, 503)).toEqual(failure(problem()));
    await ran.promise;
    f.noOps();
    expect(wait).not.toHaveBeenCalled();
    expect(server.transport).toBeUndefined();
  });

test.each(eras)("revoked hello in %s", async (era) => {
  const f = await baseFixture(),
    { core, config } = mainFixture();
  const original = f.core.hello,
    hello = mock(original);
  const row = f.core.createToken(person.personId, "fixture", hash);
  if (!row) throw Error("Missing fixture token");
  const captured = { person: f.caller().person, tokenId: row.tokenId };
  const deps = { config: { ...config, mcp: { enabled: true } }, log: f.log };
  const remote = mount({ ...deps, core: { ...core, ...f.core, hello } });
  const value = await tool(await remote.handle(helloReq(era)));
  expect(value.ok).toBe(true);
  expect(hello).toHaveBeenCalledTimes(1);
  const bytes = new Uint8Array(await helloReq(era).arrayBuffer());
  const body = pauseBody(helloReq(era));
  const pending = remote.handle(body.request),
    stream = await body.read;
  const credentials = createCredentialStore({ ...f.deps, db: openDb(f.path) });
  expect(credentials.revokeToken(captured.tokenId)).toBe(true);
  const snapshot = () => [f.rows("sessions"), f.rows("tokens", "last_used_at")];
  const before = snapshot();
  f.advance(1);
  stream.enqueue(bytes);
  stream.close();
  expect(await json(await pending, 401)).toEqual(
    failure(problem("UNAUTHENTICATED")),
  );
  expect(hello).toHaveBeenCalledTimes(1);
  const active = f.rows("sessions", "session_id")[0]?.session_id;
  if (typeof active !== "string") throw Error("Missing fixture session");
  for (const args of [
    { host: "other" },
    { host: "other", sessionId: active },
  ] as const)
    expect(original(captured, args)).toMatchObject({
      ok: false,
      error: { code: "UNAUTHENTICATED" },
    });
  expect(snapshot()).toEqual(before);
});

const faults = [
  "token",
  "person",
  "factory",
  "fetch",
  "throw",
  "return",
  "inbox",
];
test.each(faults)("fixed INTERNAL for %s", async (fault) => {
  const f = setup(true, fault);
  const internal = {
    ok: false,
    error: { ...diagnostic, message: token, pointer: key, repair: hash },
  } as const;
  const inbox = mock<typeof f.core.inbox>(() => internal);
  f.core.inbox = inbox;
  f.hello.mockImplementation(() => {
    if (fault === "throw") throw Error(secret);
    return internal;
  });
  const reading = fault === "inbox";
  const res = await f.handle(reading ? readReq("inbox", session) : helloReq());
  const fromCore = reading || fault === "throw" || fault === "return";
  expect(fromCore ? await tool(res) : await json(res, 500)).toEqual(
    failure(diagnostic, reading ? "hub.inbox" : fromCore ? op : undefined),
  );
  expect(inbox.mock.calls).toEqual(reading ? [[caller, session]] : []);
  if (fromCore && !reading)
    expect(f.hello.mock.calls).toEqual([[caller, input]]);
  else f.noOps();
  const uuid =
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  const errorId = String(f.logs[0]?.[1]?.errorId);
  expect(errorId).toMatch(uuid);
  expect(f.logs).toEqual([["hub.remote", { errorId, code: "INTERNAL" }]]);
  const logged = JSON.stringify(f.logs);
  for (const value of [token, key, hash, hashSecret(key)])
    expect(logged).not.toContain(value);
});
