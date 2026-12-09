import { expect, setDefaultTimeout, test } from "bun:test";
import {
  createNodeSyncSocketFactory,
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

test("the runtime socket receives the bearer in authorization while the control surface exposes no write", () => {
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
  expect("send" in control).toBe(false);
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
