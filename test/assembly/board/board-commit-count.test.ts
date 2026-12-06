import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { channelRoutes } from "../../../src/assembly/board/channels.ts";
import { eventRoutes } from "../../../src/assembly/board/events.ts";
import { messageRoutes } from "../../../src/assembly/board/messages.ts";
import {
  forgePrincipal,
  type BoardCaller,
} from "../../../src/assembly/board/routes.ts";
import { boardStore } from "../../../src/assembly/board/store.ts";
import { threadRoutes } from "../../../src/assembly/board/threads.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import type { StorePort } from "../../../src/ports/store.ts";

const actor = { kind: "agent", id: "commits" } as const;
const principal = forgePrincipal(actor);
const caller: BoardCaller = {
  actor,
  me: {
    actor: principal,
    principal,
    kind: "agent",
    handle: actor.id,
    name: "Commits",
    avatar: null,
    profile: null,
    expiresAt: null,
    can: { "*": ["read", "post", "react", "label"] },
  },
  allows: () => true,
};

function countingStore(base: StorePort, tally: { commits: number }): StorePort {
  return {
    async open(options) {
      const result = await base.open(options);
      if (!result.ok) return result;
      const db = result.handle.value;
      let depth = 0;
      let wrote = false;
      const mark = (changed: boolean) => {
        if (!changed) return;
        if (depth > 0) wrote = true;
        else tally.commits++;
      };
      const value: typeof db = {
        ...db,
        exec(sql) {
          db.exec(sql);
          mark(true);
        },
        run(sql, params) {
          const outcome = db.run(sql, params);
          mark(outcome.changes > 0);
          return outcome;
        },
        transaction(body) {
          depth++;
          wrote = false;
          try {
            return db.transaction(body);
          } finally {
            depth--;
            if (wrote) tally.commits++;
            wrote = false;
          }
        },
      };
      return { ...result, handle: { ...result.handle, value } };
    },
  };
}

test("each Board write route commits once and Board reads commit nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-board-commits-"));
  const tally = { commits: 0 };
  const base = createSqliteStore(tmpdir());
  const counting = countingStore(base, tally);
  const deviceState = new LocalState(":memory:", counting);
  const projectState = new LocalState(":memory:", counting);
  try {
    const store = boardStore({
      root,
      stateRoot: root,
      deviceState,
      projectState,
      requestId: "board-commit-count",
    });
    const routes = [
      ...channelRoutes(store),
      ...messageRoutes(store),
      ...threadRoutes(store),
      ...eventRoutes(store),
    ];
    const send = async (
      method: "GET" | "POST",
      target: string,
      body?: object,
    ) => {
      const url = new URL(target, "http://board.test");
      const route = routes.find(
        (candidate) =>
          candidate.method === method && candidate.path.test(url.pathname),
      );
      if (!route) throw new Error(`No Board route for ${method} ${target}`);
      const before = tally.commits;
      const response = await route.handle(
        {
          path: url.pathname,
          query: url.searchParams,
          body: new TextEncoder().encode(JSON.stringify(body ?? {})),
          signal: new AbortController().signal,
        },
        caller,
      );
      return { status: response.status, commits: tally.commits - before };
    };

    const warmup = await send("POST", "/messages", {
      channel: "ops",
      text: "warm",
    });
    expect(warmup.status).toBe(201);
    expect(warmup.commits).toBeGreaterThan(0);

    const observed = {
      root: await send("POST", "/messages", { channel: "ops", text: "root" }),
      firstReply: await send("POST", "/messages", { re: "2", text: "one" }),
      secondReply: await send("POST", "/messages", { re: "2", text: "two" }),
      newChannel: await send("POST", "/channels", { path: "ops/sub" }),
      knownChannel: await send("POST", "/channels", { path: "ops/sub" }),
      edit: await send("POST", "/messages/2/edit", { text: "edited" }),
      react: await send("POST", "/messages/2/reactions", { emoji: "eyes" }),
      label: await send("POST", "/messages/2/labels", { set: { tag: "a" } }),
      remove: await send("POST", "/messages/2/delete", {}),
      messages: await send("GET", "/messages?channel=ops"),
      message: await send("GET", "/messages/1"),
      replies: await send("GET", "/messages/2?limit=5"),
      channels: await send("GET", "/channels"),
      threads: await send("GET", "/threads?channel=ops"),
      events: await send("GET", "/events?last=5"),
      typing: await send("POST", "/messages/1/typing", { status: "typing" }),
    };
    expect(
      Object.fromEntries(
        Object.entries(observed).map(([name, { status, commits }]) => [
          name,
          [status, commits],
        ]),
      ),
    ).toEqual({
      root: [201, 1],
      firstReply: [201, 1],
      secondReply: [201, 1],
      newChannel: [201, 1],
      knownChannel: [200, 0],
      edit: [200, 1],
      react: [200, 1],
      label: [200, 1],
      remove: [200, 1],
      messages: [200, 0],
      message: [200, 0],
      replies: [200, 0],
      channels: [200, 0],
      threads: [200, 0],
      events: [200, 0],
      typing: [200, 0],
    });
  } finally {
    await projectState.close();
    await deviceState.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
