import { expect, setDefaultTimeout, test } from "bun:test";
import { LIMITS } from "../../src/contract/mcp.ts";
import { unknownUser } from "./base-fixture.ts";
import { a, p1, value } from "./fixture.ts";
import { heldFixture } from "./hold-fixture.ts";

setDefaultTimeout(30_000);
const text = "hidden text marker";
const filename = "hidden-file.txt";

test.each(["inbox", "wait", "hello", "hook", "wake"] as const)(
  "approval gates %s without leaking the held ID, text or filename",
  async (surface) => {
    const f = await heldFixture();
    await f.incoming("root", text, [filename]);
    const [itemId] = f.col("inbox_items", "item_id");
    expect(typeof itemId).toBe("string");
    const response = await {
      inbox: () => f.read(f.sessionId),
      wait: async () => value(await f.wait(f.sessionId, LIMITS.waitMinMs)),
      hello: () =>
        value(
          f.core.hello(f.owner, { host: "claude", sessionId: f.sessionId }),
        ),
      hook: () => f.bind(),
      wake: () => f.rings,
    }[surface]();
    const json = JSON.stringify(response);
    for (const marker of [itemId, text, filename])
      expect(json).not.toContain(String(marker));
    if (surface === "hello" || surface === "hook")
      expect(response).toMatchObject({ unread: 0, unreadFromOthers: 0 });
  },
);

test("held and context-only rows are omitted before the thread context count and limit", async () => {
  const f = await heldFixture();
  await f.emit("root");
  f.ack(
    f.sessionId,
    f.read(f.sessionId).items.map(({ itemId }) => itemId),
  );
  await f.incoming("2000000000.000000", text, [filename]);
  await f.follow("outsider", { slackUserId: unknownUser, mentionsBot: false });
  for (let i = 0; i <= LIMITS.contextMessages; i++)
    await f.follow("outside-" + i, {
      slackUserId: unknownUser,
      mentionsBot: false,
    });
  await f.follow("owner next");
  const { items } = value(
    f.core.inbox(f.owner, { sessionId: f.sessionId, limit: 1 }),
  );
  expect(items).toMatchObject([
    { text: "owner next", threadContext: { entries: [] } },
  ]);
  expect(items).toHaveLength(1);
  expect(items[0]?.threadContext?.omitted).toBeUndefined();
  expect(JSON.stringify(items)).not.toContain(text);
  expect(JSON.stringify(items)).not.toContain(filename);
});

test("a held item is indistinguishable from an unknown item to both ack and ask", async () => {
  const f = await heldFixture();
  await f.incoming("root", text, [filename]);
  const [raw] = f.col("inbox_items", "item_id");
  expect(typeof raw).toBe("string");
  const itemId = String(raw);
  const access = async (id: string) => [
    f.core.inbox(f.owner, { sessionId: f.sessionId, ackItemIds: [id] }),
    await f.core.ask(f.owner, {
      sessionId: f.sessionId,
      projectId: p1,
      kind: "work_request",
      requestedAction: "work",
      question: "May I inspect it?",
      inboxItemId: id,
    }),
  ];
  const held = await access(itemId);
  expect(held).toEqual(await access("itm_unknown"));
  expect(held).toMatchObject([
    { ok: false, error: { code: "ACK_INVALID" } },
    { ok: false, error: { code: "WORK_REQUEST_SOURCE_INVALID" } },
  ]);
  expect(JSON.stringify(held)).not.toContain(text);
  expect(f.read(f.sessionId, a).items).toEqual([]);
});
