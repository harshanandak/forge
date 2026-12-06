import { expect, test } from "bun:test";
import { actorRoutes } from "../../../src/assembly/board/actors.ts";
import { channelRoutes } from "../../../src/assembly/board/channels.ts";
import { messageRoutes } from "../../../src/assembly/board/messages.ts";
import {
  boardRoutes,
  forgePrincipal,
  type BoardCaller,
} from "../../../src/assembly/board/routes.ts";
import type { BoardStore } from "../../../src/assembly/board/store.ts";
import { LocalState } from "../../../src/assembly/state.ts";

const timeout = 5000;

function callerFor(
  id: string,
  kind: "human" | "agent",
  allows: BoardCaller["allows"],
  name = id,
): BoardCaller {
  const actor = { kind, id } as const;
  const principal = forgePrincipal(actor);
  return {
    actor,
    me: {
      actor: principal,
      principal,
      kind: kind === "human" ? "person" : "agent",
      handle: id,
      name,
      avatar: null,
      profile: null,
      expiresAt: null,
      can: { "*": ["read", "post"] },
    },
    allows,
  };
}

const full = callerFor("bootstrap", "agent", () => true, "Forge Board");

async function served(
  run: (
    forCaller: (caller: BoardCaller) => ReturnType<typeof boardRoutes>,
  ) => Promise<void>,
) {
  const state = new LocalState(":memory:");
  try {
    const opened = await state.open(true);
    if (!opened) throw new Error("Board state fixture unavailable");
    const store: BoardStore = async (_write, actor, signal, runStore) => {
      signal.throwIfAborted();
      return runStore(opened.client("~builtin/board", actor));
    };
    const routes = [
      ...channelRoutes(store),
      ...messageRoutes(store),
      ...actorRoutes(store),
    ];
    await run((caller) => boardRoutes(() => caller, undefined, routes));
  } finally {
    await state.close();
  }
}

function call(
  route: ReturnType<typeof boardRoutes>,
  method: "GET" | "POST",
  target: string,
  headers: Record<string, string> = {},
  body?: string,
) {
  return route({
    method,
    target,
    path: target.split("?")[0]!,
    origin: "http://127.0.0.1:1",
    headers: new Headers(headers),
    body:
      body === undefined ? new Uint8Array() : new TextEncoder().encode(body),
    signal: new AbortController().signal,
  });
}

test(
  "Board actors list the caller and the actors it may read, sorted by handle",
  () =>
    served(async (forCaller) => {
      const route = forCaller(full);
      expect(
        await call(
          route,
          "POST",
          "/messages",
          {},
          JSON.stringify({ channel: "conformance", text: "hello" }),
        ),
      ).toMatchObject({ status: 201 });
      expect(await call(route, "GET", "/actors")).toEqual({
        status: 200,
        body: {
          actors: [
            {
              id: "forge:agent:bootstrap",
              kind: "agent",
              handle: "bootstrap",
              name: "Forge Board",
              avatar: null,
            },
          ],
          cursor: "0",
        },
      });
    }),
  timeout,
);

test(
  "Board actors show only what the caller may read, and always the caller",
  () =>
    served(async (forCaller) => {
      const peer = callerFor("peer", "agent", () => true);
      const hidden = callerFor("hidden", "agent", () => true);
      const reader = callerFor(
        "reader",
        "human",
        (_permission, channel) => channel === "ops",
      );
      for (const [caller, channel] of [
        [peer, "ops"],
        [hidden, "private"],
      ] as const)
        expect(
          await call(
            forCaller(caller),
            "POST",
            "/messages",
            {},
            JSON.stringify({ channel, text: "seen" }),
          ),
          channel,
        ).toMatchObject({ status: 201 });
      expect(await call(forCaller(reader), "GET", "/actors")).toEqual({
        status: 200,
        body: {
          actors: [
            {
              id: "forge:agent:peer",
              kind: "agent",
              handle: "peer",
              name: "peer",
              avatar: null,
            },
            {
              id: "forge:person:reader",
              kind: "person",
              handle: "reader",
              name: "reader",
              avatar: null,
            },
          ],
          cursor: "0",
        },
      });
      expect(await call(forCaller(peer), "GET", "/actors")).toMatchObject({
        status: 200,
        body: {
          actors: [{ id: "forge:agent:hidden" }, { id: "forge:agent:peer" }],
        },
      });
    }),
  timeout,
);

test(
  "Board actors answer only the requested IDs and leave out unknown ones",
  () =>
    served(async (forCaller) => {
      const route = forCaller(full);
      expect(
        await call(
          route,
          "POST",
          "/messages",
          {},
          JSON.stringify({ channel: "ops", text: "seen" }),
        ),
      ).toMatchObject({ status: 201 });
      expect(
        await call(
          route,
          "GET",
          "/actors?id=forge%3Aagent%3Abootstrap&id=no-such-actor",
        ),
      ).toEqual({
        status: 200,
        body: {
          actors: [
            {
              id: "forge:agent:bootstrap",
              kind: "agent",
              handle: "bootstrap",
              name: "Forge Board",
              avatar: null,
            },
          ],
          cursor: "0",
        },
      });
      expect(await call(route, "GET", "/actors?id=no-such-actor")).toEqual({
        status: 200,
        body: { actors: [], cursor: "0" },
      });
    }),
  timeout,
);

test(
  "Board actors refuse unknown query keys and oversized ID lists",
  () =>
    served(async (forCaller) => {
      const route = forCaller(full);
      expect(await call(route, "GET", "/actors?after=x")).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request" } },
      });
      const many = new URLSearchParams(
        Array.from({ length: 101 }, (_, index): [string, string] => [
          "id",
          `actor-${index}`,
        ]),
      );
      expect(await call(route, "GET", `/actors?${many}`)).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request" } },
      });
      expect(await call(route, "GET", "/actors?id=")).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request" } },
      });
    }),
  timeout,
);

test(
  "Board narrows x-board-can to the intersection for reads, posts and me",
  () =>
    served(async (forCaller) => {
      const route = forCaller(full);
      expect(
        await call(
          route,
          "POST",
          "/messages",
          {},
          JSON.stringify({ channel: "conformance", text: "root" }),
        ),
      ).toMatchObject({ status: 201 });
      const narrowed = { "x-board-can": "conformance=read" };
      expect(await call(route, "GET", "/me", narrowed)).toEqual({
        status: 200,
        body: {
          actor: "forge:agent:bootstrap",
          principal: "forge:agent:bootstrap",
          kind: "agent",
          handle: "bootstrap",
          name: "Forge Board",
          avatar: null,
          profile: null,
          expiresAt: null,
          can: { conformance: ["read"] },
        },
      });
      expect(await call(route, "GET", "/messages/1", narrowed)).toMatchObject({
        status: 200,
        body: { message: { id: "1" } },
      });
      expect(await call(route, "GET", "/channels", narrowed)).toMatchObject({
        status: 200,
        body: { channels: [{ path: "conformance" }] },
      });
      expect(
        await call(
          route,
          "POST",
          "/messages",
          narrowed,
          JSON.stringify({ channel: "conformance", text: "denied" }),
        ),
      ).toMatchObject({
        status: 403,
        body: { error: { code: "forbidden" } },
      });
      expect(
        await call(
          route,
          "POST",
          "/channels",
          narrowed,
          JSON.stringify({ path: "conformance/other" }),
        ),
      ).toMatchObject({
        status: 403,
        body: { error: { code: "forbidden" } },
      });
    }),
  timeout,
);

test(
  "Board never widens x-board-can past what the token grants",
  () =>
    served(async (forCaller) => {
      expect(
        await call(forCaller(full), "GET", "/me", {
          "x-board-can": "ops/=all",
        }),
      ).toMatchObject({
        status: 200,
        body: { can: { "ops/": ["read", "post"] } },
      });
    }),
  timeout,
);

test(
  "Board answers an unreadable x-board-can with invalid_scope",
  () =>
    served(async (forCaller) => {
      const route = forCaller(full);
      for (const value of [
        "bogus",
        "all",
        "conformance",
        "conformance=read;conformance=post",
        "conformance=bogus",
        "Not A Channel=read",
        "=read",
        `conformance=${"read,".repeat(800)}read`,
      ])
        expect(
          await call(route, "GET", "/me", { "x-board-can": value }),
          value,
        ).toMatchObject({
          status: 400,
          body: { error: { code: "invalid_scope" } },
        });
      expect(
        await call(route, "GET", "/me", {
          "x-board-scope": "conformance=read",
        }),
      ).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_scope" } },
      });
    }),
  timeout,
);

test(
  "Board actors read by key for IDs and refuse lists past the cap",
  async () => {
    const state = new LocalState(":memory:");
    try {
      const opened = await state.open(true);
      if (!opened) throw new Error("Board state fixture unavailable");
      const client = opened.client("~builtin/board", full.actor);
      client.putMany(
        Array.from({ length: 1000 }, (_, n) => ({
          key: `board-actor:${String(n).padStart(64, "0")}`,
          value: {
            id: `forge:agent:a${n}`,
            handle: `a${n}`,
            name: `a${n}`,
            channels: ["ops"],
          },
          expectRevision: 0,
        })),
      );
      const reads: string[] = [];
      const counted = {
        ...client,
        list: () => {
          throw new Error("Unbounded actor scan.");
        },
        get: (key: string) => {
          reads.push(`get ${key.slice(0, 12)}`);
          return client.get(key);
        },
        listRange: (...args: Parameters<typeof client.listRange>) => {
          reads.push(`range ${args[0].limit}`);
          return client.listRange(...args);
        },
      };
      const store: BoardStore = async (_write, _actor, _signal, runStore) =>
        runStore(counted);
      const route = boardRoutes(() => full, undefined, actorRoutes(store));
      expect(await call(route, "GET", "/actors")).toMatchObject({
        status: 501,
        body: { error: { code: "not_supported" } },
      });
      expect(reads).toEqual(["range 1000"]);
      reads.length = 0;
      expect(
        await call(route, "GET", "/actors?id=forge:agent:a1&id=forge:agent:zz"),
      ).toMatchObject({ status: 200, body: { actors: [] } });
      expect(reads).toEqual(["get board-actor:", "get board-actor:"]);
    } finally {
      await state.close();
    }
  },
  timeout,
);
