import { expect, setDefaultTimeout, test } from "bun:test";
import { ASK_ACTION_PREFIX } from "../../src/contract/chat.ts";
import { SECRET_REMOVED_TEXT } from "../../src/contract/errors.ts";
import { LIMITS } from "../../src/contract/mcp.ts";
import { createHubCore } from "../../src/core/index.ts";
import { channel } from "./base-fixture.ts";
import { slackA, slackB } from "./fakes.ts";
import {
  a,
  closeDb,
  onFixtureCleanup,
  openDb,
  p1,
  p2,
  value,
} from "./fixture.ts";
import { click, heldFixture, prompt } from "./hold-fixture.ts";

setDefaultTimeout(30_000);
const day = 24 * 60 * 60 * 1_000;
const unavailable = {
  ephemeralText: "This message approval is no longer available.",
};

test("non-owner chat message is stored but invisible until approval", async () => {
  const f = await heldFixture();
  await f.incoming("root", "private fixture", ["fixture.txt"]);
  expect(f.read(f.sessionId).items).toEqual([]);
  expect(f.rows("inbox_items", "text,delivered_at")).toEqual([
    { text: "private fixture\n[file] fixture.txt", delivered_at: null },
  ]);
  expect(f.rows("message_holds", "state,version")).toEqual([
    { state: "held", version: 1 },
  ]);
});

test("only the chosen message is released and it grants no permit", async () => {
  const f = await heldFixture();
  await f.incoming("root");
  await f.incoming("second");
  expect(f.chat.holdDms).toHaveLength(2);
  const first = prompt(f),
    second = prompt(f, 1);
  const waiting = f.wait(f.sessionId);
  await click(f, first);
  expect(value(await waiting)).toMatchObject({
    status: "ready",
    mode: "reply_only",
    items: [{ text: "root", trust: "not_your_owner" }],
  });
  expect(f.read(f.sessionId).items.map(({ text }) => text)).toEqual(["root"]);
  expect(f.rows("permits")).toEqual([]);
  expect(f.chat.holdEdits).toMatchObject([
    {
      ref: first.ref,
      card: { state: { kind: "approved", by: a.displayName } },
    },
  ]);
  await click(f, second, "deny");
  expect(await click(f, second)).toEqual(unavailable);
  expect(f.rows("message_holds ORDER BY created_at, rowid", "state")).toEqual([
    { state: "approved" },
    { state: "denied" },
  ]);
  expect(f.read(f.sessionId).items.map(({ text }) => text)).toEqual(["root"]);
});

test("an approval after the targeted session ended reaches the next session", async () => {
  const f = await heldFixture();
  await f.incoming();
  const held = prompt(f);
  expect(f.col("inbox_items", "target_session_id")).toEqual([f.sessionId]);
  f.advance(LIMITS.liveSessionMs + 1);
  const next = f.bind(a, "replacement").sessionId;
  await click(f, held);
  expect(f.read(next).items).toMatchObject([{ text: "root" }]);
});

test("the preview is redacted, bounded, and sent only to the recipient owner", async () => {
  const f = await heldFixture();
  const secretShape = "xoxb-" + "fixture".repeat(3);
  await f.incoming("root", secretShape);
  await f.incoming("preview", "private-preview " + "x".repeat(250));
  expect(f.chat.holdDms).toHaveLength(2);
  expect(prompt(f)).toMatchObject({
    userId: slackA,
    card: { preview: SECRET_REMOVED_TEXT },
  });
  const { userId, card } = prompt(f, 1);
  expect(userId).toBe(slackA);
  expect(card).toMatchObject({ sender: "Fixture Beta", channelId: channel });
  expect(card.preview).toContain("private-preview");
  expect(card.preview).not.toContain(secretShape);
  expect(card.preview.length).toBeLessThanOrEqual(200);
  expect(JSON.stringify(f.chat.writes)).not.toContain("private-preview");
});

test("a card without buttons sends a plain owner DM and stays unreadable", async () => {
  const f = await heldFixture();
  f.chat.refuseHoldCard = true;
  await f.incoming();
  expect(f.chat.holdFallbacks).toEqual([slackA]);
  expect(f.chat.holdDms).toEqual([]);
  expect(f.read(f.sessionId).items).toEqual([]);
  expect(f.rows("message_holds", "state,prompt_state")).toEqual([
    { state: "held", prompt_state: "failed" },
  ]);
});

test("invalid decisions cannot release a snapshot or expose it through logs", async () => {
  const f = await heldFixture();
  await f.incoming("root", "private-first");
  await f.incoming("second", "private-second");
  const first = prompt(f),
    second = prompt(f, 1);
  for (const patch of [
    { slackUserId: slackB },
    { workspaceId: "TOTHER" },
    { workspaceId: "" },
    { value: second.token },
    { value: "unrecognized" },
    { message: { ...first.ref, channelId: "another-dm" } },
    { message: { ...first.ref, chatMessageId: second.ref.chatMessageId } },
  ]) {
    expect(await click(f, first, "approve", patch)).toEqual(unavailable);
  }
  await click(f, first, "approve", { actionId: ASK_ACTION_PREFIX + "approve" });
  expect(f.read(f.sessionId).items).toEqual([]);
  expect(f.logged).toContainEqual([
    "message_hold_refused",
    expect.objectContaining({ userId: slackB }),
  ]);
  expect(JSON.stringify(f.logged)).not.toContain("private-");
  expect(JSON.stringify(f.logged)).not.toContain(first.token);
  expect(f.rows("answer_attempts")).toEqual([]);
  expect(f.col("message_holds ORDER BY rowid", "state")).toEqual([
    "held",
    "held",
  ]);
  expect(first.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(first.token).not.toBe(second.token);
  expect(JSON.stringify(f.rows("message_holds"))).not.toContain(first.token);

  const results = await Promise.all([
    click(f, first),
    click(f, first, "deny"),
    click(f, first),
  ]);
  expect(
    results.filter((r) => r.ephemeralText === unavailable.ephemeralText),
  ).toHaveLength(2);
  expect(f.read(f.sessionId).items.map(({ text }) => text)).toEqual([
    "private-first",
  ]);
  expect(f.col("message_holds ORDER BY rowid", "state")).toEqual([
    "approved",
    "held",
  ]);
  expect(f.chat.holdEdits).toHaveLength(1);
});

test("an expired hold remains invisible at the 24-hour boundary", async () => {
  const f = await heldFixture();
  await f.incoming();
  const held = prompt(f);
  f.advance(day);
  expect(await click(f, held)).toEqual(unavailable);
  expect(f.read(f.sessionId).items).toEqual([]);
  expect(f.col("message_holds", "state")).toEqual(["expired"]);
});

test("owner messages and own-agent messages keep flowing without a hold", async () => {
  const f = await heldFixture();
  await f.emit("root");
  const owner = f.read(f.sessionId);
  expect(owner).toMatchObject({
    mode: "normal",
    items: [{ text: "root", trust: "owner" }],
  });
  expect(f.rings).toHaveLength(1);
  f.ack(
    f.sessionId,
    owner.items.map(({ itemId }) => itemId),
  );
  const sent = value(
    await f.core.send(f.owner, {
      sessionId: f.sessionId,
      projectId: p1,
      toPersonId: a.personId,
      text: "own agent",
    }),
  );
  expect(f.read(f.sessionId).items).toMatchObject([
    { itemId: sent.itemId, trust: "agent" },
  ]);
  expect(f.chat.holdDms).toEqual([]);
});

test("a hold insert fault rolls back routing before any notification", async () => {
  const f = await heldFixture();
  if (f.sql("SELECT 1 FROM sqlite_schema WHERE name = 'message_holds'").length)
    f.db.exec(`CREATE TRIGGER hold_fault BEFORE INSERT ON message_holds
      BEGIN SELECT RAISE(ABORT, 'hold insert fault'); END`);
  await expect(f.incoming()).rejects.toThrow("hold insert fault");
  expect(f.rows("inbox_items")).toEqual([]);
  expect(f.rows("thread_messages")).toEqual([]);
  expect(f.rings).toEqual([]);
  expect(f.chat.holdDms).toEqual([]);
});

test("restart recovers a pending prompt with a fresh token", async () => {
  const f = await heldFixture();
  await f.incoming();
  const old = prompt(f);
  f.db.exec("UPDATE message_holds SET prompt_state = 'pending'");
  closeDb(f.db);
  const db = openDb(f.path);
  const core = createHubCore({ ...f.deps, db });
  onFixtureCleanup(() => core.close());
  await core.start();
  const again = prompt(f, 1);
  expect(again.token).not.toBe(old.token);
  expect(await click(f, old)).toEqual(unavailable);
  await click(f, again);
  expect(
    value(core.inbox(f.owner, { sessionId: f.sessionId })).items,
  ).toMatchObject([{ text: "root" }]);
});

test("editing a pending hold replaces its snapshot and invalidates its card", async () => {
  const f = await heldFixture();
  await f.incoming("root", "first version");
  const old = prompt(f);
  await f.change("edited", "second version");
  expect(await click(f, old)).toEqual(unavailable);
  expect(f.chat.holdEdits).toMatchObject([
    { ref: old.ref, card: { state: { kind: "superseded" } } },
  ]);
  const replacement = prompt(f, 1);
  expect(replacement.card.preview).toBe("second version");
  expect(replacement.token).not.toBe(old.token);
  expect(f.read(f.sessionId).items).toEqual([]);
  await click(f, replacement);
  expect(f.read(f.sessionId).items).toMatchObject([{ text: "second version" }]);
  expect(f.col("message_holds ORDER BY version", "snapshot_text")).toEqual([
    "first version",
    "second version",
  ]);
});

test.each([false, true])(
  "approved context uses the latest approved snapshot (approve edit %s)",
  async (approveEdit) => {
    const f = await heldFixture();
    await f.emit("root");
    const original = f.read(f.sessionId).items;
    f.ack(
      f.sessionId,
      original.map(({ itemId }) => itemId),
    );
    const laterTimestamp = "2000000000.000000";
    await f.incoming(laterTimestamp, "first version");
    await click(f, prompt(f));
    await f.change("edited", "second version", laterTimestamp);
    if (approveEdit) await click(f, prompt(f, 1));
    await f.follow("owner follow-up");
    const follow = f
      .read(f.sessionId)
      .items.find((item) => item.text === "owner follow-up");
    expect(follow?.threadContext?.entries).toMatchObject([
      {
        text: approveEdit ? "second version" : "first version",
        notYourOwner: true,
      },
    ]);
  },
);

test("each approved edit gets a fresh receipt after the previous revision was acknowledged", async () => {
  const f = await heldFixture();
  await f.incoming("root", "initial text");
  await click(f, prompt(f));
  const initial = f.read(f.sessionId).items[0]!;
  f.ack(f.sessionId, [initial.itemId]);

  for (const [index, text] of ["first edit", "second edit"].entries()) {
    await f.change("edited", text);
    expect(f.read(f.sessionId).items).toEqual([]);
    const waiting = f.wait(f.sessionId);
    await click(f, prompt(f, index + 1));
    const revised = value(await waiting).items[0];
    expect(revised).toMatchObject({
      text,
      trust: "not_your_owner",
      redelivered: false,
    });
    if (!revised) throw new Error("Expected the approved edit");
    expect(revised.itemId).not.toBe(initial.itemId);
    expect(f.ack(f.sessionId, [initial.itemId]).items).toMatchObject([
      { itemId: revised.itemId, text },
    ]);
    f.ack(f.sessionId, [revised.itemId]);
  }
  expect(new Set(f.col("message_holds", "item_id")).size).toBe(3);
});

test("a held item never blocks binding and returns to its project on approval", async () => {
  const f = await heldFixture(),
    { sessionId } = f;
  await f.incoming();
  const bind = f.core.hello(f.owner, {
    sessionId,
    host: "claude",
    projectId: p2,
  });
  expect(bind).toMatchObject({ ok: true, value: { unread: 0 } });
  await click(f, prompt(f));
  expect(f.read(sessionId).items).toEqual([]);
  f.expectItems(f.unbound({ projectId: p1 }).sessionId, [{ text: "root" }]);
});

test("Slack delete withdraws the hold and invalidates its card", async () => {
  const f = await heldFixture();
  await f.incoming();
  const old = prompt(f);
  await f.change("deleted");
  expect(f.chat.holdEdits).toMatchObject([
    { ref: old.ref, card: { state: { kind: "withdrawn" } } },
  ]);
  expect(await click(f, old)).toEqual(unavailable);
  expect(f.col("message_holds", "state")).toEqual(["withdrawn"]);
  expect(f.read(f.sessionId).items).toEqual([]);
});
