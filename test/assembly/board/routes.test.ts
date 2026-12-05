import { expect, test } from "bun:test";
import { channelRoutes } from "../../../src/assembly/board/channels.ts";
import {
  type BoardCaller,
  boardRoutes,
  forgePrincipal,
} from "../../../src/assembly/board/routes.ts";

test("an authenticated route gets Forge authority and only query, bounded bytes and abort state", async () => {
  const actor = { kind: "human", id: "owner" } as const;
  const principal = forgePrincipal(actor);
  const caller: BoardCaller = {
    actor,
    me: {
      actor: "display-profile",
      principal,
      kind: "person",
      handle: "display",
      name: "Display",
      avatar: null,
      profile: "display",
      expiresAt: null,
      can: {},
    },
    allows: () => false,
  };
  const signal = new AbortController().signal;
  const body = new Uint8Array([1, 2, 3]);
  const headers = new Headers({
    authorization: "Bearer placeholder",
    "x-board-profile": "untrusted",
    "x-forwarded-user": "untrusted",
  });
  const route = boardRoutes(
    (received) => {
      expect(received).toBe(headers);
      return caller;
    },
    undefined,
    [
      {
        method: "POST",
        path: /^\/messages$/,
        handle(request, verified) {
          expect(Object.keys(request).sort()).toEqual([
            "body",
            "path",
            "query",
            "signal",
          ]);
          expect(request.path).toBe("/messages");
          expect(request.body).toBe(body);
          expect(request.signal).toBe(signal);
          expect(request.query.getAll("tag")).toEqual(["a+b", "c"]);
          expect(verified.actor).toBe(actor);
          expect(verified.me.principal).toBe("forge:person:owner");
          return { status: 200, body: {} };
        },
      },
    ],
  );
  expect(
    await route({
      method: "POST",
      target: "/messages?tag=a%2Bb&tag=c",
      path: "/messages",
      origin: "http://127.0.0.1:1234",
      headers,
      body,
      signal,
    }),
  ).toEqual({ status: 200, body: {} });
}, 1000);

test("a caller narrowed out of either channel permission cannot open the writer", async () => {
  const create = channelRoutes(() => {
    throw new Error("Unexpected Board store access.");
  }).find(({ method }) => method === "POST")!;
  const actor = { kind: "agent", id: "limited" } as const;
  const principal = forgePrincipal(actor);
  for (const excluded of ["read", "post"] as const) {
    const result = await create.handle(
      {
        path: "/channels",
        query: new URLSearchParams(),
        body: new TextEncoder().encode('{"path":"ops/private"}'),
        signal: new AbortController().signal,
      },
      {
        actor,
        me: {
          actor: principal,
          principal,
          kind: "agent",
          handle: actor.id,
          name: "Limited",
          avatar: null,
          profile: null,
          expiresAt: null,
          can: {},
        },
        allows(permission, channel) {
          expect(channel).toBe("ops/private");
          return permission !== excluded;
        },
      },
    );
    expect(result).toMatchObject({
      status: 403,
      body: { error: { code: "forbidden" } },
    });
  }
}, 1000);

test("Board 0.64.0 discovery, managed syncs, and removed message sync route match the reference contract", async () => {
  const actor = { kind: "agent", id: "board" } as const;
  const principal = forgePrincipal(actor);
  const caller: BoardCaller = {
    actor,
    me: {
      actor: principal,
      principal,
      kind: "agent",
      handle: actor.id,
      name: "Board",
      avatar: null,
      profile: null,
      expiresAt: null,
      can: {},
    },
    allows: () => true,
  };
  const route = boardRoutes(() => caller);
  const call = (method: string, path: string) =>
    route({
      method,
      target: path,
      path,
      origin: "http://127.0.0.1:1234",
      headers: new Headers(),
      body: new Uint8Array(),
      signal: new AbortController().signal,
    });
  expect(await call("GET", "/")).toEqual({
    status: 200,
    body: {
      version: "0.64.0",
      team_id: null,
      project_id: null,
      sync: [],
      url: "http://127.0.0.1:1234",
      audience: "http://127.0.0.1:1234",
    },
  });
  expect(await call("POST", "/messages/1/sync")).toMatchObject({
    status: 404,
    body: { error: { code: "not_found" } },
  });
  expect(await call("GET", "/messages/1/sync")).toMatchObject({
    status: 501,
    body: { error: { code: "not_implemented" } },
  });
  for (const [method, path] of [
    ["GET", "/syncs"],
    ["POST", "/syncs"],
    ["POST", "/syncs/s1/remove"],
  ] as const) {
    expect(await call(method, path)).toMatchObject({
      status: 501,
      body: { error: { code: "no_managed_sync" } },
    });
  }
}, 1000);
