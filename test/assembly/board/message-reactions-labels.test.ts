import { expect, test } from "bun:test";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { messageRoutes } from "../../../src/assembly/board/messages.ts";
import type {
  BoardCaller,
  BoardRoute,
} from "../../../src/assembly/board/routes.ts";
import type { BoardStore } from "../../../src/assembly/board/store.ts";

const timeout = 15_000;

function callerFor(id: string, allows?: BoardCaller["allows"]): BoardCaller {
  const principal = `forge:agent:${id}` as const;
  return {
    actor: { kind: "agent", id },
    me: {
      actor: principal,
      principal,
      kind: "agent",
      handle: id,
      name: id,
      avatar: null,
      profile: null,
      expiresAt: null,
      can: { "*": ["read", "post", "react", "label"] },
    },
    allows:
      allows ??
      ((permission) => permission !== "sync" && permission !== "manage"),
  };
}

const deniedRead: BoardCaller["allows"] = () => false;
const deniedPost: BoardCaller["allows"] = (permission) => permission === "read";

async function openStore() {
  const state = new LocalState(":memory:");
  const owner = await state.open(true);
  expect(owner).toBeDefined();
  const store: BoardStore = async (_write, actor, _signal, run) =>
    run(owner!.client("~builtin/board", actor));
  return { store, routes: messageRoutes(store), close: () => state.close() };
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
    labels: Record<string, string>;
    reactions: Record<string, string[]>;
  };
}

test(
  "reacts to a message and takes the reaction back without touching its revision",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "noted");
      const reacted = await call(
        routes,
        caller,
        "POST",
        `/messages/${posted.id}/reactions`,
        { emoji: "eyes" },
      );
      expect(reacted).toEqual({ status: 200, body: { ok: true } });
      const seen = await threadAs(routes, caller, posted.id);
      expect(seen.reactions).toEqual({ eyes: [caller.me.actor] });
      expect(seen.version).toBe(posted.version + 1);
      expect(seen.revision).toBe(posted.revision);
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/reactions`, {
          emoji: ":eyes:",
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect((await threadAs(routes, caller, posted.id)).version).toBe(
        seen.version,
      );
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/reactions`, {
          emoji: "eyes",
          remove: true,
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      const cleared = await threadAs(routes, caller, posted.id);
      expect(cleared.reactions).toEqual({});
      expect(cleared.version).toBe(seen.version + 1);
      expect(cleared.revision).toBe(posted.revision);
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/reactions`, {
          emoji: "eyes",
          remove: true,
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect((await threadAs(routes, caller, posted.id)).version).toBe(
        cleared.version,
      );
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "keeps reactions per actor and refuses reaction writes it cannot make",
  async () => {
    const { routes, close } = await openStore();
    try {
      const first = callerFor("first");
      const second = callerFor("second");
      const posted = await postAs(routes, first, "ops", "noted");
      expect(
        await call(routes, second, "POST", `/messages/${posted.id}/reactions`, {
          emoji: "eyes",
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect(
        await call(routes, first, "POST", `/messages/${posted.id}/reactions`, {
          emoji: "eyes",
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect((await threadAs(routes, first, posted.id)).reactions).toEqual({
        eyes: [second.me.actor, first.me.actor],
      });
      expect(
        await call(
          routes,
          callerFor("blind", deniedRead),
          "POST",
          `/messages/${posted.id}/reactions`,
          { emoji: "eyes" },
        ),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "message_not_found" } },
      });
      expect(
        await call(
          routes,
          callerFor("quiet", deniedPost),
          "POST",
          `/messages/${posted.id}/reactions`,
          { emoji: "eyes" },
        ),
      ).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
      expect(
        await call(routes, first, "POST", "/messages/999/reactions", {
          emoji: "eyes",
        }),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "message_not_found" } },
      });
      await call(routes, first, "POST", `/messages/${posted.id}/delete`, {});
      expect(
        await call(routes, first, "POST", `/messages/${posted.id}/reactions`, {
          emoji: "eyes",
        }),
      ).toMatchObject({
        status: 400,
        body: { error: { code: "message_deleted" } },
      });
      const fresh = await postAs(routes, first, "ops", "fresh");
      for (const body of [
        {},
        { emoji: "" },
        { emoji: "not an emoji!" },
        { emoji: "constructor" },
        { emoji: "eyes", remove: "yes" },
        { emoji: "eyes", extra: true },
      ]) {
        expect(
          await call(
            routes,
            first,
            "POST",
            `/messages/${fresh.id}/reactions`,
            body,
          ),
          JSON.stringify(body),
        ).toMatchObject({
          status: 400,
          body: { error: { code: "invalid_request" } },
        });
      }
      expect((await threadAs(routes, first, fresh.id)).reactions).toEqual({});
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "labels a message and unsets its labels without touching its revision",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "noted");
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
          set: { state: "open" },
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      const labeled = await threadAs(routes, caller, posted.id);
      expect(labeled.labels).toEqual({ state: "open" });
      expect(labeled.version).toBe(posted.version + 1);
      expect(labeled.revision).toBe(posted.revision);
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
          unset: ["state"],
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      const cleared = await threadAs(routes, caller, posted.id);
      expect(cleared.labels).toEqual({});
      expect(cleared.version).toBe(labeled.version + 1);
      expect(cleared.revision).toBe(posted.revision);
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "holds a label write to its if precondition and changes nothing on a miss",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "claim");
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
          set: { owner: "first" },
          if: { owner: null },
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      const conflict = await call(
        routes,
        caller,
        "POST",
        `/messages/${posted.id}/labels`,
        {
          set: { owner: "second" },
          if: { owner: null },
        },
      );
      expect(conflict).toMatchObject({
        status: 409,
        body: { error: { code: "label_conflict" } },
      });
      expect(
        (conflict.body as { error: { message: string } }).error.message,
      ).toContain("owner");
      expect((await threadAs(routes, caller, posted.id)).labels).toEqual({
        owner: "first",
      });
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
          unset: ["owner"],
          if: { owner: "first" },
        }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect((await threadAs(routes, caller, posted.id)).labels).toEqual({});
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
          unset: ["owner"],
          if: { owner: null },
        }),
      ).toEqual({ status: 200, body: { ok: true } });
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "lands one of three racing label claims at a null precondition",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "race");
      const racing = await Promise.all(
        ["one", "two", "three"].map((owner) =>
          call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
            set: { owner },
            if: { owner: null },
          }),
        ),
      );
      expect(racing.filter((response) => response.status === 200)).toHaveLength(
        1,
      );
      for (const response of racing.filter((entry) => entry.status !== 200))
        expect(response).toMatchObject({
          status: 409,
          body: { error: { code: "label_conflict" } },
        });
      const winner = racing.find((response) => response.status === 200);
      expect((await threadAs(routes, caller, posted.id)).labels).toEqual({
        owner: ["one", "two", "three"][racing.indexOf(winner!)]!,
      });
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "a label claim whose read went stale before its commit loses to the claim that landed",
  async () => {
    const state = new LocalState(":memory:");
    try {
      const owner = await state.open(true);
      let rivalLanded = false;
      const store: BoardStore = async (_write, actor, _signal, run) => {
        const client = owner!.client("~builtin/board", actor);
        return run({
          ...client,
          putMany: (entries, options) => {
            const [target] = entries;
            const row = target && client.get(target.key);
            if (!rivalLanded && row && target.key.startsWith("msg:")) {
              rivalLanded = true;
              const value = row.value as Record<string, unknown>;
              client.putMany([
                {
                  key: target.key,
                  value: { ...value, labels: { owner: "rival" } },
                  expectRevision: row.revision,
                },
              ]);
            }
            return client.putMany(entries, options);
          },
        });
      };
      const routes = messageRoutes(store);
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "stale");
      rivalLanded = false;
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
          set: { owner: "late" },
          if: { owner: null },
        }),
      ).toMatchObject({
        status: 409,
        body: { error: { code: "label_conflict" } },
      });
      expect(rivalLanded).toBe(true);
      expect((await threadAs(routes, caller, posted.id)).labels).toEqual({
        owner: "rival",
      });
    } finally {
      await state.close();
    }
  },
  timeout,
);

test(
  "refuses label writes it cannot make or parse",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "noted");
      expect(
        await call(
          routes,
          callerFor("blind", deniedRead),
          "POST",
          `/messages/${posted.id}/labels`,
          { set: { state: "open" } },
        ),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "message_not_found" } },
      });
      expect(
        await call(
          routes,
          callerFor("quiet", deniedPost),
          "POST",
          `/messages/${posted.id}/labels`,
          { set: { state: "open" } },
        ),
      ).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
      expect(
        await call(routes, caller, "POST", "/messages/999/labels", {
          set: { state: "open" },
        }),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "message_not_found" } },
      });
      await call(routes, caller, "POST", `/messages/${posted.id}/delete`, {});
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
          set: { state: "open" },
        }),
      ).toMatchObject({
        status: 400,
        body: { error: { code: "message_deleted" } },
      });
      const fresh = await postAs(routes, caller, "ops", "fresh");
      const many: Record<string, string | null> = {};
      for (let index = 0; index < 17; index++) many[`key${index}`] = null;
      for (const body of [
        {},
        { if: { state: null } },
        { set: { Bad: "open" } },
        {
          set: {
            "a-very-long-key-that-runs-past-the-sixty-four-character-limit-xyz":
              "open",
          },
        },
        { set: { state: "a\u0001b" } },
        { set: { state: "x".repeat(257) } },
        { set: { state: 2 } },
        { unset: "state" },
        { unset: [2] },
        { set: { state: "open" }, if: many },
        { set: { state: "open" }, if: { state: 2 } },
        { set: { state: "open" }, extra: true },
      ]) {
        expect(
          await call(
            routes,
            caller,
            "POST",
            `/messages/${fresh.id}/labels`,
            body,
          ),
          JSON.stringify(body),
        ).toMatchObject({
          status: 400,
          body: { error: { code: "invalid_request" } },
        });
      }
      expect((await threadAs(routes, caller, fresh.id)).labels).toEqual({});
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "raises the version with each edit, reaction, and label while only edits move the revision",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "before");
      let version = posted.version;
      const revision = posted.revision;
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/edit`, {
          text: "after",
        }),
      ).toMatchObject({ status: 200 });
      let message = await threadAs(routes, caller, posted.id);
      expect(message.version).toBeGreaterThan(version);
      version = message.version;
      expect(message.revision).not.toBe(revision);
      const edited = message.revision;
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/reactions`, {
          emoji: "eyes",
        }),
      ).toMatchObject({ status: 200 });
      message = await threadAs(routes, caller, posted.id);
      expect(message.version).toBeGreaterThan(version);
      version = message.version;
      expect(message.revision).toBe(edited);
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/labels`, {
          set: { state: "open" },
        }),
      ).toMatchObject({ status: 200 });
      message = await threadAs(routes, caller, posted.id);
      expect(message.version).toBeGreaterThan(version);
      expect(message.revision).toBe(edited);
      expect(message.reactions).toEqual({ eyes: [caller.me.actor] });
      expect(message.labels).toEqual({ state: "open" });
      expect(message.text).toBe("after");
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "shows typing without storing a message change",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const posted = await postAs(routes, caller, "ops", "noted");
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/typing`, {
          status: "looking into it",
        }),
      ).toEqual({ status: 200, body: { targets: [] } });
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/typing`, {}),
      ).toEqual({ status: 200, body: { targets: [] } });
      const message = await threadAs(routes, caller, posted.id);
      expect(message.version).toBe(posted.version);
      expect(message.revision).toBe(posted.revision);
      expect(message.text).toBe("noted");
      expect(
        await call(
          routes,
          callerFor("blind", deniedRead),
          "POST",
          `/messages/${posted.id}/typing`,
          {},
        ),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "message_not_found" } },
      });
      expect(
        await call(
          routes,
          callerFor("quiet", deniedPost),
          "POST",
          `/messages/${posted.id}/typing`,
          {},
        ),
      ).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
      expect(
        await call(routes, caller, "POST", "/messages/999/typing", {}),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "message_not_found" } },
      });
      await call(routes, caller, "POST", `/messages/${posted.id}/delete`, {});
      expect(
        await call(routes, caller, "POST", `/messages/${posted.id}/typing`, {}),
      ).toMatchObject({
        status: 404,
        body: { error: { code: "message_not_found" } },
      });
      const fresh = await postAs(routes, caller, "ops", "fresh");
      for (const body of [
        { status: "" },
        { status: "   " },
        { status: "x".repeat(51) },
        { status: 2 },
        { status: "looking", extra: true },
      ]) {
        expect(
          await call(
            routes,
            caller,
            "POST",
            `/messages/${fresh.id}/typing`,
            body,
          ),
          JSON.stringify(body),
        ).toMatchObject({
          status: 400,
          body: { error: { code: "invalid_request" } },
        });
      }
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "reactions need react and labels need label, not post",
  async () => {
    const { routes, close } = await openStore();
    try {
      const author = callerFor("author");
      const posted = await postAs(routes, author, "ops", "grants");
      const poster = callerFor(
        "poster",
        (permission) => permission === "read" || permission === "post",
      );
      for (const [path, body] of [
        ["reactions", { emoji: "eyes" }],
        ["labels", { set: { state: "open" } }],
      ] as const)
        expect(
          await call(
            routes,
            poster,
            "POST",
            `/messages/${posted.id}/${path}`,
            body,
          ),
          path,
        ).toMatchObject({
          status: 403,
          body: { error: { code: "forbidden" } },
        });
      const tagger = callerFor("tagger", (permission) => permission !== "post");
      expect(
        await call(routes, tagger, "POST", `/messages/${posted.id}/reactions`, {
          emoji: "eyes",
        }),
      ).toMatchObject({ status: 200 });
      expect(
        await call(routes, tagger, "POST", `/messages/${posted.id}/labels`, {
          set: { state: "open" },
        }),
      ).toMatchObject({ status: 200 });
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "label writes refuse keys under board.",
  async () => {
    const { routes, close } = await openStore();
    try {
      const author = callerFor("author");
      const posted = await postAs(routes, author, "ops", "reserved");
      for (const body of [
        { set: { "board.task": "completed" } },
        { unset: ["board.task"] },
        { set: { state: "open", "board.owner": "x" } },
      ])
        expect(
          await call(
            routes,
            author,
            "POST",
            `/messages/${posted.id}/labels`,
            body,
          ),
          JSON.stringify(body),
        ).toMatchObject({
          status: 400,
          body: { error: { code: "reserved_label" } },
        });
      expect((await threadAs(routes, author, posted.id)).labels).toEqual({});
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "posting labels checks channel permission and reserved keys before storage",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const limited = callerFor(
        "team",
        (permission, channel) => permission !== "label" || channel !== "ops",
      );
      const post = (actor: BoardCaller, labels: object) =>
        call(routes, actor, "POST", "/messages", {
          channel: "ops",
          text: "note",
          labels,
        });
      expect(
        await Promise.all([
          post(limited, { owner: "me" }),
          post(caller, { "board.owner": "me" }),
        ]),
      ).toMatchObject([
        { status: 403 },
        { status: 400, body: { error: { code: "reserved_label" } } },
      ]);
      expect((await postAs(routes, limited, "ops", "allowed")).id).toBe("1");
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "a label claim reports label_conflict after four conflicting attempts",
  async () => {
    let attempts = 0;
    const routes = messageRoutes(() => {
      attempts++;
      throw new ForgeFailure({
        code: "REVISION_CONFLICT",
        message: "Concurrent write",
        retry: "safe",
      });
    });
    expect(
      await call(routes, callerFor("team"), "POST", "/messages/1/labels", {
        set: { owner: "me" },
        if: { owner: null },
      }),
    ).toMatchObject({
      status: 409,
      body: { error: { code: "label_conflict" } },
    });
    expect(attempts).toBe(4);
  },
  timeout,
);

test(
  "thumb aliases add once and remove across spellings",
  async () => {
    const { routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const { id } = await postAs(routes, caller, "ops", "vote");
      const react = (emoji: string, remove = false) =>
        call(routes, caller, "POST", `/messages/${id}/reactions`, {
          emoji,
          remove,
        });
      for (const [sign, short, name] of [
        ["+1", "thumbsup", "thumbs_up"],
        ["-1", "thumbsdown", "thumbs_down"],
      ] as const) {
        await react(sign);
        await react(short);
        await react(name);
        expect((await threadAs(routes, caller, id)).reactions).toEqual({
          [name]: [caller.me.actor],
        });
        await react(short, true);
        expect((await threadAs(routes, caller, id)).reactions).toEqual({});
      }
    } finally {
      await close();
    }
  },
  timeout,
);

test(
  "legacy alias reactions merge on read and remain removable by actor",
  async () => {
    const { store, routes, close } = await openStore();
    try {
      const caller = callerFor("team");
      const { id } = await postAs(routes, caller, "ops", "legacy");
      await store(true, caller.actor, new AbortController().signal, (owner) => {
        const key = "msg:" + id.padStart(128, "0");
        const row = owner!.get(key)!;
        const reactions = {
          "+1": [caller.me.actor, "other"],
          thumbsup: [caller.me.actor],
          thumbs_up: ["other"],
        };
        owner!.putMany([
          {
            key,
            value: { ...(row.value as object), reactions },
            expectRevision: row.revision,
          },
        ]);
      });
      expect((await threadAs(routes, caller, id)).reactions).toEqual({
        thumbs_up: ["other", caller.me.actor],
      });
      await call(routes, caller, "POST", `/messages/${id}/reactions`, {
        emoji: "+1",
        remove: true,
      });
      expect((await threadAs(routes, caller, id)).reactions).toEqual({
        thumbs_up: ["other"],
      });
    } finally {
      await close();
    }
  },
  timeout,
);
