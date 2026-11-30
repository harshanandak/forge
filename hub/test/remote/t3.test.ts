import { expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { T3Change } from "../../src/contract/t3.ts";
import { createT3Delivery, startT3Readers } from "../../src/core/replies.ts";
import { baseFixture } from "../core/base-fixture.ts";
import { slackA } from "../core/fakes.ts";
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

function transport(ticketStatus = 200, upgradeStatus = 101) {
  const requests: {
    method: string | undefined;
    path: string;
    authorized: boolean;
    redirect: RequestInit["redirect"];
  }[] = [];
  const opened = Promise.withResolvers<Socket>();
  const probes: string[] = [];
  let latestTicket = ticket;
  const script: T3Transport = {
    fetch: (url, init) => {
      requests.push({
        method: init.method,
        path: url.pathname,
        authorized:
          new Headers(init.headers).get("authorization") === "Bearer " + token,
        redirect: init.redirect,
      });
      latestTicket = requests.length === 1 ? ticket : ticket + requests.length;
      return Promise.resolve(
        Response.json(
          { ticket: latestTicket, expiresAt: "2026-11-29T00:00:00Z" },
          { status: ticketStatus },
        ),
      );
    },
    open: (url) => {
      expect(url.pathname).toBe("/ws");
      expect(url.searchParams.get("orchestrationProtocol")).toBe("2");
      expect(url.searchParams.get("wsTicket") === latestTicket).toBe(true);
      const socket = new Socket();
      queueMicrotask(() => {
        socket.dispatchEvent(
          new Event(upgradeStatus === 426 ? "error" : "open"),
        );
        opened.resolve(socket);
      });
      return socket;
    },
    probe: (url) => {
      probes.push(url.pathname);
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
  "T3 synchronization clears disconnect grace while a replayed Slack post is pending",
  async () => {
    const f = await baseFixture();
    const { sessionId } = f.bind();
    await f.emit("question");
    expect(f.read(sessionId).items).toHaveLength(1);
    const wire = transport();
    const reader = createT3Reader(address, token, wire.script);
    const bell = f.config.doorbells[0];
    if (!reader || !bell) throw new Error("Expected a T3 reader and doorbell");
    const delivery = createT3Delivery(f.context, bell, reader.source);
    delivery.notices.open("disconnect");
    const remainingGrace = 5_000;
    f.advance(120_000 - remainingGrace);

    const dms: [string, string][] = [];
    const posting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const post = f.chat.postText.bind(f.chat);
    let postsStarted = 0;
    f.chat.postText = async (...args) => {
      postsStarted++;
      posting.resolve();
      await release.promise;
      return post(...args);
    };
    const context = {
      ...f.context,
      chat: Object.assign(f.chat, {
        postDirect(userId: string, text: string) {
          dms.push([userId, text]);
          return Promise.resolve();
        },
      }),
    };
    jest.useFakeTimers();
    const close = startT3Readers(context, reader);
    try {
      const socket = await wire.opened.promise;
      socket.frame(frames[1]!);
      socket.frame(
        JSON.stringify({
          _tag: "Chunk",
          requestId: "0",
          values: [{ kind: "synchronized" }],
        }),
      );
      await posting.promise;
      await Promise.resolve();
      f.advance(remainingGrace);
      jest.advanceTimersByTime(remainingGrace);

      expect(f.posts()).toEqual([]);
      expect(dms).toEqual([]);
      expect(delivery.notices.openedAt("disconnect")).toBeUndefined();
    } finally {
      release.resolve();
      try {
        await close();
      } finally {
        jest.useRealTimers();
      }
    }
    expect(postsStarted).toBe(1);
    expect(f.posts()).toEqual([expect.stringContaining("Claude finished.")]);
    expect(f.col("t3_outbox", "state")).toEqual(["posted"]);
    expect(delivery.cursor()).toBe(3);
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

test.each([401, 403, 426] as const)(
  "T3 alerts the configured Slack owner once and halts retrying across restarts (HTTP %s)",
  async (status) => {
    const f = await baseFixture();
    const { sessionId } = f.bind();
    await f.emit("still awaiting an answer");
    expect(f.read(sessionId).items).toHaveLength(1);
    const dms: [string, string][] = [];
    const context = {
      ...f.context,
      chat: Object.assign(f.chat, {
        postDirect(userId: string, text: string) {
          dms.push([userId, text]);
          return Promise.resolve();
        },
      }),
    };
    const wire = transport(status === 426 ? 200 : status, status);
    const reader = createT3Reader(address, token, wire.script);
    expect(reader).toBeDefined();
    const retries: number[] = [];
    for (const _restart of [1, 2]) {
      const close = startT3Readers(context, reader!, (ms) => {
        retries.push(ms);
        return Promise.reject(
          new Error("Fatal subscription attempted a retry"),
        );
      });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        await close();
      }
    }
    const incident = status === 426 ? "protocol" : "auth";
    expect(dms.map(([userId]) => userId)).toEqual([slackA]);
    expect(dms[0]?.[1]).toMatch(status === 426 ? /protocol 2/i : /auth/i);
    expect(f.col("t3_incidents", "kind")).toEqual([incident]);
    expect(wire.requests).toHaveLength(status === 426 ? 4 : 2);
    expect(wire.probes).toEqual(status === 426 ? ["/ws", "/ws"] : []);
    expect(retries).toEqual([]);
    expect(f.rows("t3_cursor")).toEqual([]);
    expect(f.rows("t3_outbox")).toEqual([]);
    expect(f.col("reply_owed", "answered")).toEqual([0]);
    expect(f.posts()).toEqual([]);
    const trace = JSON.stringify([f.logged, dms]);
    expect(trace).not.toContain(token);
    expect(trace).not.toContain(ticket);
  },
  timeout,
);

test.each([
  { ticketed: 426, ticketless: 426, fault: "protocol" },
  { ticketed: 426, ticketless: 403, fault: "protocol" },
  { ticketed: 403, ticketless: 426, fault: "auth" },
] as const)(
  "T3 classifies ticketed upgrade $ticketed when ticketless routing returns $ticketless",
  async ({ ticketed, ticketless, fault }) => {
    const upgrades: {
      protocol: string | null;
      ticketed: boolean;
      authorized: boolean;
    }[] = [];
    const issued = new Set<string>();
    const ticketRequests: boolean[] = [];
    const server = createServer((request, response) => {
      const fresh = ticket + ticketRequests.length;
      ticketRequests.push(request.headers.authorization === "Bearer " + token);
      issued.add(fresh);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ticket: fresh }));
    });
    server.on("upgrade", (request, socket) => {
      const url = new URL(request.url ?? "/", address);
      const valid = issued.delete(url.searchParams.get("wsTicket") ?? "");
      upgrades.push({
        protocol: url.searchParams.get("orchestrationProtocol"),
        ticketed: valid,
        authorized: request.headers.authorization !== undefined,
      });
      const status = valid ? ticketed : ticketless;
      const reason = status === 426 ? "Upgrade Required" : "Forbidden";
      socket.end(
        `HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const bound = server.address();
      if (!bound || typeof bound === "string")
        throw new Error("Expected a TCP listener");
      const reader = createT3Reader("ws://127.0.0.1:" + bound.port, token);
      expect(reader).toBeDefined();
      const seen: T3Change[] = [];
      const result = await reader!.subscribe(
        thread,
        0,
        new AbortController().signal,
        (change) => {
          seen.push(change);
          return Promise.resolve();
        },
      );
      expect(result).toBe(fault);
      expect(upgrades).toEqual([
        { protocol: "2", ticketed: true, authorized: false },
        { protocol: "2", ticketed: true, authorized: false },
      ]);
      expect(ticketRequests).toEqual([true, true]);
      expect(seen).toEqual([]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
  timeout,
);
