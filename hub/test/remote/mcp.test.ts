import { expect, mock, setDefaultTimeout, test } from "bun:test";
import { timingSafeEqual } from "node:crypto";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { HubError } from "../../src/contract/errors.ts";
import { HOST_KEY_PREFIX } from "../../src/contract/ids.ts";
import {
  HUB_RULES,
  HUB_RULES_NO_SLACK,
  LIMITS,
  type HelloOutput,
  type ToolEnvelope,
} from "../../src/contract/mcp.ts";
import type { LogFields } from "../../src/contract/runtime.ts";
import { hashSecret, remoteWith } from "../../src/remote/index.ts";
import { mainFixture } from "../main/main-fixture.ts";
import { eras, json, rpc, token, tool, type Era } from "./mcp-wire.ts";

setDefaultTimeout(30_000);
const person = { personId: "per_a", displayName: "Alice" };
const caller = { person, tokenId: "tok_a" };
const key = HOST_KEY_PREFIX + "b".repeat(43);
const allowed = "https://hub.example";
const input = { host: "other", projectId: "prj_one" } as const;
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
const invalid = { error: { code: "INPUT_INVALID" } };
const authenticated = ["token:" + hashSecret(token), "person"];
const failure = (error: HubError): ToolEnvelope<unknown> => ({
  op: "hub.hello",
  ok: false,
  status: "FAIL",
  warnings: [],
  error,
});

function setup(enabled = true) {
  const { core, config } = mainFixture();
  const trace: string[] = [];
  const logs: unknown[] = [];
  const seen: unknown[] = [];
  const state = { person: true, opens: 0, closes: 0 };
  const digests = {
    tokens: new Set([hashSecret(token)]),
    hosts: new Set([hashSecret(key)]),
  };
  const hello = mock(core.hello.bind(core));
  hello.mockReturnValue({ ok: true, value: output });
  core.hello = hello;
  const row = { personId: person.personId, label: "test" };
  function found(table: "token" | "host", hash: string) {
    trace.push(table + ":" + hash);
    return (table === "token" ? digests.tokens : digests.hosts).has(hash);
  }
  core.findToken = (tokenHash) =>
    found("token", tokenHash)
      ? { ...row, tokenId: caller.tokenId, tokenHash }
      : undefined;
  core.findHostKey = (keyHash) =>
    found("host", keyHash)
      ? { ...row, hostInstanceId: "hst_a", keyHash }
      : undefined;
  core.person = () => {
    trace.push("person");
    return state.person ? person : undefined;
  };
  const record = (event: string, fields?: LogFields) => {
    const { errorId, ...diagnostic } = fields ?? {};
    expect(event).toBe("hub.remote");
    expect(typeof errorId).toBe("string");
    expect(diagnostic).toEqual({ code: "INTERNAL" });
    logs.push(fields?.code);
  };
  const settings = { ...config, mcp: { enabled }, allowedOrigins: [allowed] };
  const log = { info: record, warn: record, error: record };
  const compare = mock(timingSafeEqual);
  const makeMcp: typeof createMcpHandler = (factory, options) => {
    state.opens++;
    const sdk = createMcpHandler((ctx) => {
      if (ctx.authInfo) seen.push(ctx.authInfo);
      return factory(ctx);
    }, options);
    const close = async () => {
      state.closes++;
      await sdk.close();
    };
    return { ...sdk, close };
  };
  const deps = { config: settings, core, log };
  const remote = remoteWith(deps, { compare, makeMcp });
  const send = (req: Request) => remote.handle(req);
  const reply = (req: Request, status?: number) =>
    send(req).then((res) => json(res, status));
  const call = (args: unknown, era?: Era) =>
    send(rpc("tools/call", { name: "hello", arguments: args }, era)).then(tool);
  const auth = { ...digests, trace, seen, comparisons: compare.mock.calls };
  return { remote, send, reply, call, hello, logs, state, auth };
}

test.each(eras)("hello validates raw arguments in %s", async (era) => {
  const f = setup();
  const rules = era === eras[0] ? HUB_RULES : HUB_RULES_NO_SLACK;
  const value = { ...output, rules };
  f.hello.mockReturnValue({ ok: true, value });
  const result = await f.call(input, era);
  expect(result).toEqual({
    op: "hub.hello",
    ok: true,
    status: "OK",
    warnings: [],
    result: value,
  });
  expect(f.hello.mock.calls).toEqual([[caller, input]]);
  f.hello.mockClear();
  for (const name of ["inbox", "merge", "Hello"]) {
    const res = await f.send(rpc("tools/call", { name, arguments: {} }, era));
    const error = { code: -32602, message: "Unknown tool" };
    expect(await json(res, res.status)).toMatchObject({ error });
  }
  const own = JSON.parse('{"host":"other","__proto__":null}') as object;
  expect(Object.hasOwn(own, "__proto__")).toBe(true);
  const secrets = [token, key].map(
    (name) => [{ ...input, [name]: true }, ""] as const,
  );
  const badHosts = [
    [{}, "/host"],
    [{ host: 1 }, "/host"],
  ] as const;
  const cases = [[own, ""], ...badHosts, ...secrets] as const;
  for (const [args, pointer] of cases) {
    f.auth.trace.length = 0;
    const code = "INPUT_INVALID";
    const expected = failure({ code, message: code, retry: "never", pointer });
    expect(await f.call(args, era)).toEqual(expected);
    expect(f.auth.trace).toEqual(authenticated);
  }
  expect(f.logs).toEqual([]);
  expect(f.hello).not.toHaveBeenCalled();
  await f.remote.close();
});

const hook = (bearer = "", args = {}) =>
  new Request("http://127.0.0.1/hook/mode", {
    method: "POST",
    headers: {
      authorization: "Bearer " + bearer,
      "content-type": "application/json",
    },
    body: JSON.stringify({ host: "other", hostSessionId: "s1", ...args }),
  });

test("auth refuses missing, unknown, revoked, removed and wrong-kind credentials", async () => {
  const f = setup();
  const request = (bearer = "", url?: string) =>
    rpc("tools/list", {}, eras[1], bearer, url);
  const denied = async (req: Request) => {
    const res = await f.send(req);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(req.bodyUsed).toBe(false);
    return res.text();
  };
  const missing = await denied(request());
  expect(JSON.parse(missing)).toMatchObject({
    ok: false,
    status: "FAIL",
    error: { code: "UNAUTHENTICATED" },
  });
  expect(f.auth.trace).toEqual([]);
  const unknown = token.slice(0, -1) + "z";
  const dummy = Buffer.alloc(32, 255);
  const query = request("", "http://127.0.0.1/mcp?token=" + token);
  for (const req of [request("abc"), request(unknown), query])
    expect(await denied(req)).toBe(missing);
  expect(f.auth.trace).toEqual([
    "token:" + hashSecret("abc"),
    "token:" + hashSecret(unknown),
  ]);
  expect(f.auth.comparisons[0]).toEqual([Buffer.alloc(32), dummy]);
  const lengths = f.auth.comparisons.map(([a, b]) => [a.byteLength, b]);
  expect(lengths).toEqual(Array.from({ length: 4 }, () => [32, dummy]));
  for (const name of [token, key]) {
    const res = await f.send(hook(key, { [name]: true }));
    expect(await json(res, 400)).toMatchObject({
      op: "hub.hook-mode",
      error: { code: "INPUT_INVALID", pointer: "" },
    });
  }
  const hostFailure = await denied(hook());
  for (const [personKey, hostKey] of [
    [key, token],
    ["bad-format", "bad-format"],
  ] as const) {
    const a = hashSecret(personKey),
      b = hashSecret(hostKey);
    f.auth.tokens.add(a);
    f.auth.hosts.add(b);
    f.auth.trace.length = 0;
    expect(await denied(request(personKey))).toBe(missing);
    expect(await denied(hook(hostKey))).toBe(hostFailure);
    expect(f.auth.trace).toEqual(["token:" + a, "host:" + b]);
  }
  expect(f.state.opens).toBe(0);
  await json(await f.send(request(token)));
  const authInfo = {
    token: caller.tokenId,
    clientId: person.personId,
    scopes: [],
    extra: { caller },
  };
  expect(f.auth.seen).toEqual([authInfo]);
  const stored = Buffer.from(hashSecret(token), "hex");
  expect(f.auth.comparisons.at(-1)).toEqual([stored, stored]);
  f.state.person = false;
  expect(await denied(request(token))).toBe(missing);
  f.auth.tokens.delete(hashSecret(token));
  f.state.person = true;
  expect(await denied(request(token))).toBe(missing);
  expect(f.hello).not.toHaveBeenCalled();
  expect(f.logs).toEqual([]);
  await f.remote.close();
});

test("Origin, HTTP refusals, disabled route and close", async () => {
  for (const enabled of [false, true]) {
    const f = setup(enabled);
    const list = (bearer = token) => rpc("tools/list", {}, eras[1], bearer);
    for (const bearer of ["", token]) {
      const req = list(bearer);
      req.headers.set("origin", "https://other.example");
      const error = { code: "REQUEST_NOT_ALLOWED" };
      expect(await f.reply(req, 403)).toMatchObject({ error });
      expect(req.bodyUsed).toBe(false);
    }
    expect(f.auth.trace).toEqual([]);
    if (!enabled) {
      for (const bearer of ["", token])
        expect(await f.reply(list(bearer), 404)).toMatchObject(invalid);
      expect(f.auth.trace).toEqual([]);
    } else {
      await f.reply(list());
      const request = list();
      request.headers.set("origin", allowed);
      await f.reply(request);
      f.auth.trace.length = 0;
      const headers = {
        authorization: "Bearer " + token,
        "content-type": "text/plain",
      };
      const overflow = "x".repeat(LIMITS.bodyBytes + 1);
      const cases = [
        [{ body: overflow }, 413],
        [{ method: "GET", body: null }, 405],
        [{ method: "DELETE", body: null }, 405],
        [{ headers }, 415],
      ] as const;
      for (const [init, status] of cases) {
        const req = new Request(list(), init);
        expect(await f.reply(req, status)).toMatchObject(invalid);
      }
      const expected = cases.flatMap(() => authenticated);
      expect(f.auth.trace).toEqual(expected);
    }
    expect(f.hello).not.toHaveBeenCalled();
    const closing = f.remote.close();
    expect(f.remote.close()).toBe(closing);
    await closing;
    const count = Number(enabled);
    expect([f.state.opens, f.state.closes]).toEqual([count, count]);
  }
});

const interruptions = ["abort", "close"] as const;
test.each(interruptions)("%s during body read stops hello", async (action) => {
  const f = setup();
  const cancel = new AbortController();
  const read =
    Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const body = new ReadableStream({ pull: read.resolve }, { highWaterMark: 0 });
  const params = { name: "hello", arguments: input };
  const request = rpc("tools/call", params);
  const early = new Request(rpc("tools/call", params), {
    signal: AbortSignal.abort(),
  });
  const text = await request.clone().arrayBuffer();
  expect(await f.reply(early, 503)).toMatchObject(invalid);
  expect(f.auth.trace).toEqual([]);
  const pending = f.send(new Request(request, { body, signal: cancel.signal }));
  const reader = await read.promise;
  if (action === "close") await f.remote.close();
  else cancel.abort();
  reader.enqueue(new Uint8Array(text));
  reader.close();
  expect(await json(await pending, 503)).toMatchObject(invalid);
  expect(f.auth.trace).toEqual(authenticated);
  expect(f.hello).not.toHaveBeenCalled();
  await f.remote.close();
});

test("fixed INTERNAL response and logs for thrown and returned errors", async () => {
  const f = setup(),
    hash = hashSecret(token);
  const error = {
    code: "INTERNAL",
    message: "The hub could not complete the request.",
    retry: "reconcile_first",
  } as const;
  for (const throws of [true, false]) {
    f.hello.mockImplementation(() => {
      if (throws) throw Error(token + key + hash);
      return {
        ok: false,
        error: { ...error, message: token, pointer: key, repair: hash },
      };
    });
    expect(await f.call(input)).toEqual(failure(error));
  }
  expect(f.logs).toEqual(["INTERNAL", "INTERNAL"]);
  await f.remote.close();
});
