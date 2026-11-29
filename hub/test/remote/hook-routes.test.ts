import { expect, setDefaultTimeout, test } from "bun:test";
import { timingSafeEqual } from "node:crypto";
import type { HubResult } from "../../src/contract/core.ts";
import type { HubErrorCode } from "../../src/contract/errors.ts";
import { HOOK_PATHS, HOOK_STOP_TEXT_MAX } from "../../src/contract/hooks.ts";
import { HOST_KEY_PREFIX, TOKEN_PREFIX } from "../../src/contract/ids.ts";
import { LIMITS } from "../../src/contract/mcp.ts";
import type { HubLog, LogFields } from "../../src/contract/runtime.ts";
import { hashSecret, remoteWith } from "../../src/remote/index.ts";
import { fakeHostCore } from "../core/base-fakes.ts";
import { configFixture } from "../core/config-fixture.ts";

setDefaultTimeout(1_000);
const hostKey = HOST_KEY_PREFIX + "a".repeat(43);
const wrongKey = HOST_KEY_PREFIX + "b".repeat(43);
const personToken = TOKEN_PREFIX + "c".repeat(43);
const hash = hashSecret(hostKey);
const person = { personId: "per_a", displayName: "Fixture Alpha" };
const caller = { person, hostInstanceId: "hst_a" };
const keyRow = { ...caller, personId: person.personId, label: "test" };
const origin = "http://127.0.0.1";
const allowed = "https://hub.example.test";
const mode = { host: "claude", hostSessionId: "s1" } as const;
const session = { ...mode, source: "resume", threadId: "thr_1" };
const stop = { ...mode, text: "Done." };
const inputs = { mode, session, stop };
const routes = ["mode", "session", "stop"] as const;
type Route = (typeof routes)[number];
const op = (route: Route) => "hub.hook-" + route;
const bearer = "Bearer " + hostKey;
const lookup = [
  ["find", hash],
  ["person", person.personId],
];
const envelope = (route: Route, payload: object, ok = false) => ({
  op: op(route),
  ok,
  status: ok ? "OK" : "FAIL",
  ...payload,
  warnings: [],
});
const normal = { mode: "normal", sessionId: "ses_a" } as const;
const result = {
  mode: normal,
  session: { ...normal, unread: 0, unreadFromOthers: 0, itemIds: [] },
  stop: { result: "skipped" },
} as const;
const ok = <T>(value: T): HubResult<T> => ({ ok: true, value });
const failure = (code: HubErrorCode): HubResult<never> => ({
  ok: false,
  error: { code, message: code, retry: "never" },
});
const diagnostic = {
  code: "INTERNAL",
  message: "The hub could not complete the request.",
  retry: "reconcile_first",
};
const privateDetails = { message: hostKey, pointer: hash, repair: personToken };

function setup(enabled = true) {
  const calls: unknown[][] = [];
  const logged: [string, LogFields | undefined][] = [];
  const compared: [Buffer, Buffer][] = [];
  const state = { stored: hash, revoked: false, removed: false };
  const record =
    <A extends unknown[], R>(name: string, run: (...args: A) => R) =>
    (...args: A) => {
      calls.push([name, ...args]);
      return run(...args);
    };
  const core = fakeHostCore({
    hookMode: record("mode", () => ok(result.mode)),
    hookSession: record("session", () => ok(result.session)),
  });
  core.hookStop = record("stop", () => Promise.resolve(ok(result.stop)));
  core.findHostKey = record("find", (value: string) =>
    value === hash && !state.revoked
      ? { ...keyRow, keyHash: state.stored }
      : undefined,
  );
  core.person = record("person", (id: string) =>
    id === person.personId && !state.removed ? person : undefined,
  );
  const logEvent: HubLog["error"] = (event, fields) =>
    logged.push([event, fields]);
  const config = {
    ...configFixture(),
    hooks: { enabled },
    mcp: { enabled: false },
    allowedOrigins: [allowed],
  };
  const log = { info: logEvent, warn: logEvent, error: logEvent };
  const compare = (left: Buffer, right: Buffer) => {
    compared.push([left, right]);
    return timingSafeEqual(left, right);
  };
  const handler = remoteWith({ config, core, log }, { compare });
  const handle = (req: Request) => handler.handle(req);
  const send = (route: Route, init?: RequestInit) => handle(post(route, init));
  const close = () => handler.close();
  return { handle, send, close, core, state, calls, logged, compared };
}

function post(route: Route, init: RequestInit = {}) {
  const headers = new Headers({
    authorization: bearer,
    "content-type": "application/json",
  });
  for (const [name, value] of new Headers(init.headers))
    headers.set(name, value);
  return new Request(origin + HOOK_PATHS[route], {
    method: "POST",
    body: JSON.stringify(inputs[route]),
    ...init,
    headers,
  });
}

async function denied(
  res: Response,
  status: number,
  route?: Route,
  code: HubErrorCode = "INPUT_INVALID",
  pointer?: string,
) {
  const problem = { code, message: code, retry: "never" };
  const known = code === "INTERNAL" ? diagnostic : problem;
  const error = pointer === undefined ? known : { ...known, pointer };
  const body = route
    ? envelope(route, { error })
    : { ok: false, error, status: "FAIL" };
  const text = await res.text();
  expect(res.status).toBe(status);
  expect(text).toBe(JSON.stringify(body));
  if (code === "INTERNAL")
    for (const value of Object.values(privateDetails))
      expect(text).not.toContain(value);
}

const longId = "a".repeat(257);
const schema = {
  mode: [
    [{ hostSessionId: "s1" }, "/host"],
    [{ host: "claude" }, "/hostSessionId"],
  ],
  session: [
    [{ ...session, source: "boot" }, "/source"],
    [mode, "/source"],
    [{ ...session, threadId: "" }, "/threadId"],
    [{ ...session, threadId: longId }, "/threadId"],
  ],
  stop: [
    [mode, "/text"],
    [{ ...stop, text: "" }, "/text"],
    [{ ...stop, text: "a".repeat(HOOK_STOP_TEXT_MAX + 1) }, "/text"],
  ],
} as const;
const transport: readonly [RequestInit, number, string?][] = [
  [{ method: "GET", body: null }, 405],
  [{ method: "PUT" }, 405],
  [{ headers: { "content-type": "text/plain" } }, 415],
  [{ headers: { "content-length": String(LIMITS.bodyBytes + 1) } }, 413],
  [{ body: "\u00e9".repeat(LIMITS.bodyBytes / 2 + 1) }, 413],
  [{ body: new Uint8Array([255]) }, 400],
  [{ body: "{" }, 400],
];

test.each(routes)("%s passes host and input", async (route) => {
  const { handle, calls } = setup();
  for (const value of [undefined, allowed]) {
    const req = post(route);
    if (value) req.headers.set("origin", value);
    const res = await handle(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      envelope(route, { result: result[route] }, true),
    );
  }
  const invoked = [...lookup, [route, caller, inputs[route]]];
  expect(calls).toEqual([...invoked, ...invoked]);
});

test.each(routes)("%s refuses invalid credentials and input", async (route) => {
  const { handle, send, calls, logged } = setup();
  for (const auth of [
    undefined,
    "",
    "Basic fixture",
    "Bearer " + personToken,
    "Bearer " + wrongKey,
    "duplicate",
  ]) {
    const req = post(route);
    if (auth === undefined) req.headers.delete("authorization");
    else if (auth === "duplicate") req.headers.append("authorization", bearer);
    else req.headers.set("authorization", auth);
    const res = await handle(req);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    await denied(res, 401, route, "UNAUTHENTICATED");
    expect(req.bodyUsed).toBe(false);
  }
  expect(calls.every(([name]) => name === "find")).toBe(true);
  expect(logged).toEqual([]);
  calls.length = 0;
  const input = inputs[route];
  const invalid = [
    [null, ""],
    [[], ""],
    ["text", ""],
    [{ ...input, [personToken]: hostKey }, ""],
    [{ ...input, [hostKey]: true }, ""],
    [{ ...input, host: "vim" }, "/host"],
    [{ ...input, hostSessionId: "" }, "/hostSessionId"],
    [{ ...input, hostSessionId: longId }, "/hostSessionId"],
    ...schema[route],
  ] as const;
  const cases = invalid.map(
    ([value, ptr]) => [{ body: JSON.stringify(value) }, 400, ptr] as const,
  );
  for (const [init, status, ptr] of [...transport, ...cases])
    await denied(await send(route, init), status, route, "INPUT_INVALID", ptr);
  const authOnly = calls.every(
    ([name]) => name === "find" || name === "person",
  );
  expect(authOnly).toBe(true);
  expect(logged).toEqual([]);
});

test("host authentication requires the stored digest and a current person", async () => {
  const { handle, send, state, calls, compared } = setup();
  const stored = Buffer.from(hash, "hex");
  const dummy = Buffer.alloc(32, 255);
  expect((await send("mode")).status).toBe(200);
  expect(compared.pop()).toEqual([stored, stored]);
  calls.length = 0;
  for (const change of [
    { stored: "0".repeat(64) },
    { stored: "malformed" },
    { stored: hash + "\n" },
    { stored: hash, revoked: true },
    { revoked: false, removed: true },
  ]) {
    Object.assign(state, change);
    await denied(await send("mode"), 401, "mode", "UNAUTHENTICATED");
  }
  const missing = post("mode");
  missing.headers.delete("authorization");
  expect((await handle(missing)).status).toBe(401);
  expect(compared).toEqual([
    [stored, Buffer.alloc(32)],
    [stored, dummy],
    [stored, dummy],
    [stored, dummy],
    [stored, stored],
    [Buffer.alloc(32), dummy],
  ]);
  expect(calls).toEqual([
    ...Array.from({ length: 5 }, () => ["find", hash]),
    ["person", person.personId],
  ]);
});

test("Origin, disabled and already-aborted requests refuse before auth and body work", async () => {
  for (const enabled of [true, false]) {
    const { handle, calls } = setup(enabled);
    for (const route of routes) {
      for (const authorization of [bearer, ""]) {
        const req = post(route, {
          headers: { origin: "https://other.example.test", authorization },
        });
        await denied(await handle(req), 403, route, "REQUEST_NOT_ALLOWED");
        expect(req.bodyUsed).toBe(false);
      }
      if (!enabled) {
        for (const authorization of ["", "garbage", bearer]) {
          const req = post(route, { headers: { authorization } });
          await denied(await handle(req), 503, route, "BLOCK_DISABLED");
          expect(req.bodyUsed).toBe(false);
        }
      } else {
        const req = post(route, { signal: AbortSignal.abort() });
        await denied(await handle(req), 503, route);
        expect(req.bodyUsed).toBe(false);
      }
    }
    expect(calls).toEqual([]);
  }
});

test("unknown paths refuse and repeated close prevents new hook dispatch", async () => {
  const { handle, send, close, calls } = setup();
  for (const path of ["/mcp", "/hook/prompt", "/hook/mode/"])
    await denied(await handle(new Request(origin + path)), 404);
  expect((await send("mode")).status).toBe(200);
  calls.length = 0;
  const closing = close();
  expect(close()).toBe(closing);
  await closing;
  for (const route of routes) await denied(await send(route), 503, route);
  expect(calls).toEqual([]);
});

const actions = ["close", "abort"] as const;
test.each(actions)("%s while reading blocks core", async (action) => {
  const { handle, close, calls } = setup();
  const abort = new AbortController();
  const read =
    Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const body = new ReadableStream({ pull: read.resolve }, { highWaterMark: 0 });
  const response = handle(post("session", { body, signal: abort.signal }));
  const reader = await read.promise;
  if (action === "close") await close();
  else abort.abort();
  reader.enqueue(new TextEncoder().encode(JSON.stringify(session)));
  reader.close();
  await denied(await response, 503, "session");
  expect(calls).toEqual(lookup);
});

test("core results retain hook operation identity and HTTP status", async () => {
  const { send, core } = setup();
  core.hookSession = () => failure("SESSION_UNKNOWN");
  core.hookStop = () => Promise.resolve(failure("CHAT_UNAVAILABLE"));
  await denied(await send("session"), 404, "session", "SESSION_UNKNOWN");
  await denied(await send("stop"), 503, "stop", "CHAT_UNAVAILABLE");
  for (const outcome of ["posted", "held"] as const) {
    core.hookStop = (...args) => {
      expect(args).toEqual([caller, stop]);
      return Promise.resolve(ok({ result: outcome }));
    };
    const res = await send("stop");
    expect(res.status).toBe(200);
    const expected = { op: op("stop"), result: { result: outcome } };
    expect(await res.json()).toMatchObject(expected);
  }
});

test("thrown and returned errors use fixed INTERNAL responses and log fields", async () => {
  const { send, core, logged } = setup();
  const error = new Error(hostKey + hash + personToken);
  core.hookMode = core.hookSession = () => {
    throw error;
  };
  core.hookStop = () => Promise.reject(error);
  for (const route of routes)
    await denied(await send(route), 500, route, "INTERNAL");
  core.hookMode = () => ({
    ok: false,
    error: { code: "INTERNAL", retry: "safe", ...privateDetails },
  });
  await denied(await send("mode"), 500, "mode", "INTERNAL");
  expect(logged).toHaveLength(4);
  for (const [event, fields] of logged) {
    const { errorId, ...rest } = fields ?? {};
    expect(event).toBe("hub.remote");
    const matches =
      typeof errorId === "string" && /^[0-9a-f-]{36}$/.test(errorId);
    expect(matches).toBe(true);
    expect(rest).toEqual({ code: "INTERNAL" });
  }
});
