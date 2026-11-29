import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { T3Change } from "../../src/contract/t3.ts";
import { createT3Reader, type T3Transport } from "../../src/remote/t3.ts";

const timeout = 30_000;
const thread = "thread-fixture";
const token = "fixture-read-credential";
const ticket = "fixture-one-use-ticket";
const address = "ws://127.0.0.1:3776";
const [, ...frames] = readFileSync(
  new URL("../fixtures/t3/thread.jsonl", import.meta.url),
  "utf8",
)
  .trim()
  .split(/\r?\n/);

class Socket extends EventTarget {
  readonly messages: unknown[] = [];

  send(data: string): void {
    this.messages.push(JSON.parse(data) as unknown);
  }

  close(): void {}

  frame(data: string): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

function transport(ticketStatus = 200, upgradeStatus = 101) {
  const requests: {
    method: string | undefined;
    path: string;
    authorized: boolean;
    redirect: RequestInit["redirect"];
  }[] = [];
  const opened = Promise.withResolvers<Socket>();
  const probes: {
    path: string;
    protocol: string | null;
    hasTicket: boolean;
  }[] = [];
  const script: T3Transport = {
    fetch: (url, init) => {
      requests.push({
        method: init.method,
        path: url.pathname,
        authorized:
          new Headers(init.headers).get("authorization") === "Bearer " + token,
        redirect: init.redirect,
      });
      return Promise.resolve(
        Response.json(
          { ticket, expiresAt: "2026-11-29T00:00:00Z" },
          { status: ticketStatus },
        ),
      );
    },
    open: (url) => {
      expect(url.pathname).toBe("/ws");
      expect(url.searchParams.get("orchestrationProtocol")).toBe("2");
      expect(url.searchParams.get("wsTicket") === ticket).toBe(true);
      const socket = new Socket();
      queueMicrotask(() => {
        socket.dispatchEvent(new Event("open"));
        opened.resolve(socket);
      });
      return socket;
    },
    probe: (url) => {
      probes.push({
        path: url.pathname,
        protocol: url.searchParams.get("orchestrationProtocol"),
        hasTicket: url.searchParams.has("wsTicket"),
      });
      return Promise.resolve(upgradeStatus);
    },
  };
  return { script, requests, opened, probes };
}

test(
  "T3 subscribe sends a ticketed Effect RPC request and acknowledges replay chunks",
  async () => {
    const f = transport();
    const reader = createT3Reader(address, token, f.script);
    expect(reader).toBeDefined();
    const ready = Promise.withResolvers<void>();
    const seen: T3Change[] = [];
    const controller = new AbortController();
    const read = reader!.subscribe(thread, 3, controller.signal, (change) => {
      seen.push(change);
      if (change.kind === "synchronized") ready.resolve();
      return Promise.resolve();
    });
    try {
      const socket = await Promise.race([
        f.opened.promise,
        read.then(() => undefined),
      ]);
      expect(socket).toBeDefined();
      expect(socket!.messages[0]).toEqual({
        _tag: "Request",
        id: "0",
        tag: "orchestration.subscribeThread",
        headers: [],
        payload: {
          threadId: thread,
          afterSequence: 3,
          requestCompletionMarker: true,
        },
      });
      for (const frame of frames.slice(2, -1)) socket!.frame(frame);
      await ready.promise;
      await Promise.resolve();
      expect(seen).toEqual([
        expect.objectContaining({
          sequence: 5,
          event: expect.objectContaining({ type: "turn-item.updated" }),
        }),
        expect.objectContaining({
          sequence: 8,
          event: expect.objectContaining({ type: "run.updated" }),
        }),
        expect.objectContaining({ sequence: 9 }),
        expect.objectContaining({ sequence: 10 }),
        { kind: "synchronized" },
      ]);
      expect(
        socket!.messages.filter(
          (message) =>
            JSON.stringify(message) === '{"_tag":"Ack","requestId":"0"}',
        ),
      ).toHaveLength(2);
      expect(f.requests).toEqual([
        {
          method: "POST",
          path: "/api/auth/websocket-ticket",
          authorized: true,
          redirect: "error",
        },
      ]);
    } finally {
      controller.abort();
      await read;
    }
  },
  timeout,
);

for (const status of [401, 403, 426, 502]) {
  test(
    "T3 classifies HTTP " + status + " without surfacing credentials",
    async () => {
      const f = transport(status === 426 ? 200 : status, status);
      const open = f.script.open;
      const reader = createT3Reader(address, token, {
        ...f.script,
        open(url) {
          const socket = open(url) as Socket;
          queueMicrotask(() => socket.dispatchEvent(new Event("error")));
          return socket;
        },
      });
      expect(reader).toBeDefined();
      const seen: T3Change[] = [];
      const outcome = await reader!.subscribe(
        thread,
        0,
        new AbortController().signal,
        (change) => {
          seen.push(change);
          return Promise.resolve();
        },
      );
      expect(outcome).toBe(
        status === 426 ? "protocol" : status === 502 ? "disconnect" : "auth",
      );
      expect(seen).toEqual([]);
      expect(f.probes).toEqual(
        status === 426
          ? [{ path: "/ws", protocol: "2", hasTicket: false }]
          : [],
      );
      const trace = JSON.stringify({ outcome, probes: f.probes, seen });
      expect(trace).not.toContain(ticket);
      expect(trace).not.toContain(token);
    },
    timeout,
  );
}

test(
  "T3 enforces TLS for non-loopback and rejects URL credentials, query and fragments",
  () => {
    for (const url of [
      "ws://example.invalid:3776",
      "ws://127.0.0.1.example.invalid:3776",
      "wss://person@example.invalid",
      "wss://example.invalid/?ticket=fixture",
      "wss://example.invalid/#fixture",
      "https://example.invalid",
    ])
      expect(createT3Reader(url, token, transport().script)).toBeUndefined();
    for (const url of [
      "ws://127.0.0.1:3776",
      "ws://[::1]:3776",
      "wss://example.invalid",
    ])
      expect(createT3Reader(url, token, transport().script)).toBeDefined();
  },
  timeout,
);

test(
  "T3 fails closed if a malformed or cross-thread event appears",
  async () => {
    for (const wire of [
      "{ malformed",
      JSON.stringify({
        _tag: "Chunk",
        requestId: "0",
        values: [
          {
            kind: "event",
            sequence: 123,
            event: {
              type: "run.updated",
              threadId: "foreign-thread",
              payload: {},
            },
          },
        ],
      }),
    ]) {
      const f = transport();
      const open = f.script.open;
      const reader = createT3Reader(address, token, {
        ...f.script,
        open(url) {
          const socket = open(url) as Socket;
          queueMicrotask(() => socket.frame(wire));
          return socket;
        },
      });
      expect(reader).toBeDefined();
      const seen: T3Change[] = [];
      const result = await reader!.subscribe(
        thread,
        30,
        new AbortController().signal,
        (event) => {
          seen.push(event);
          return Promise.resolve();
        },
      );
      expect(result).toBe("disconnect");
      expect(seen).toEqual([]);
    }
  },
  timeout,
);
