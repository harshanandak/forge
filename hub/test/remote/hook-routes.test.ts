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

const hostKey = HOST_KEY_PREFIX + "a".repeat(43);
const wrongKey = HOST_KEY_PREFIX + "b".repeat(43);
const personToken = TOKEN_PREFIX + "c".repeat(43);
const hash = hashSecret(hostKey);
const person = { personId: "per_a", displayName: "Fixture Alpha" };
const caller = { person, hostInstanceId: "hst_a" };
const allowed = "https://hub.example.test";
setDefaultTimeout(1_000);

const mode = { host: "claude", hostSessionId: "s1" } as const;
const session = { ...mode, source: "resume", threadId: "thr_1" };
const stop = { ...mode, text: "Done." };
const inputs = { mode, session, stop };
type Route = keyof typeof inputs;
const routes = ["mode", "session", "stop"] as const;
const op = (route: Route) => "hub.hook-" + route;
const authorized = "Bearer " + hostKey;
const result = {
  mode: { mode: "normal", sessionId: "ses_a" },
  session: {
    mode: "normal",
    sessionId: "ses_a",
    unread: 0,
    unreadFromOthers: 0,
    itemIds: [],
  },
  stop: { result: "skipped" },
} as const;
const success = <T>(value: T): HubResult<T> => ({ ok: true, value });
const failure = (code: HubErrorCode): HubResult<never> => ({
  ok: false,
  error: { code, message: code, retry: "never" },
});

function setup(enabled = true) {
  const calls: unknown[][] = [];
  const logged: Array<[string, LogFields | undefined]> = [];
  const compared: [Buffer, Buffer][] = [];
  const state = { stored: hash, revoked: false, removed: false };
  const config = {
    ...configFixture(),
    hooks: { enabled },
    mcp: { enabled: false },
    allowedOrigins: [allowed],
  };
  const recordCall =
    <A extends unknown[], R>(name: string, run: (...args: A) => R) =>
    (...args: A) => {
      calls.push([name, ...args]);
      return run(...args);
    };
  const core = fakeHostCore({
    hookMode: recordCall("mode", () => success(result.mode)),
    hookSession: recordCall("session", () => success(result.session)),
  });
  core.hookStop = recordCall("stop", () =>
    Promise.resolve(success(result.stop)),
  );
  core.findHostKey = recordCall("find", (value: string) =>
    value === hash && !state.revoked
      ? {
          hostInstanceId: caller.hostInstanceId,
          personId: person.personId,
          keyHash: state.stored,
          label: "test",
        }
      : undefined,
  );
  core.person = recordCall("person", (id: string) =>
    id === person.personId && !state.removed ? person : undefined,
  );
  const record: HubLog["error"] = (event, fields) =>
    logged.push([event, fields]);
  const log = { info: record, warn: record, error: record };
  const handler = remoteWith(
    { config, core, log },
    {
      compare(left, right) {
        compared.push([left, right]);
        return timingSafeEqual(left, right);
      },
    },
  );
  return {
    handle: (request: Request) => handler.handle(request),
    close: () => handler.close(),
    core,
    state,
    calls,
    logged,
    compared,
  };
}

function post(route: Route, init: RequestInit = {}) {
  const headers = new Headers({
    authorization: authorized,
    "content-type": "application/json",
  });
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  return new Request("http://127.0.0.1" + HOOK_PATHS[route], {
    method: "POST",
    body: JSON.stringify(inputs[route]),
    ...init,
    headers,
  });
}

function denied(code: HubErrorCode, route?: Route, pointer?: string) {
  const error = {
    code,
    message: code,
    retry: "never",
    ...(pointer === undefined ? {} : { pointer }),
  };
  return JSON.stringify(
    route
      ? { op: op(route), ok: false, status: "FAIL", error, warnings: [] }
      : { ok: false, error, status: "FAIL" },
  );
}

async function expectRefusal(
  res: Response,
  status: number,
  code: HubErrorCode,
  route?: Route,
  pointer?: string,
) {
  expect(res.status).toBe(status);
  expect(await res.text()).toBe(denied(code, route, pointer));
}

const schemaCases: Record<Route, readonly [unknown, string][]> = {
  mode: [
    [{ hostSessionId: "s1" }, "/host"],
    [{ host: "claude" }, "/hostSessionId"],
  ],
  session: [
    [{ ...session, source: "boot" }, "/source"],
    [mode, "/source"],
    [{ ...session, threadId: "" }, "/threadId"],
    [{ ...session, threadId: "a".repeat(257) }, "/threadId"],
  ],
  stop: [
    [mode, "/text"],
    [{ ...stop, text: "" }, "/text"],
    [{ ...stop, text: "a".repeat(HOOK_STOP_TEXT_MAX + 1) }, "/text"],
  ],
};

for (const route of routes) {
  test(route + " dispatches the exact host and validated input", async () => {
    const { handle, calls } = setup();
    for (const origin of [undefined, allowed]) {
      const req = post(route);
      if (origin) req.headers.set("origin", origin);
      const res = await handle(req);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        op: op(route),
        ok: true,
        status: "OK",
        result: result[route],
        warnings: [],
      });
    }
    const invoked = [
      ["find", hash],
      ["person", person.personId],
      [route, caller, inputs[route]],
    ];
    expect(calls).toEqual([...invoked, ...invoked]);
  });

  test(route + " refuses invalid credentials with fixed bytes", async () => {
    const { handle, calls, logged } = setup();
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
      else if (auth === "duplicate")
        req.headers.append("authorization", authorized);
      else req.headers.set("authorization", auth);
      const res = await handle(req);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      await expectRefusal(res, 401, "UNAUTHENTICATED", route);
      expect(req.bodyUsed).toBe(false);
    }
    expect(calls.every(([name]) => name === "find")).toBe(true);
    expect(logged).toEqual([]);
  });

  test(route + " rejects invalid hook requests", async () => {
    const { handle, calls, logged } = setup();
    const invalid: readonly [unknown, string][] = [
      [null, ""],
      [[], ""],
      ["text", ""],
      [{ ...inputs[route], [personToken]: hostKey }, ""],
      [{ ...inputs[route], [hostKey]: true }, ""],
      [{ ...inputs[route], host: "vim" }, "/host"],
      [{ ...inputs[route], hostSessionId: "" }, "/hostSessionId"],
      [{ ...inputs[route], hostSessionId: "a".repeat(257) }, "/hostSessionId"],
      ...schemaCases[route],
    ];
    const transport: readonly [RequestInit, number, string?][] = [
      [{ method: "GET", body: null }, 405],
      [{ method: "PUT" }, 405],
      [{ headers: { "content-type": "text/plain" } }, 415],
      [{ headers: { "content-length": String(LIMITS.bodyBytes + 1) } }, 413],
      [{ body: "\u00e9".repeat(LIMITS.bodyBytes / 2 + 1) }, 413],
      [{ body: new Uint8Array([255]) }, 400],
      [{ body: "{" }, 400],
    ];
    const cases = invalid.map(
      ([value, pointer]) =>
        [{ body: JSON.stringify(value) }, 400, pointer] as const,
    );
    for (const [init, status, pointer] of [...transport, ...cases]) {
      const res = await handle(post(route, init));
      await expectRefusal(res, status, "INPUT_INVALID", route, pointer);
    }
    expect(calls.every(([name]) => name === "find" || name === "person")).toBe(
      true,
    );
    expect(logged).toEqual([]);
  });
}

test("host authentication requires the stored digest and a current person", async () => {
  const { handle, state, calls, compared } = setup();
  const stored = Buffer.from(hash, "hex");
  expect((await handle(post("mode"))).status).toBe(200);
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
    const res = await handle(post("mode"));
    await expectRefusal(res, 401, "UNAUTHENTICATED", "mode");
  }
  const missing = post("mode");
  missing.headers.delete("authorization");
  expect((await handle(missing)).status).toBe(401);
  expect(compared).toEqual([
    [stored, Buffer.alloc(32)],
    ...Array.from({ length: 3 }, (): [Buffer, Buffer] => [
      stored,
      Buffer.alloc(32, 255),
    ]),
    [stored, stored],
    [Buffer.alloc(32), Buffer.alloc(32, 255)],
  ]);
  expect(calls).toEqual([
    ...Array.from({ length: 5 }, () => ["find", hash]),
    ["person", person.personId],
  ]);
});

test("handler checks Origin before authentication or body work and blocks disabled hooks", async () => {
  for (const enabled of [true, false]) {
    const { handle, calls } = setup(enabled);
    for (const route of routes) {
      for (const credential of [authorized, ""]) {
        const req = post(route, {
          headers: {
            origin: "https://other.example.test",
            authorization: credential,
          },
        });
        await expectRefusal(await handle(req), 403, "REQUEST_NOT_ALLOWED");
        expect(req.bodyUsed).toBe(false);
      }
      if (!enabled) {
        for (const credential of ["", "garbage", "Bearer " + hostKey]) {
          const req = post(route, { headers: { authorization: credential } });
          await expectRefusal(await handle(req), 503, "BLOCK_DISABLED", route);
          expect(req.bodyUsed).toBe(false);
        }
      }
    }
    expect(calls).toEqual([]);
  }
});

test("unknown paths refuse and repeated close prevents new hook dispatch", async () => {
  const { handle, close, calls } = setup();
  for (const path of ["/mcp", "/hook/prompt", "/hook/mode/"]) {
    const res = await handle(new Request("http://127.0.0.1" + path));
    await expectRefusal(res, 404, "INPUT_INVALID");
  }
  expect((await handle(post("mode"))).status).toBe(200);
  calls.length = 0;
  const closing = close();
  expect(close()).toBe(closing);
  await closing;
  expect((await handle(post("mode"))).status).toBe(503);
  expect(calls).toEqual([]);
});

test("core results retain hook operation identity and HTTP status", async () => {
  const { handle, core } = setup();
  core.hookSession = () => failure("SESSION_UNKNOWN");
  core.hookMode = () => failure("INTERNAL");
  core.hookStop = () => Promise.resolve(failure("CHAT_UNAVAILABLE"));
  for (const [route, status, code] of [
    ["session", 404, "SESSION_UNKNOWN"],
    ["mode", 500, "INTERNAL"],
    ["stop", 503, "CHAT_UNAVAILABLE"],
  ] as const) {
    await expectRefusal(await handle(post(route)), status, code, route);
  }
  for (const outcome of ["posted", "held"] as const) {
    core.hookStop = (...args) => {
      expect(args).toEqual([caller, stop]);
      return Promise.resolve(success({ result: outcome }));
    };
    const res = await handle(post("stop"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      op: op("stop"),
      result: { result: outcome },
    });
  }
});

test("exceptions produce fixed INTERNAL responses and log fields", async () => {
  const { handle, core, logged } = setup();
  const exampleError = new Error(hostKey + hash + personToken);
  const fail = () => {
    throw exampleError;
  };
  core.hookMode = fail;
  core.hookSession = fail;
  core.hookStop = () => Promise.reject(exampleError);
  for (const route of routes) {
    const res = await handle(post(route));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      op: op(route),
      ok: false,
      status: "FAIL",
      error: {
        code: "INTERNAL",
        message: "The hub could not complete the request.",
        retry: "reconcile_first",
      },
      warnings: [],
    });
  }
  expect(logged).toHaveLength(routes.length);
  for (const [event, fields] of logged) {
    const { errorId, ...rest } = fields ?? {};
    expect(event).toBe("hub.remote");
    expect(typeof errorId === "string" && /^[0-9a-f-]{36}$/.test(errorId)).toBe(
      true,
    );
    expect(rest).toEqual({ code: "INTERNAL" });
  }
});
