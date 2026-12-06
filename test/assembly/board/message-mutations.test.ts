import { expect, test } from "bun:test";
import { LocalState } from "../../../src/assembly/state.ts";
import { messageRoutes } from "../../../src/assembly/board/messages.ts";
import type {
  BoardCaller,
  BoardRoute,
} from "../../../src/assembly/board/routes.ts";
import type { BoardStore } from "../../../src/assembly/board/store.ts";

const timeout = 15_000;

function callerFor(id: string, profile: string | null = null): BoardCaller {
  const principal = `forge:agent:${id}` as const;
  const actor = profile === null ? principal : `${principal}+${profile}`;
  return {
    actor: { kind: "agent", id },
    me: {
      actor,
      principal,
      kind: "agent",
      handle: profile === null ? id : `${id}/${profile}`,
      name: profile ?? id,
      avatar: null,
      profile,
      expiresAt: null,
      can: { "*": ["read", "post"] },
    },
    allows: (permission) => permission === "read" || permission === "post",
  };
}

async function openStore() {
  const state = new LocalState(":memory:");
  const owner = await state.open(true);
  expect(owner).toBeDefined();
  const store: BoardStore = async (_write, actor, _signal, run) =>
    run(owner!.client("~builtin/board", actor));
  return { routes: messageRoutes(store), close: () => state.close() };
}

async function call(
  routes: readonly BoardRoute[],
  caller: BoardCaller,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
) {
  const route = routes.find(
    (entry) => entry.method === method && entry.path.test(path),
  );
  expect(route).toBeDefined();
  return route!.handle(
    {
      path,
      query: new URLSearchParams(),
      body: new TextEncoder().encode(JSON.stringify(body ?? {})),
      signal: new AbortController().signal,
    },
    caller,
  );
}

async function postAs(
  routes: readonly BoardRoute[],
  caller: BoardCaller,
  channel: string,
  text: string,
) {
  const response = await call(routes, caller, "POST", "/messages", {
    channel,
    text,
  });
  expect(response.status).toBe(201);
  return (
    response.body as {
      message: { id: string; revision: number; version: number };
    }
  ).message;
}

async function threadAs(
  routes: readonly BoardRoute[],
  caller: BoardCaller,
  id: string,
) {
  const route = routes.find(
    (entry) => entry.method === "GET" && entry.path.test(`/messages/${id}`),
  );
  expect(route).toBeDefined();
  const response = await route!.handle(
    {
      path: `/messages/${id}`,
      query: new URLSearchParams(),
      body: new Uint8Array(),
      signal: new AbortController().signal,
    },
    caller,
  );
  expect(response.status).toBe(200);
  return (response.body as { message: Record<string, never> })
    .message as unknown as {
    id: string;
    text: string;
    deleted: boolean;
    version: number;
    revision: number;
    editedAt: string | null;
    labels: Record<string, string>;
    by: { actor: string; principal: string; profile: string | null };
  };
}

test(
  "edits a message and reports the new revision",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "before");
      const edited = await call(
        routes,
        caller,
        "POST",
        `/messages/${posted.id}/edit`,
        {
          text: "after",
        },
      );
      expect(edited).toEqual({ status: 200, body: { ok: true } });
      const message = await threadAs(routes, caller, posted.id);
      expect(message.text).toBe("after");
      expect(message.version).toBe(posted.version + 1);
      expect(message.revision).toBe(posted.revision + 1);
      expect(typeof message.editedAt).toBe("string");
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "refuses an edit at a stale revision",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "before");
      await call(routes, caller, "POST", `/messages/${posted.id}/edit`, {
        text: "once",
      });
      const stale = await call(
        routes,
        caller,
        "POST",
        `/messages/${posted.id}/edit`,
        {
          text: "twice",
          revision: posted.revision,
        },
      );
      expect(stale).toMatchObject({
        status: 409,
        body: { error: { code: "revision_conflict" } },
      });
      expect((await threadAs(routes, caller, posted.id)).text).toBe("once");
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "refuses an edit and delete of another principal's message",
  async () => {
    const { routes, close } = await openStore();
    try {
      const posted = await postAs(routes, callerFor("team"), "ops", "theirs");
      for (const action of ["edit", "delete"] as const) {
        const response = await call(
          routes,
          callerFor("other"),
          "POST",
          `/messages/${posted.id}/${action}`,
          action === "edit" ? { text: "mine" } : {},
        );
        expect(response).toMatchObject({ status: 403 });
      }
      expect((await threadAs(routes, callerFor("team"), posted.id)).text).toBe(
        "theirs",
      );
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "lets a principal edit its profile message but not the reverse",
  async () => {
    const { routes, close } = await openStore();
    try {
      const principal = callerFor("team");
      const profile = callerFor("team", "own");
      const other = callerFor("team", "other");
      const owned = await postAs(routes, profile, "ops", "profile text");
      const principalMessage = await postAs(
        routes,
        principal,
        "ops",
        "principal text",
      );
      const otherMessage = await postAs(routes, other, "ops", "other text");
      expect(
        await call(routes, profile, "POST", `/messages/${owned.id}/edit`, {
          text: "profile edit",
        }),
      ).toMatchObject({ status: 200 });
      for (const id of [principalMessage.id, otherMessage.id]) {
        expect(
          await call(routes, profile, "POST", `/messages/${id}/edit`, {
            text: "taking",
          }),
        ).toMatchObject({ status: 403 });
        expect(
          await call(routes, profile, "POST", `/messages/${id}/delete`, {}),
        ).toMatchObject({ status: 403 });
      }
      const ownedBy = (await threadAs(routes, principal, owned.id)).by.actor;
      expect(
        await call(routes, principal, "POST", `/messages/${owned.id}/edit`, {
          text: "principal edit",
        }),
      ).toMatchObject({ status: 200 });
      const message = await threadAs(routes, principal, owned.id);
      expect(message.text).toBe("principal edit");
      expect(message.by.actor).toBe(ownedBy);
      expect(
        await call(
          routes,
          principal,
          "POST",
          `/messages/${otherMessage.id}/delete`,
          {},
        ),
      ).toMatchObject({ status: 200 });
      expect((await threadAs(routes, principal, otherMessage.id)).deleted).toBe(
        true,
      );
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "deletes a message into a tombstone",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "gone");
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/delete`, {}),
      ).toEqual({ status: 200, body: { ok: true } });
      const message = await threadAs(routes, caller, posted.id);
      expect(message.deleted).toBe(true);
      expect(message.text).toBe("");
      expect(message.labels).toEqual({});
      expect(message.version).toBeGreaterThan(posted.version);
      expect(message.revision).toBeGreaterThan(posted.revision);
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/delete`, {}),
      ).toEqual({ status: 200, body: { ok: true } });
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "refuses an edit on a deleted message except at a stale revision",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "gone");
      await call(routes, caller, "POST", `/messages/${posted.id}/delete`, {});
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/edit`, {
          text: "late",
        }),
      ).toMatchObject({
        status: 400,
        body: { error: { code: "message_deleted" } },
      });
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/edit`, {
          text: "late",
          revision: posted.revision,
        }),
      ).toMatchObject({
        status: 409,
        body: { error: { code: "revision_conflict" } },
      });
      const tombstone = await threadAs(routes, caller, posted.id);
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/delete`, {
          revision: tombstone.revision,
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/delete`, {
          revision: posted.revision,
        }),
      ).toMatchObject({
        status: 409,
        body: { error: { code: "revision_conflict" } },
      });
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "lands one of three racing edits at one revision",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "race");
      const racing = await Promise.all(
        ["one", "two", "three"].map((text) =>
          call(routes, caller, "POST", `/messages/${posted.id}/edit`, {
            text,
            revision: posted.revision,
          }),
        ),
      );
      expect(racing.filter((response) => response.status === 200)).toHaveLength(
        1,
      );
      for (const response of racing.filter((entry) => entry.status !== 200))
        expect(response).toMatchObject({
          status: 409,
          body: { error: { code: "revision_conflict" } },
        });
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "rejects malformed edit and delete bodies",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "noted");
      for (const [path, body, status] of [
        [`/messages/${posted.id}/edit`, {}, 400],
        [`/messages/${posted.id}/edit`, { text: "  " }, 400],
        [`/messages/${posted.id}/edit`, { text: "ok", revision: "1" }, 400],
        [`/messages/${posted.id}/edit`, { text: "ok", extra: true }, 400],
        [`/messages/${posted.id}/delete`, { revision: "1" }, 400],
        [`/messages/999/delete`, {}, 404],
      ] as const) {
        expect(
          await call(routes, caller, "POST", path, body),
          `${path} ${JSON.stringify(body)}`,
        ).toMatchObject({ status });
      }
      expect(
        await call(routes, caller, "POST", "/messages/no-such/delete", {}),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "message_not_found" } },
      });
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "a post replay answers as posted until a delete leaves the tombstone",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const replay = async (text: string) =>
        (
          (await call(routes, caller, "POST", "/messages", {
            channel: "ops",
            text,
            id: "c1",
          })) as { body: { message: { id: string; text: string } } }
        ).body.message;
      const posted = await replay("secret");
      await call(routes, caller, "POST", `/messages/${posted.id}/edit`, {
        text: "edited",
      });
      expect((await replay("secret")).text).toBe("secret");
      await call(routes, caller, "POST", `/messages/${posted.id}/delete`, {});
      expect(await replay("secret")).toMatchObject({
        id: posted.id,
        text: "",
        deleted: true,
      });
      expect(await call(routes, caller, "GET", "/posts/c1")).toMatchObject({
        status: 200,
        body: { message: { text: "", deleted: true } },
      });
    } finally {
      await close();
    }
  },
  timeout,
);
