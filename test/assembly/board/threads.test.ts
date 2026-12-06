import { expect, test } from "bun:test";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { messageRoutes } from "../../../src/assembly/board/messages.ts";
import type { BoardCaller } from "../../../src/assembly/board/routes.ts";
import type { BoardStore } from "../../../src/assembly/board/store.ts";
import { threadRoutes } from "../../../src/assembly/board/threads.ts";
import {
  channelKey,
  threadActivityPrefix,
} from "../../../src/assembly/board/store.ts";
import { LocalState } from "../../../src/assembly/state.ts";

const timeout = 30_000;
const actor = { kind: "agent", id: "reader" } as const;

function caller(allows: BoardCaller["allows"]): BoardCaller {
  return {
    actor,
    me: {
      actor: "forge:agent:reader",
      principal: "forge:agent:reader",
      kind: "agent",
      handle: "reader",
      name: "Reader",
      avatar: null,
      profile: null,
      expiresAt: null,
      can: {},
    },
    allows,
  };
}

const encode = (input: object) =>
  new TextEncoder().encode(JSON.stringify(input));

async function post(store: BoardStore, poster: BoardCaller, input: object) {
  const route = messageRoutes(store).find(({ method }) => method === "POST")!;
  return route.handle(
    {
      path: "/messages",
      query: new URLSearchParams(),
      body: encode(input),
      signal: new AbortController().signal,
    },
    poster,
  );
}

function read(store: BoardStore, viewer: BoardCaller, target: string) {
  const route = threadRoutes(store).find(
    ({ method, path }) => method === "GET" && path.test("/threads"),
  )!;
  const query = target.slice("/threads".length + 1);
  return route.handle(
    {
      path: "/threads",
      query: new URLSearchParams(query),
      body: new Uint8Array(),
      signal: new AbortController().signal,
    },
    viewer,
  );
}

test(
  "a thread page reads only the asked channel with a one-row lookahead",
  async () => {
    const state = new LocalState(":memory:");
    try {
      const owner = await state.open(true);
      const client = owner!.client("~builtin/board", actor);
      const store: BoardStore = async (_write, _actor, _signal, run) =>
        run(client);
      const poster = caller(() => true);
      expect(
        await post(store, poster, { channel: "ops", text: "root" }),
      ).toMatchObject({ status: 201, body: { message: { id: "1" } } });
      expect(
        await post(store, poster, { re: "1", text: "reply" }),
      ).toMatchObject({ status: 201, body: { message: { id: "2" } } });
      for (let n = 0; n < 1000; n++)
        expect(
          (await post(store, poster, { channel: "private", text: `bulk ${n}` }))
            .status,
        ).toBe(201);
      const ranges: { from: string | undefined; to: string | undefined }[] = [];
      const gets: string[] = [];
      const counts: string[] = [];
      const counted = {
        ...client,
        get: (...args: Parameters<typeof client.get>) => {
          gets.push(args[0]);
          return client.get(...args);
        },
        listRange: (...args: Parameters<typeof client.listRange>) => {
          ranges.push({ from: args[0].from, to: args[0].to });
          return client.listRange(...args);
        },
        count: (...args: Parameters<typeof client.count>) => {
          counts.push(args[0]);
          return client.count(...args);
        },
      };
      const viewing: BoardStore = async (_write, _actor, _signal, run) =>
        run(counted);
      const viewer = caller(
        (permission, channel) => permission === "read" && channel === "ops",
      );
      const page = await read(viewing, viewer, "/threads?channel=ops&limit=1");
      expect(page).toMatchObject({
        status: 200,
        body: {
          threads: [
            {
              message: { id: "1", text: "root" },
              replies: 1,
              last: { id: "2" },
            },
          ],
          cursor: "1002",
          older: null,
        },
      });
      const hidden = channelKey("private");
      expect(
        ranges.some(({ from, to }) => `${from}${to}`.includes("chan:")),
      ).toBe(true);
      expect(
        ranges.filter(
          ({ from, to }) =>
            (from ?? "").includes(hidden) || (to ?? "").includes(hidden),
        ),
      ).toEqual([]);
      expect(ranges.length).toBeLessThanOrEqual(4);
      expect(gets.length).toBeLessThanOrEqual(6);
      expect(counts.length).toBeLessThanOrEqual(2);
      expect(
        await read(viewing, viewer, "/threads?channel=private"),
      ).toMatchObject({
        status: 200,
        body: { threads: [], cursor: "1002", older: null },
      });
      expect(
        ranges.filter(
          ({ from, to }) =>
            (from ?? "").includes(hidden) || (to ?? "").includes(hidden),
        ),
      ).toEqual([]);
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "thread pages refuse cursors and bounds that never paged them",
  async () => {
    const store: BoardStore = () => {
      throw new Error("Unexpected Board store access.");
    };
    const viewer = caller(() => true);
    for (const target of [
      "/threads?before=1&after=1",
      "/threads?before=x",
      "/threads?after=x",
      "/threads?limit=0",
      "/threads?limit=501",
      "/threads?limit=many",
      "/threads?channel=",
      "/threads?label=",
      "/threads?unknown=1",
      "/threads?limit=1&limit=2",
    ])
      expect(await read(store, viewer, target), target).toMatchObject({
        status: 400,
      });
    expect(await read(store, viewer, "/threads?before=1")).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_cursor" } },
    });
    expect(
      await read(store, viewer, "/threads?before=9.8&after=1"),
    ).toMatchObject({
      status: 400,
      body: { error: { code: "invalid_request" } },
    });
    for (const target of [
      "/threads",
      "/threads?limit=1",
      "/threads?by=reader",
      "/threads?mentions=reader",
      "/threads?from=board",
      "/threads?re=1",
    ])
      expect(await read(store, viewer, target), target).toMatchObject({
        status: 501,
        body: { error: { code: "not_supported" } },
      });
  },
  timeout,
);

test(
  "a reply replaces its thread's activity row so hot threads keep listing bounded",
  async () => {
    const state = new LocalState(":memory:");
    try {
      const owner = await state.open(true);
      const client = owner!.client("~builtin/board", actor);
      const store: BoardStore = async (_write, _actor, _signal, run) =>
        run(client);
      const poster = caller(() => true);
      await post(store, poster, { channel: "ops", text: "hot" });
      await post(store, poster, { channel: "ops", text: "quiet" });
      for (let n = 0; n < 300; n++)
        expect(
          (await post(store, poster, { re: "1", text: `reply ${n}` })).status,
        ).toBe(201);
      expect(client.count(threadActivityPrefix(channelKey("ops")))).toBe(2);
      const ranges: unknown[] = [];
      const counted = {
        ...client,
        listRange: (...args: Parameters<typeof client.listRange>) => {
          ranges.push(args[0]);
          return client.listRange(...args);
        },
      };
      const viewing: BoardStore = async (_write, _actor, _signal, run) =>
        run(counted);
      expect(
        await read(viewing, poster, "/threads?channel=ops&limit=2"),
      ).toMatchObject({
        status: 200,
        body: {
          threads: [
            { message: { id: "2" }, replies: 0, last: null },
            { message: { id: "1" }, replies: 300, last: { id: "302" } },
          ],
          older: null,
        },
      });
      expect(ranges.length).toBeLessThanOrEqual(3);
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "a label read keeps the listed threads whose root or newest reply matches",
  async () => {
    const state = new LocalState(":memory:");
    try {
      const owner = await state.open(true);
      const client = owner!.client("~builtin/board", actor);
      const store: BoardStore = async (_write, _actor, _signal, run) =>
        run(client);
      const poster = caller(() => true);
      const labels = { state: "open" };
      await post(store, poster, { channel: "ops", text: "a", labels });
      await post(store, poster, { channel: "ops", text: "b" });
      await post(store, poster, { channel: "ops", text: "c" });
      await post(store, poster, { re: "3", text: "c1", labels });
      const ids = async (target: string) => {
        const page = await read(store, poster, target);
        expect(page.status).toBe(200);
        const body = page.body as {
          threads: { message: { id: string } }[];
          scanned?: number;
        };
        return { ids: body.threads.map(({ message }) => message.id), body };
      };
      expect(await ids("/threads?channel=ops&label=state=open")).toMatchObject({
        ids: ["1", "3"],
        body: { scanned: 3 },
      });
      expect(
        (await ids("/threads?channel=ops&label=state=closed|open")).ids,
      ).toEqual(["1", "3"]);
      expect(
        (await ids("/threads?channel=ops&label=state=closed")).ids,
      ).toEqual([]);
      expect((await ids("/threads?channel=ops&label=state")).ids).toEqual([
        "1",
        "3",
      ]);
      expect(
        (await ids("/threads?channel=ops&limit=1")).body,
      ).not.toHaveProperty("scanned");
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "a forward thread page that fills its limit continues from its last thread",
  async () => {
    const state = new LocalState(":memory:");
    try {
      const owner = await state.open(true);
      const client = owner!.client("~builtin/board", actor);
      const store: BoardStore = async (_write, _actor, _signal, run) =>
        run(client);
      const viewer = caller(() => true);
      for (const text of ["one", "two", "three"])
        await post(store, viewer, { channel: "ops", text });
      const seen: string[] = [];
      let after = "0";
      for (let page = 0; page < 4; page++) {
        const response = await read(
          store,
          viewer,
          `/threads?channel=ops&after=${after}&limit=1`,
        );
        const body = response.body as {
          threads: { message: { text: string } }[];
          cursor: string;
        };
        seen.push(...body.threads.map(({ message }) => message.text));
        after = body.cursor;
      }
      expect(seen).toEqual(["one", "two", "three"]);
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "a reply stays posted when its old activity row was already removed",
  async () => {
    const state = new LocalState(":memory:");
    try {
      const owner = await state.open(true);
      const client = owner!.client("~builtin/board", actor);
      const racing = {
        ...client,
        delete: () => {
          throw new ForgeFailure({
            code: "REVISION_CONFLICT",
            retry: "safe",
            message: "Row changed.",
          });
        },
      };
      const store: BoardStore = async (_write, _actor, _signal, run) =>
        run(racing);
      const poster = caller(() => true);
      const root = await post(store, poster, { channel: "ops", text: "root" });
      const { id } = (root.body as { message: { id: string } }).message;
      expect(
        await post(store, poster, { channel: "ops", text: "reply", re: id }),
      ).toMatchObject({ status: 201 });
    } finally {
      await state.close();
    }
  },
  timeout,
);
