import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createHubCore, nullTracker } from "../../src/core/index.ts";
import { FakeChatPort } from "../fakes/fake-chat.ts";
import { FakeHostBridge } from "../fakes/fake-host.ts";
import { mainFixture } from "../main/main-fixture.ts";
import { baseFixture, channel, thread } from "./base-fixture.ts";
import { doorbellFake, fakeHostCore } from "./base-fakes.ts";
import { button, host, slackA } from "./fakes.ts";
import {
  a,
  caller,
  closeDb,
  configPeople,
  fixture,
  onFixtureCleanup,
  openDb,
  p1,
  seedHost,
  seedToken,
  value,
} from "./fixture.ts";
import { crashAnswer, crashBinding, crashExit } from "./reply-crash.fixture.ts";

const timeout = 30_000;
const sweepMs = 60_000;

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
          .items.find((item) => item.text === "original question");
        expect(original?.conversationId).toBeDefined();
        const itemId = original!.itemId;
        f.ack(sessionId, [itemId]);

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
            boundary === "recovery refusal" ? "claim" : boundary,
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
            "Crash fixture did not reach the requested boundary: " +
              child.stderr,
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
        expect(later?.conversationId).toBe(original!.conversationId);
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

async function compositionFixture() {
  const f = await fixture();
  const chat = new FakeChatPort(f.config.slack.teamId);
  const doorbell = doorbellFake(true);
  const events: string[] = [];
  const db = {
    ...f.db,
    claimWorker() {
      events.push("claim");
      const claim = f.db.claimWorker();
      return {
        release() {
          events.push("release");
          claim.release();
        },
      };
    },
    close() {
      events.push("db.close");
      closeDb(f.db);
    },
  };
  const deps = {
    ...f,
    db,
    people: configPeople(f.config.people),
    doorbell: doorbell.port,
    tracker: nullTracker,
  };
  function track(core: ReturnType<typeof createHubCore>) {
    onFixtureCleanup(() => core.close());
    return core;
  }
  return { ...f, db, chat, deps, track, events, rings: doorbell.rings };
}

test(
  "C1 the exported factory builds a complete idle core",
  async () => {
    const f = await compositionFixture();
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const core = f.track(createHubCore({ ...f.deps, chat: f.chat }));
      expect(Object.keys(core).sort()).toEqual(
        Object.keys(fakeHostCore(core)).sort(),
      );
      expect(core.person(a.personId)).toMatchObject(a);
      expect(f.chat.calls.map(({ name }) => name)).toEqual([]);
      expect([...f.events, ...f.rings]).toEqual([]);
      expect(timers).toHaveBeenCalledTimes(0);
    } finally {
      timers.mockRestore();
    }
  },
  timeout,
);

for (const argv of [
  ["token", "create", "--person", a.personId],
  ["token", "revoke", "--token", "tok_fixture"],
  ["host", "create", "--person", a.personId],
  ["host", "revoke", "--host", "hst_fixture"],
  ["inbox", "--project", "prj_one"],
  ["send", "--project", "prj_one"],
]) {
  test(
    "C2 " + argv.slice(0, 2).join(" ") + " closes each acquired resource once",
    async () => {
      const f = await compositionFixture();
      const entry = mainFixture({
        loadConfig: () => f.config,
        loadCore: () =>
          Promise.resolve({
            nullTracker,
            openHubDb: () => f.db,
            createHubCore(deps) {
              const core = f.track(createHubCore(deps));
              return {
                ...core,
                close() {
                  f.events.push("core.close");
                  return core.close();
                },
              };
            },
          }),
        runAdminCommand: (args) => {
          f.events.push("admin");
          expect(args).toEqual(argv);
          return Promise.resolve(0);
        },
      });
      expect(await entry.run(argv)).toBe(0);
      expect(f.events).toEqual(["admin", "core.close", "db.close"]);
    },
    timeout,
  );
}

test(
  "C3 closing a core leaves the database to its caller",
  async () => {
    const f = await compositionFixture();
    const core = f.track(createHubCore(f.deps));
    const closing = core.close();
    expect(core.close()).toBe(closing);
    await closing;
    expect(f.events).toEqual([]);
    expect(f.db.prepare("SELECT 1 AS open").get()).toEqual({ open: 1 });
    await expect(core.start()).rejects.toThrow("Hub core is closed");
  },
  timeout,
);

test(
  "C3 concurrent starts share ownership, handlers and one sweep",
  async () => {
    const f = await compositionFixture();
    const originalStart = f.chat.start.bind(f.chat);
    const originalStop = f.chat.stop.bind(f.chat);
    f.chat.start = (handlers) => {
      f.events.push("start");
      return originalStart(handlers);
    };
    f.chat.stop = () => {
      f.events.push("stop");
      return originalStop();
    };
    const core = f.track(createHubCore({ ...f.deps, chat: f.chat }));
    const timers = spyOn(globalThis, "setTimeout");
    const cancel = spyOn(globalThis, "clearTimeout");
    try {
      const start = core.start();
      expect(core.start()).toBe(start);
      await start;
      expect(f.chat.calls[0]?.args[0]).toBe(core.chatHandlers);
      expect(f.events).toEqual(["claim", "start"]);
      const sweeps = timers.mock.calls
        .map(
          ([, delay], index) =>
            delay === sweepMs && timers.mock.results[index]?.value,
        )
        .filter(Boolean);
      expect(sweeps).toHaveLength(1);
      const close = core.close();
      expect(core.close()).toBe(close);
      await close;
      expect(f.events).toEqual(["claim", "start", "stop", "release"]);
      expect(cancel).toHaveBeenCalledWith(sweeps[0]);
    } finally {
      timers.mockRestore();
      cancel.mockRestore();
    }
  },
  timeout,
);

test(
  "C3 close during chat startup waits for it and cancels effect startup",
  async () => {
    const f = await compositionFixture();
    const core = f.track(createHubCore({ ...f.deps, chat: f.chat }));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalStart = f.chat.start.bind(f.chat);
    f.chat.start = async (handlers) => {
      entered.resolve();
      await release.promise;
      await originalStart(handlers);
    };
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const start = core.start();
      await entered.promise;
      const close = core.close();
      expect(f.events).toEqual(["claim"]);
      release.resolve();
      await Promise.all([start, close]);
      expect(f.chat.calls.map(({ name }) => name)).toEqual(["start", "stop"]);
      expect(f.events).toEqual(["claim", "release"]);
      expect(() => f.chat.emitAction(button("unused", "unused"))).toThrow(
        "fake chat is stopped",
      );
      expect(timers.mock.calls.some(([, delay]) => delay === sweepMs)).toBe(
        false,
      );
    } finally {
      release.resolve();
      timers.mockRestore();
    }
  },
  timeout,
);

test(
  "C3 a report queues during startup and a stalled edit cannot block bounded close",
  async () => {
    const f = await compositionFixture();
    const core = f.track(createHubCore({ ...f.deps, chat: f.chat }));
    seedHost(f.db);
    seedToken(f.db);
    const hostBridge = new FakeHostBridge(core, host);
    const { sessionId } = hostBridge.start("startup-report", "startup");
    f.db
      .prepare(
        `INSERT INTO asks VALUES ('ask_report','prj_one','work_request','work',
      ?,'per_a',0,'fixture','[]','[]','demo-12',NULL,'answered',1,2)`,
      )
      .run(sessionId);
    f.db
      .exec(`INSERT INTO permits VALUES ('permit_report','per_a','prj_one','request:ask_report',
      'demo-12','ask_report','approved_request','owner_approval',1,NULL)`);
    const chatRelease = Promise.withResolvers<void>();
    const edit = Promise.withResolvers<"edited">();
    let editing = false;
    f.chat.start = () => chatRelease.promise;
    f.chat.editSummary = () => {
      editing = true;
      return edit.promise;
    };
    const timers = spyOn(globalThis, "setTimeout");
    const start = core.start();
    try {
      await nextTurn();
      void core.report(caller, {
        sessionId,
        projectId: p1,
        requestAskId: "ask_report",
        state: "working",
        text: "Started approved work.",
      });
      await nextTurn();
      const editedEarly = editing;
      chatRelease.resolve();
      await nextTurn();
      expect(editing).toBe(true);
      const close = core.close();
      await nextTurn();
      const deadline = timers.mock.calls.find(([, delay]) => delay === 5_000);
      deadline?.[0]();
      const closedByDeadline = close.then(() => Boolean(deadline));
      const bounded = await Promise.race([closedByDeadline, nextTurn(false)]);
      expect(bounded).toBe(true);
      expect(editedEarly).toBe(false);
    } finally {
      chatRelease.resolve();
      edit.resolve("edited");
      await Promise.all([start, core.close()]);
      timers.mockRestore();
    }
  },
  timeout,
);

test(
  "C3 a failed chat startup stops chat and releases the worker claim",
  async () => {
    const f = await compositionFixture();
    const core = f.track(createHubCore({ ...f.deps, chat: f.chat }));
    const start = f.chat.start.bind(f.chat);
    f.chat.start = async (handlers) => {
      await start(handlers);
      throw new Error("injected chat failure");
    };
    await expect(core.start()).rejects.toThrow("injected chat failure");
    expect(f.chat.calls.map(({ name }) => name)).toEqual(["start", "stop"]);
    expect(f.events).toEqual(["claim", "release"]);
  },
  timeout,
);
