import { expect, setDefaultTimeout, test } from "bun:test";
import {
  createNodeSyncSocketFactory,
  probeSyncRefusal,
  type NodeSyncSocketEvent,
} from "../../../src/adapters/http/sync-socket.ts";
import type {
  SyncSocketClose,
  SyncSocketEvents,
} from "../../../src/ports/sync-socket.ts";

setDefaultTimeout(30_000);

const TOKEN = `fct_${"0".repeat(16)}.${"A".repeat(43)}`;
const URL = "wss://cloud.example.test/p/forge/sync";

type Listener = (event: NodeSyncSocketEvent) => void;

function nativeSocket() {
  const listeners = new Map<string, Listener[]>();
  const socket = {
    binaryType: "blob",
    readyState: 0,
    closeCalls: 0,
    sent: [] as string[],
    send(data: string) {
      socket.sent.push(data);
    },
    close() {
      socket.closeCalls += 1;
      socket.readyState = 3;
    },
    addEventListener(
      type: "open" | "message" | "close" | "error",
      listener: Listener,
    ) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    fire(
      type: "open" | "message" | "close" | "error",
      event: NodeSyncSocketEvent = {},
    ) {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
  return socket;
}

function events() {
  const closes: SyncSocketClose[] = [];
  const frames: unknown[] = [];
  let opens = 0;
  const sink: SyncSocketEvents = {
    open() {
      opens += 1;
    },
    frame(data) {
      frames.push(data);
    },
    close(close) {
      closes.push(close);
    },
  };
  return {
    sink,
    closes,
    frames,
    opens: () => opens,
  };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

type ProbeRequest = Parameters<typeof probeSyncRefusal>[2];

interface ProbeResponseDouble {
  readonly statusCode: number;
  resumeCalls: number;
  destroyCalls: number;
  resume(): void;
  destroy(): void;
}

interface ProbeRequestDouble {
  destroyCalls: number;
  inactivityMs: number | undefined;
  on(type: string, listener: () => void): ProbeRequestDouble;
  setTimeout(ms: number, callback: () => void): ProbeRequestDouble;
  end(): void;
  destroy(): void;
  fire(type: "close" | "error"): void;
}

function probeRequestDouble(status?: number) {
  const response: ProbeResponseDouble = {
    statusCode: status ?? 0,
    resumeCalls: 0,
    destroyCalls: 0,
    resume() {
      response.resumeCalls += 1;
    },
    destroy() {
      response.destroyCalls += 1;
    },
  };
  const listeners = new Map<string, (() => void)[]>();
  const req: ProbeRequestDouble = {
    destroyCalls: 0,
    inactivityMs: undefined,
    on(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      return req;
    },
    setTimeout(ms) {
      req.inactivityMs = ms;
      return req;
    },
    end() {
      return undefined;
    },
    destroy() {
      req.destroyCalls += 1;
    },
    fire(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
  const request = ((
    _target: URL,
    _options: unknown,
    callback: (response: ProbeResponseDouble) => void,
  ) => {
    if (status !== undefined) callback(response);
    return req;
  }) as unknown as ProbeRequest;
  return { request, req, response };
}

async function withinSecond<T>(promise: Promise<T>): Promise<T | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"pending">((resolve) => {
        timer = setTimeout(() => resolve("pending"), 1000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test("the refusal probe settles when its total deadline expires", async () => {
  const probe = probeRequestDouble();
  const outcome = await withinSecond(
    probeSyncRefusal(
      {
        url: URL,
        bearer: TOKEN,
        signal: new AbortController().signal,
      },
      20,
      probe.request,
    ),
  );
  expect(outcome).toBeUndefined();
  expect(probe.req.destroyCalls).toBe(1);
  expect(probe.req.inactivityMs).toBeUndefined();
});

test("the refusal probe settles when the request closes without an answer", async () => {
  const probe = probeRequestDouble();
  const refusal = probeSyncRefusal(
    {
      url: URL,
      bearer: TOKEN,
      signal: new AbortController().signal,
    },
    5000,
    probe.request,
  );
  probe.req.fire("close");
  expect(await withinSecond(refusal)).toBeUndefined();
});

test("the refusal probe destroys a response after reading its status", async () => {
  const probe = probeRequestDouble(429);
  const refusal = await probeSyncRefusal(
    {
      url: URL,
      bearer: TOKEN,
      signal: new AbortController().signal,
    },
    1000,
    probe.request,
  );
  expect(refusal).toEqual({ status: 429 });
  expect(probe.response.resumeCalls).toBe(0);
  expect(probe.response.destroyCalls).toBe(1);
});

test("the runtime socket receives the bearer in authorization and forwards text frames from the control", () => {
  const native = nativeSocket();
  let seenUrl = "";
  let seenBearer = "";
  const factory = createNodeSyncSocketFactory({
    createSocket: (url, bearer) => {
      seenUrl = url;
      seenBearer = bearer;
      return native;
    },
    probe: () => Promise.resolve(undefined),
  });
  const recorder = events();
  const control = factory.open({
    url: URL,
    bearer: TOKEN,
    events: recorder.sink,
  });
  expect(seenUrl).toBe(URL);
  expect(seenUrl).not.toContain(TOKEN);
  expect(seenBearer).toBe(TOKEN);
  control.send('{"type":"hello","epoch":"","head":0}');
  expect(native.sent).toEqual(['{"type":"hello","epoch":"","head":0}']);
  native.fire("open");
  native.fire("message", { data: "frame" });
  expect(recorder.opens()).toBe(1);
  expect(recorder.frames).toEqual(["frame"]);
  control.close();
  expect(native.closeCalls).toBe(1);
  native.fire("close", { code: 1000, reason: "bye" });
  expect(recorder.closes).toEqual([]);
});

test("a pre-upgrade close is enriched with the plain HTTP refusal", async () => {
  const native = nativeSocket();
  const factory = createNodeSyncSocketFactory({
    createSocket: () => native,
    probe: () => Promise.resolve({ status: 401, code: "AUTH_REVOKED" }),
  });
  const recorder = events();
  factory.open({ url: URL, bearer: TOKEN, events: recorder.sink });
  native.fire("close", { code: 1006, reason: "" });
  await flush();
  expect(recorder.closes).toEqual([
    {
      code: 1006,
      reason: "",
      refusal: { status: 401, code: "AUTH_REVOKED" },
    },
  ]);
});

test("a post-open transport close does not probe the server again", async () => {
  const native = nativeSocket();
  let probes = 0;
  const factory = createNodeSyncSocketFactory({
    createSocket: () => native,
    probe: () => {
      probes += 1;
      return Promise.resolve({ status: 401 });
    },
  });
  const recorder = events();
  factory.open({ url: URL, bearer: TOKEN, events: recorder.sink });
  native.fire("open");
  native.fire("close", { code: 1006, reason: "" });
  await flush();
  expect(probes).toBe(0);
  expect(recorder.closes).toEqual([{ code: 1006, reason: "" }]);
});

test("a probe failure is swallowed without exposing the bearer", async () => {
  const native = nativeSocket();
  const factory = createNodeSyncSocketFactory({
    createSocket: () => native,
    probe: () => Promise.reject(new Error(`probe saw ${TOKEN}`)),
  });
  const recorder = events();
  factory.open({ url: URL, bearer: TOKEN, events: recorder.sink });
  native.fire("close", { code: 1006, reason: "" });
  await flush();
  expect(recorder.closes).toEqual([{ code: 1006, reason: "" }]);
  expect(JSON.stringify(recorder.closes)).not.toContain(TOKEN);
});

test("a synchronously throwing probe still forwards the bare close", async () => {
  const native = nativeSocket();
  const factory = createNodeSyncSocketFactory({
    createSocket: () => native,
    probe: () => {
      throw new Error("probe seam failed");
    },
  });
  const recorder = events();
  factory.open({ url: URL, bearer: TOKEN, events: recorder.sink });
  native.fire("close", { code: 1006, reason: "" });
  await flush();
  expect(recorder.closes).toEqual([{ code: 1006, reason: "" }]);
});

test("native hello send failures reach the caller for reconnect", () => {
  const native = nativeSocket();
  native.send = () => {
    throw new Error("send failed");
  };
  const control = createNodeSyncSocketFactory({
    createSocket: () => native,
  }).open({
    url: URL,
    bearer: TOKEN,
    events: events().sink,
  });
  native.fire("open");
  expect(() => control.send("hello")).toThrow("send failed");
});

test("a sign-in refusal retries the upgrade once with fresh device proof", async () => {
  const sockets = [nativeSocket(), nativeSocket()];
  const bindings: (string | undefined)[] = [];
  const observed = events();
  createNodeSyncSocketFactory({
    createSocket: (_url, _token, binding) => {
      bindings.push(binding);
      return sockets[bindings.length - 1]!;
    },
    probe: () => Promise.resolve({ status: 403, code: "SIGN_IN_REQUIRED" }),
  }).open({
    url: URL,
    bearer: TOKEN,
    binding: () => Promise.resolve("signed"),
    events: observed.sink,
  });
  sockets[0]!.fire("close", { code: 1006 });
  await flush();
  expect(bindings).toEqual([undefined, "signed"]);
  sockets[1]!.fire("close", { code: 1006 });
  await flush();
  expect(bindings).toHaveLength(2);
  expect(observed.closes[0]?.refusal?.status).toBe(403);
});
