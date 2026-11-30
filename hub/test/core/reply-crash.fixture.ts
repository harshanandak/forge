import { dirname } from "node:path";
import { createCoreContext } from "../../src/core/core.ts";
import {
  createPeopleDirectory,
  nullTracker,
  openHubDb,
} from "../../src/core/index.ts";
import { createT3Delivery } from "../../src/core/replies.ts";
import { createHostReply } from "../../src/core/reply.ts";
import { createStop } from "../../src/core/stop.ts";
import { FakeChatPort } from "../fakes/fake-chat.ts";
import { configFixture } from "./config-fixture.ts";

export const crashBinding = {
  host: "claude",
  hostSessionId: "reply-crash",
  threadId: "thread-fixture",
} as const;
export const crashExit = 73;
export const crashAnswer = "Answer saved before the process stopped.";
export const crashSource = "crash-fixture";

if (import.meta.main) {
  const [, , path, kind, boundary, itemId] = process.argv;
  if (!path || !itemId || (kind !== "stop" && kind !== "t3")) {
    throw new Error("Missing crash fixture arguments");
  }
  const actual = openHubDb(path);
  const claimed = actual.prepare(
    "SELECT answered FROM reply_owed WHERE item_id=?",
  );
  let armed = false;
  const db = {
    ...actual,
    prepare(sql: string) {
      const stmt = actual.prepare(sql);
      if (
        boundary !== "confirmed journal" ||
        !sql.startsWith("UPDATE meta SET value = ?")
      )
        return stmt;
      return {
        get: stmt.get.bind(stmt),
        all: stmt.all.bind(stmt),
        run(...args: Parameters<typeof stmt.run>) {
          const result = stmt.run(...args);
          if (
            String(args[1]).startsWith("agent-post:") &&
            String(args[0]).includes('"phase":"confirmed"')
          )
            process.exit(crashExit);
          return result;
        },
      };
    },
    transaction<T>(work: () => T): T {
      const value = actual.transaction(work);
      if (armed && boundary === "claim" && claimed.get(itemId)?.answered === 1)
        process.exit(crashExit);
      return value;
    },
  };
  const config = {
    ...configFixture(),
    dataDir: dirname(path),
    hooks: { enabled: true },
  };
  const chat = new FakeChatPort(config.slack.teamId);
  if (boundary !== "confirmed journal")
    chat.postText = () => {
      if (boundary === "sending" && claimed.get(itemId)?.answered === 1)
        process.exit(crashExit);
      throw new Error("Crash boundary was missed before the chat write");
    };
  const ctx = createCoreContext({
    db,
    config,
    chat,
    people: createPeopleDirectory(config.people),
    tracker: nullTracker,
    doorbell: {
      configured: () => false,
      ring: () => Promise.resolve({ kind: "sent", status: 202 }),
    },
    now: () => 1_700_000_000_000,
    log: { info() {}, warn() {}, error() {} },
  });
  armed = true;
  if (kind === "stop") {
    const person = config.people[0]!;
    await createStop(ctx, createHostReply(ctx))(
      { person, hostInstanceId: "hst_a" },
      { ...crashBinding, text: crashAnswer },
    );
  } else {
    const bell = config.doorbells[0]!;
    const delivery = createT3Delivery(ctx, bell, crashSource);
    const event = (
      sequence: number,
      type: string,
      payload: Record<string, unknown>,
    ) =>
      delivery.accept({
        kind: "event",
        sequence,
        event: {
          type,
          threadId: bell.frontThreadId,
          at: ctx.deps.now(),
          payload,
        },
      });
    event(1, "turn-item.updated", {
      id: "assistant-item",
      type: "assistant_message",
      runId: "crash-run",
      status: "completed",
      streaming: false,
      text: crashAnswer,
    });
    event(2, "run.updated", { id: "crash-run", status: "completed" });
    await delivery.postPending();
  }
  actual.close();
  throw new Error("Crash boundary was not reached");
}
