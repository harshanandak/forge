import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ChatMessageRef } from "../../src/contract/chat.ts";
import type { HubDb } from "../../src/contract/runtime.ts";
import { createHubCore } from "../../src/core/index.ts";
import { createT3Delivery } from "../../src/core/replies.ts";
import { createHostReply } from "../../src/core/reply.ts";
import {
  createReplyIntents,
  newReplyIntentId,
} from "../../src/core/reply-intents.ts";
import { FakeChatPort } from "../fakes/fake-chat.ts";
import {
  baseFixture,
  channel,
  thread,
  type BaseFixture,
} from "./base-fixture.ts";
import { a, b, closeDb, openDb, p1, seedHost, value } from "./fixture.ts";
import { host, slackA, slackB } from "./fakes.ts";
import { approveHolds } from "./hold-fixture.ts";
import {
  crashAnswer,
  crashBinding,
  crashExit,
  crashSource,
} from "./reply-crash.fixture.ts";

const timeout = 30_000;

async function crashFixture(direct = false) {
  const f = await baseFixture();
  seedHost(f.db);
  const { sessionId } = value(
    f.core.hookSession(host, { ...crashBinding, source: "startup" }),
  );
  const target = {
    channelId: direct ? "D00000001" : channel,
    chatThreadId: direct ? "slack:D00000001:10.000001" : thread,
    slackUserId: slackA,
    isDirect: direct,
    mentionsBot: !direct,
  };
  await f.emit("original question", target);
  if (direct) await f.emit(p1, target);
  const original = f
    .read(sessionId)
    .items.find(({ text }) => text === "original question");
  expect(original?.conversationId).toBeDefined();
  f.ack(sessionId, [original!.itemId]);
  return { f, sessionId, target, original: original! };
}

function crash(f: BaseFixture, kind: string, boundary: string, itemId: string) {
  const entry = fileURLToPath(
    new URL("./reply-crash.fixture.ts", import.meta.url),
  );
  const child = spawnSync(
    process.execPath,
    [
      "run",
      "--no-env-file",
      "--no-install",
      entry,
      f.path,
      kind,
      boundary,
      itemId,
    ],
    {
      encoding: "utf8",
      env: { SystemRoot: process.env.SystemRoot },
      timeout: 10_000,
      windowsHide: true,
    },
  );
  if (child.error) throw child.error;
  if (child.status !== crashExit)
    throw new Error(
      "Crash fixture did not reach the requested boundary: " + child.stderr,
    );
}

function reopen(f: BaseFixture, wrap = (db: HubDb) => db) {
  closeDb(f.db);
  const db = openDb(f.path);
  const chat = new FakeChatPort(f.config.slack.teamId);
  const core = createHubCore({ ...f.deps, db: wrap(db), chat });
  return { core, db, chat };
}

test(
  "F04 startup releases a prepared T3 claim when replay is paused",
  async () => {
    const { f, sessionId, target, original } = await crashFixture();
    crash(f, "t3", "claim", original.itemId);
    createT3Delivery(f.context, f.config.doorbells[0]!, crashSource).accept({
      kind: "snapshot",
      sequence: 3,
    });
    await f.emit("later question", target);
    f.read(sessionId);
    const caller = f.caller();
    const { core, db, chat } = reopen(f);
    try {
      await core.start();
      expect(db.prepare("SELECT phase FROM reply_intents").all()).toEqual([
        { phase: "refused" },
      ]);
      expect(
        db.prepare("SELECT answered FROM reply_owed ORDER BY rowid").all(),
      ).toEqual([{ answered: 0 }, { answered: 0 }]);
      expect(db.prepare("SELECT state FROM t3_outbox").get()).toEqual({
        state: "pending",
      });
      expect(
        db.prepare("SELECT kind,snapshot_sequence FROM t3_incidents").all(),
      ).toEqual([{ kind: "replay_unavailable", snapshot_sequence: 3 }]);
      expect(chat.writes).toEqual([]);
      const reply = await core.reply(caller, {
        sessionId,
        conversationId: original.conversationId!,
        text: "Manual answer after the replay pause.",
      });
      expect(reply.ok).toBe(true);
      expect(
        chat.writes.filter(({ name }) => name === "postText"),
      ).toHaveLength(1);
    } finally {
      await core.close();
    }
  },
  timeout,
);

test(
  "F04 startup preserves a confirmed journal when intent settlement fails once",
  async () => {
    const { f, original } = await crashFixture();
    crash(f, "t3", "confirmed journal", original.itemId);
    expect(f.col("reply_intents", "phase")).toEqual(["sending"]);
    expect(
      f.rows(
        "meta WHERE key GLOB 'agent-post:*'",
        "json_extract(value,'$.phase') AS phase",
      ),
    ).toEqual([{ phase: "confirmed" }]);
    const fault = new Error("Injected confirmation write failure");
    let attempts = 0;
    const { core, db, chat } = reopen(f, (db) => ({
      ...db,
      prepare(sql) {
        const stmt = db.prepare(sql);
        if (!sql.includes("UPDATE reply_intents SET phase='confirmed'"))
          return stmt;
        return {
          get: stmt.get.bind(stmt),
          all: stmt.all.bind(stmt),
          run(...args) {
            if (++attempts === 1) throw fault;
            return stmt.run(...args);
          },
        };
      },
    }));
    try {
      const failed = await core.start().then(
        () => false,
        (error: unknown) => {
          expect(error).toBe(fault);
          return true;
        },
      );
      expect(attempts).toBeGreaterThan(0);
      expect(db.prepare("SELECT phase FROM reply_intents").get()).toEqual({
        phase: failed ? "sending" : "confirmed",
      });
      expect(db.prepare("SELECT state FROM t3_outbox").get()).toEqual({
        state: failed ? "posting" : "posted",
      });
      expect(db.prepare("SELECT answered FROM reply_owed").get()).toEqual({
        answered: 1,
      });
      expect(
        db.prepare("SELECT key FROM meta WHERE key GLOB 'agent-post:*'").all(),
      ).toHaveLength(Number(failed));
      expect(chat.writes).toEqual([]);
    } finally {
      await core.close();
    }
    const restart = createHubCore({ ...f.deps, db, chat });
    try {
      await restart.start();
      expect(db.prepare("SELECT phase FROM reply_intents").get()).toEqual({
        phase: "confirmed",
      });
      expect(db.prepare("SELECT state FROM t3_outbox").get()).toEqual({
        state: "posted",
      });
      expect(chat.writes).toEqual([]);
    } finally {
      await restart.close();
    }
  },
  timeout,
);

test(
  "F04 a confirmed DM returns its receipt and a persistence warning",
  async () => {
    const { f, sessionId, original } = await crashFixture(true);
    const intentId = newReplyIntentId();
    const input = {
      sessionId,
      conversationId: original.conversationId!,
      text: crashAnswer,
    };
    expect(
      createReplyIntents(f.context).prepare({
        ...input,
        intentId,
        kind: "stop",
        personId: a.personId,
        itemIds: [original.itemId],
      }).status,
    ).toBe("prepared");
    f.db
      .exec(`CREATE TRIGGER fail_dm_confirmation BEFORE UPDATE OF phase ON reply_intents
      WHEN NEW.phase='confirmed' BEGIN SELECT RAISE(ABORT,'cannot save DM confirmation'); END`);
    const post = f.chat.postText.bind(f.chat);
    const receipts: ChatMessageRef[] = [];
    f.chat.postText = async (...args) => {
      const ref = await post(...args);
      receipts.push(ref);
      return ref;
    };
    const result = await createHostReply(f.context)(
      f.caller(),
      input,
      intentId,
    );
    expect(receipts).toHaveLength(1);
    const ref = receipts[0]!;
    expect(result).toMatchObject({
      ok: true,
      value: {
        chatMessageId: ref.chatMessageId,
        persistenceWarning: { code: "REPLY_STATE_UNSAVED" },
      },
    });
    expect(
      f.rows(
        "meta WHERE key GLOB 'agent-post:*'",
        "json_extract(value,'$.phase') AS phase, json_extract(value,'$.ref.chatMessageId') AS id",
      ),
    ).toEqual([{ phase: "confirmed", id: ref.chatMessageId }]);
    expect(f.col("reply_intents", "phase")).toEqual(["sending"]);
    f.db.exec("DROP TRIGGER fail_dm_confirmation");
    const { core, chat, db } = reopen(f);
    try {
      await core.start();
      expect(
        db.prepare("SELECT phase,chat_ref FROM reply_intents").get(),
      ).toEqual({
        phase: "confirmed",
        chat_ref: JSON.stringify(ref),
      });
      expect(chat.writes).toEqual([]);
    } finally {
      await core.close();
    }
  },
  timeout,
);

test(
  "F04 a recovered reply addresses the captured sender instead of a later question",
  async () => {
    const { f, sessionId, original } = await crashFixture();
    crash(f, "stop", "claim", original.itemId);
    f.advance(1);
    await f.follow("later question", {
      slackUserId: slackB,
      mentionedSlackUserIds: [slackA],
    });
    await approveHolds(f);
    const later = f
      .read(sessionId)
      .items.find(({ text }) => text === "later question");
    expect(later?.conversationId).toBe(original.conversationId);
    expect(
      f.col("inbox_items WHERE item_id=?", "sender_person_id", later!.itemId),
    ).toEqual([b.personId]);
    const { core, chat, db } = reopen(f);
    try {
      await core.start();
      expect(
        chat.writes
          .filter(({ name }) => name === "postText")
          .map(({ args }) => args[1]),
      ).toEqual([a.displayName + "'s agent: " + crashAnswer]);
      expect(
        db.prepare("SELECT answered FROM reply_owed ORDER BY rowid").all(),
      ).toEqual([{ answered: 1 }, { answered: 0 }]);
    } finally {
      await core.close();
    }
  },
  timeout,
);

for (const kind of ["stop", "t3"] as const) {
  for (const direct of [false, true]) {
    const boundaries = direct
      ? (["claim", "sending"] as const)
      : (["claim", "sending", "recovery refusal"] as const);
    test.each(boundaries)(
      "F04 recovers " +
        kind +
        (direct ? " in a DM" : " in a shared thread") +
        " after %s",
      async (boundary) => {
        const { f, sessionId, target, original } = await crashFixture(direct);
        const { itemId } = original;
        crash(
          f,
          kind,
          boundary === "recovery refusal" ? "claim" : boundary,
          itemId,
        );
        expect(f.col("reply_owed", "answered")).toEqual([1]);
        if (boundary !== "sending")
          expect(f.col("meta WHERE key GLOB 'agent-post:*'", "key")).toEqual(
            [],
          );

        await f.emit("later question", target);
        const later = f
          .read(sessionId)
          .items.find((item) => item.text === "later question");
        expect(later?.conversationId).toBe(original.conversationId);
        expect(f.col("reply_owed ORDER BY rowid", "answered")).toEqual([1, 0]);
        closeDb(f.db);

        async function restart(refuseRecovery = false) {
          const db = openDb(f.path);
          const chat = new FakeChatPort(f.config.slack.teamId);
          if (refuseRecovery) chat.nextWrite = { kind: "refused" };
          const core = createHubCore({ ...f.deps, db, chat });
          try {
            await core.start();
            return {
              posts: chat.writes.filter((call) => call.name === "postText"),
              intents: db
                .prepare(
                  "SELECT kind, phase, items, chat_ref FROM reply_intents",
                )
                .all(),
              owed: db
                .prepare(
                  "SELECT item_id, answered FROM reply_owed ORDER BY rowid",
                )
                .all(),
              outbox: db.prepare("SELECT state FROM t3_outbox").all(),
            };
          } finally {
            await core.close();
            closeDb(db);
          }
        }
        const refused = boundary === "recovery refusal";
        const first = await restart(refused);
        const confirmed = boundary === "claim";
        expect(first.posts.map(({ args }) => args.slice(0, 2))).toEqual(
          confirmed
            ? [
                [
                  { kind: "thread", chatThreadId: target.chatThreadId },
                  expect.stringContaining(crashAnswer),
                ],
              ]
            : [],
        );
        expect(
          first.intents.map(({ chat_ref: _ref, ...intent }) => intent),
        ).toEqual([
          {
            kind,
            phase: confirmed ? "confirmed" : refused ? "refused" : "unknown",
            items: JSON.stringify([itemId]),
          },
        ]);
        const receipt = first.intents[0]?.chat_ref;
        if (confirmed) {
          if (typeof receipt !== "string")
            throw new Error("Expected a saved chat reference");
          const ref: unknown = JSON.parse(receipt);
          expect(ref).toMatchObject({
            channelId: target.channelId,
            chatThreadId: target.chatThreadId,
          });
        } else expect(receipt).toBeNull();
        expect(first.owed).toEqual([
          { item_id: itemId, answered: Number(confirmed) },
          { item_id: later!.itemId, answered: 0 },
        ]);
        expect(first.outbox).toEqual(
          kind === "t3"
            ? [
                {
                  state: confirmed
                    ? "posted"
                    : refused
                      ? "pending"
                      : "ambiguous",
                },
              ]
            : [],
        );
        expect(await restart()).toEqual({ ...first, posts: [] });
      },
      timeout,
    );
  }
}
