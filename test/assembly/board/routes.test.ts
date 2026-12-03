import { expect, test } from "bun:test";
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
