import { expect, test } from "bun:test";
import { LocalState } from "../../../src/assembly/state.ts";
import {
  cappedWaitSeconds,
  eventRoutes,
} from "../../../src/assembly/board/events.ts";
import { messageRoutes } from "../../../src/assembly/board/messages.ts";
import {
  boardRoutes,
  forgePrincipal,
  type BoardCaller,
} from "../../../src/assembly/board/routes.ts";
import type { BoardStore } from "../../../src/assembly/board/store.ts";

const timeout = 10_000;

async function setup() {
  const state = new LocalState(":memory:");
  const scope = await state.open(true);
  if (!scope) throw new Error("Board state fixture unavailable.");
  const store: BoardStore = async (_write, actor, _signal, run) =>
    run(scope.client("~builtin/board", actor));
  const actor = { kind: "agent", id: "reader" } as const;
  const principal = forgePrincipal(actor);
  const caller: BoardCaller = {
    actor,
    me: {
      actor: principal,
      principal,
      kind: "agent",
      handle: "reader",
      name: "Reader",
      avatar: null,
      profile: null,
      expiresAt: null,
      can: { "*": ["read", "post"] },
    },
    allows: () => true,
  };
  const post = (input: object) =>
    messageRoutes(store)
      .find((entry) => entry.method === "POST")!
      .handle(
        {
          path: "/messages",
          query: new URLSearchParams(),
          body: new TextEncoder().encode(JSON.stringify(input)),
          signal: new AbortController().signal,
        },
        caller,
      );
  const read = (query: string, signal = new AbortController().signal) =>
    eventRoutes(store)
      .find((entry) => entry.method === "GET")!
      .handle(
        {
          path: "/events",
          query: new URLSearchParams(query),
          body: new Uint8Array(),
          signal,
        },
        caller,
      );
  return { state, store, caller, post, read };
}

type EventsPage = {
  events: Record<string, unknown>[];
  cursor: string;
};

function pageOf(response: { body: object }): EventsPage {
  return response.body as EventsPage;
}

function messageOf(event: unknown): Record<string, unknown> {
  return (event as Record<string, unknown>).message as Record<string, unknown>;
}

test(
  "feeds posts after a cursor with labels and per-event cursors",
  async () => {
    const { state, post, read } = await setup();
    try {
      expect((await post({ channel: "ops", text: "root" })).status).toBe(201);
      expect(
        (
          await post({
            re: "1",
            text: "reply",
            labels: { conformance: "run", reply: "yes" },
          })
        ).status,
      ).toBe(201);
      const page = pageOf(await read("channel=ops&after=0"));
      expect(page.cursor).toBe("2");
      expect(page.events.map((event) => event.cursor)).toEqual(["1", "2"]);
      expect(page.events.map((event) => messageOf(event).id)).toEqual([
        "1",
        "2",
      ]);
      expect(
        (messageOf(page.events[1]).labels as Record<string, string>).reply,
      ).toBe("yes");
      expect(pageOf(await read("channel=ops&after=2")).events).toEqual([]);
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "a deleted message is gone from the feed, read after or as the newest",
  async () => {
    const { state, store, caller, post, read } = await setup();
    try {
      expect(
        (await post({ channel: "ops", text: "secret", labels: { k: "v" } }))
          .status,
      ).toBe(201);
      const deleted = await messageRoutes(store)
        .find(
          (entry) =>
            entry.method === "POST" && entry.path.test("/messages/1/delete"),
        )!
        .handle(
          {
            path: "/messages/1/delete",
            query: new URLSearchParams(),
            body: new TextEncoder().encode("{}"),
            signal: new AbortController().signal,
          },
          caller,
        );
      expect(deleted.status).toBe(200);
      for (const query of ["channel=ops&after=0", "channel=ops&last=1"]) {
        const [event] = pageOf(await read(query)).events;
        expect(messageOf(event)).toMatchObject({
          id: "1",
          text: "",
          labels: {},
          deleted: true,
        });
        expect(event!.payload).toMatchObject({ text: "", labels: {} });
      }
      expect(pageOf(await read("channel=ops&after=0&label=k")).events).toEqual(
        [],
      );
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "reads the newest events oldest first and continues after them",
  async () => {
    const { state, post, read } = await setup();
    try {
      expect((await post({ channel: "ops", text: "root" })).status).toBe(201);
      expect((await post({ re: "1", text: "reply" })).status).toBe(201);
      const newest = pageOf(await read("channel=ops&last=100"));
      expect(newest.cursor).toBe("2");
      expect(newest.events.map((event) => messageOf(event).id)).toEqual([
        "1",
        "2",
      ]);
      const one = pageOf(await read("channel=ops&last=1"));
      expect(one.events.length).toBeLessThanOrEqual(1);
      expect(one.events.map((event) => messageOf(event).id)).toEqual(["2"]);
      expect(
        pageOf(await read(`channel=ops&after=${newest.cursor}`)).events,
      ).toEqual([]);
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "narrows the feed to the requested label",
  async () => {
    const { state, post, read } = await setup();
    try {
      expect((await post({ channel: "ops", text: "root" })).status).toBe(201);
      expect(
        (
          await post({
            re: "1",
            text: "reply",
            labels: { conformance: "run" },
          })
        ).status,
      ).toBe(201);
      const matching = pageOf(
        await read("channel=ops&after=0&label=conformance%3Drun"),
      );
      expect(matching.events.map((event) => messageOf(event).id)).toEqual([
        "2",
      ]);
      expect(matching.cursor).toBe("2");
      expect(
        pageOf(await read("channel=ops&after=0&label=conformance%3Dother"))
          .events,
      ).toEqual([]);
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "holds a long-poll open until the next post",
  async () => {
    const { state, post, read } = await setup();
    try {
      expect((await post({ channel: "ops", text: "root" })).status).toBe(201);
      const head = pageOf(await read("channel=ops")).cursor;
      const waiting = read(`channel=ops&after=${head}&wait=2`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await post({ channel: "ops", text: "later" })).status).toBe(201);
      const page = pageOf(await waiting);
      expect(page.events.map((event) => messageOf(event).id)).toContain("2");
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "refuses the 65th concurrent waiter with the reference overload code",
  async () => {
    const { state, read } = await setup();
    const gates = Array.from({ length: 64 }, () => new AbortController());
    try {
      const pending = gates.map((gate) =>
        Promise.resolve(read("wait=10", gate.signal)),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await read("wait=10")).toMatchObject({
        status: 503,
        body: { error: { code: "unavailable" } },
      });
      for (const gate of gates) gate.abort();
      for (const response of await Promise.all(pending))
        expect(response).toMatchObject({ status: 200 });
    } finally {
      for (const gate of gates) gate.abort();
      await state.close();
    }
  },
  timeout,
);

test(
  "ends a long-poll when the request closes",
  async () => {
    const { state, post, read } = await setup();
    try {
      expect((await post({ channel: "ops", text: "root" })).status).toBe(201);
      const gate = new AbortController();
      const waiting = read("channel=ops&after=1&wait=10", gate.signal);
      await new Promise((resolve) => setTimeout(resolve, 50));
      gate.abort();
      expect(await waiting).toMatchObject({
        status: 200,
        body: { events: [], cursor: "1" },
      });
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "caps the long-poll hold at 25 seconds",
  async () => {
    const { state, post, read } = await setup();
    try {
      expect(cappedWaitSeconds(300)).toBe(25);
      expect(cappedWaitSeconds(10)).toBe(10);
      expect((await post({ channel: "ops", text: "root" })).status).toBe(201);
      expect(await read("after=0&wait=300")).toMatchObject({ status: 200 });
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "answers 401 once the bearer is revoked",
  async () => {
    const { state, store, caller } = await setup();
    try {
      let revoked = false;
      const routes = boardRoutes(
        () => Promise.resolve(revoked ? undefined : caller),
        undefined,
        eventRoutes(store),
      );
      const call = () =>
        routes({
          method: "GET",
          target: "/events",
          path: "/events",
          origin: "http://127.0.0.1:1",
          headers: new Headers(),
          body: new Uint8Array(),
          signal: new AbortController().signal,
        });
      expect((await call()).status).toBe(200);
      revoked = true;
      expect(await call()).toMatchObject({
        status: 401,
        body: { error: { code: "unauthorized" } },
      });
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "carries no session on the event payload, the message, or the caller",
  async () => {
    const { state, post, read, caller } = await setup();
    try {
      expect((await post({ channel: "ops", text: "root" })).status).toBe(201);
      const page = pageOf(await read("channel=ops&after=0&wait=0"));
      const posted = page.events.find(
        (event) => event.type === "message.posted",
      );
      expect(posted).toBeDefined();
      const found = posted as Record<string, unknown>;
      expect("session" in found).toBe(false);
      const payload = found.payload as Record<string, unknown>;
      expect("session" in (payload.by as Record<string, unknown>)).toBe(false);
      expect(
        "session" in (messageOf(found).by as Record<string, unknown>),
      ).toBe(false);
      expect("session" in caller.me).toBe(false);
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "rejects event queries the reference refuses",
  async () => {
    const { state, read } = await setup();
    try {
      for (const [query, code] of [
        ["last=1&after=1", "invalid_request"],
        ["last=1&wait=1", "invalid_request"],
        ["after=recent", "invalid_cursor"],
        ["wait=301", "invalid_request"],
        ["last=0", "invalid_request"],
        ["all=maybe", "invalid_request"],
        ["label==bad", "invalid_request"],
        ["unknown=1", "invalid_request"],
      ] as const)
        expect(await read(query), query).toMatchObject({
          status: 400,
          body: { error: { code } },
        });
      for (const query of [
        "by=reader",
        "mentions=reader",
        "from=board",
        "text=root",
      ] as const)
        expect(await read(query), query).toMatchObject({
          status: 501,
          body: { error: { code: "not_supported" } },
        });
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "last reads edited text while after retains the posted snapshot",
  async () => {
    const { state, store, caller, post, read } = await setup();
    try {
      await post({ channel: "ops", text: "before" });
      const path = "/messages/1/edit";
      const edited = await messageRoutes(store)
        .find((route) => route.method === "POST" && route.path.test(path))!
        .handle(
          {
            path,
            query: new URLSearchParams(),
            body: new TextEncoder().encode(JSON.stringify({ text: "now" })),
            signal: new AbortController().signal,
          },
          caller,
        );
      expect(edited.status).toBe(200);
      for (const [query, text] of [
        ["after=0", "before"],
        ["last=1", "now"],
      ] as const) {
        expect(pageOf(await read(query)).events).toMatchObject([
          { message: { text }, payload: { text } },
        ]);
      }
    } finally {
      await state.close();
    }
  },
  timeout,
);
