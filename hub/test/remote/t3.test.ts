import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { T3Change } from "../../src/contract/t3.ts";
import { startT3Readers } from "../../src/core/replies.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { createT3Reader, type T3Transport } from "../../src/remote/t3.ts";

const timeout = 30_000;
const thread = "thread-fixture";
const token = "fixture-read-credential";
const ticket = "fixture+one/use-ticket=";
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

function transport(ticketStatus = 200) {
  const requests: {
    method: string | undefined;
    path: string;
    authorized: boolean;
    redirect: RequestInit["redirect"];
  }[] = [];
  const opened = Promise.withResolvers<Socket>();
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
  };
  return { script, requests, opened };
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
      for (const frame of frames.slice(2)) socket!.frame(frame);
      await ready.promise;
      await Promise.resolve();
      const received = seen.map((change) =>
        change.kind === "event"
          ? [change.sequence, change.event.type]
          : change.kind,
      );
      expect(received).toEqual([
        [5, "turn-item.updated"],
        [8, "run.updated"],
        [9, "run.updated"],
        [10, "run.updated"],
        "synchronized",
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

test.each(["fixture", "public endpoint", "bearer", "ticket URL"] as const)(
  "T3 replay posts exactly once and keeps credentials out of diagnostics (%s)",
  async (scenario) => {
    const f = await baseFixture();
    const { sessionId } = f.bind();
    await f.emit("question");
    expect(f.read(sessionId).items).toHaveLength(1);
    const wire = transport();
    const reader = createT3Reader(address, token, wire.script);
    expect(reader).toBeDefined();
    const answers = {
      fixture: "Claude finished.",
      "public endpoint": address + " is down.",
      bearer: "Credential " + token,
      "ticket URL": address + "/ws?wsTicket=" + encodeURIComponent(ticket),
    };
    const answer = answers[scenario];
    const replayed = Promise.withResolvers<true>();
    const finished = Promise.withResolvers<false>();
    const errors: string[] = [];
    const close = startT3Readers(f.context, {
      source: reader!.source,
      async subscribe(threadId, after, signal, receive) {
        try {
          await reader!.subscribe(threadId, after, signal, async (change) => {
            await receive(change);
            if (change.kind === "synchronized") replayed.resolve(true);
          });
        } catch (error) {
          errors.push(String(error));
        } finally {
          finished.resolve(false);
        }
      },
    });
    try {
      const socket = await Promise.race([
        wire.opened.promise,
        finished.promise,
      ]);
      if (!socket) throw new Error("Fixture subscription did not open");
      for (const frame of frames)
        socket.frame(frame.replace("Claude finished.", () => answer));
      expect(await Promise.race([replayed.promise, finished.promise])).toBe(
        true,
      );
      socket.frame(token + " " + ticket);
      await finished.promise;
    } finally {
      await close();
    }

    const expected =
      scenario === "bearer" || scenario === "ticket URL"
        ? "The agent's final message looked like it contained a secret and was held."
        : answer;
    expect(f.posts()).toEqual([expect.stringContaining(expected)]);
    expect(f.logged).toContainEqual(["t3_reader_started", undefined]);
    const diagnostics = JSON.stringify([f.logged, errors]);
    for (const value of [token, ticket, encodeURIComponent(ticket)])
      expect(diagnostics.includes(value)).toBe(false);
  },
  timeout,
);

test(
  "T3 ticket refusal stops the subscription without surfacing credentials",
  async () => {
    const f = transport(401);
    const reader = createT3Reader(address, token, f.script);
    expect(reader).toBeDefined();
    const seen: T3Change[] = [];
    await reader!.subscribe(
      thread,
      0,
      new AbortController().signal,
      (event) => {
        seen.push(event);
        return Promise.resolve();
      },
    );
    const trace = JSON.stringify({ requests: f.requests, seen });
    expect(f.requests).toHaveLength(1);
    expect(seen).toEqual([]);
    expect(trace).not.toContain(ticket);
    expect(trace).not.toContain(token);
  },
  timeout,
);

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
              occurredAt: "2023-11-14T22:30:00.000Z",
              payload: {},
            },
          },
        ],
      }),
    ]) {
      const f = transport();
      const open = f.script.open.bind(f.script);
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
      await reader!.subscribe(
        thread,
        30,
        new AbortController().signal,
        (event) => {
          seen.push(event);
          return Promise.resolve();
        },
      );
      expect(seen).toEqual([]);
    }
  },
  timeout,
);
