import { expect, setDefaultTimeout, test } from "bun:test";
import { day, setupHistory } from "./history-store.ts";
import { blockSchema } from "./lib.ts";

setDefaultTimeout(30000);

const note = {
  level: "device",
  scope: "alpha",
  text: "secret marker",
  tags: ["fact"],
};

test("reflog freezes both event streams across new and backdated writes without gaps or repeats", async () => {
  const { call, setTime, writes } = setupHistory({ withProject: true });
  const a = await call("memory.add", note);
  setTime(day(2));
  const b = await call("memory.add", {
    ...note,
    level: "project",
    text: "another",
  });
  setTime(day(3));
  await call("memory.add", { id: a.id, text: "revised", expectRevision: 1 });
  const first = await call("memory.reflog", { limit: 1 });
  expect(first).toMatchObject({
    truncated: true,
    entries: [
      {
        id: a.id,
        revision: 2,
        at: day(3),
        actor: { kind: "agent", id: "agent-one" },
        kind: "revised",
      },
    ],
  });
  expect(
    blockSchema("memory", "reflog.output.json")(structuredClone(first)),
  ).toEqual([]);
  setTime(day(4));
  await call("memory.add", { ...note, text: "newer" });
  setTime(day(1));
  await call("memory.add", { ...note, level: "project", text: "backdated" });
  const before = writes();
  const second = await call("memory.reflog", { cursor: first.next, limit: 1 });
  expect(second).toMatchObject({
    truncated: true,
    entries: [{ id: b.id, revision: 1, kind: "added" }],
  });
  expect(await call("memory.reflog", { cursor: second.next })).toMatchObject({
    truncated: false,
    entries: [{ id: a.id, revision: 1, kind: "added" }],
  });
  await expect(
    call("memory.reflog", { cursor: first.next, scope: "beta" }),
  ).rejects.toThrow();
  expect(writes()).toBe(before);
});

test("scoped reflog hides other scopes and forgotten text through restore and move", async () => {
  const { call, writes } = setupHistory({ withProject: true });
  const { id } = await call("memory.add", note);
  await call("memory.add", { ...note, scope: "beta", text: "hidden" });
  const approval = { by: "agent", reason: "remove" };
  await call("memory.forget", { id, expectRevision: 1, approval });
  const read = () => call("memory.reflog", { scope: "alpha", level: "device" });
  const forgotten = await read();
  expect(JSON.stringify(forgotten)).not.toContain(note.text);
  expect(forgotten).toMatchObject({
    entries: [
      { id, kind: "forgotten" },
      { id, kind: "added" },
    ],
  });
  await call("memory.forget", { id, expectRevision: 2, approval, undo: true });
  const { to } = await call("memory.move", {
    id,
    to: "project",
    expectRevision: 3,
  });
  const before = writes();
  expect(await read()).toMatchObject({
    entries: [
      { id, kind: "moved" },
      { id, kind: "restored" },
      { id, kind: "forgotten" },
      { id, kind: "added" },
    ],
  });
  expect(await call("memory.reflog", { level: "project" })).toMatchObject({
    entries: [{ id: to, kind: "moved" }],
  });
  expect(writes()).toBe(before);
});

test("reflog identifies the replacing note and reports compaction without writing", async () => {
  const { call, setCompacted, writes } = setupHistory();
  const { id } = await call("memory.add", note);
  const next = await call("memory.add", {
    ...note,
    text: "replacement",
    replaces: [id],
    reason: "update",
  });
  const before = writes();
  expect(await call("memory.reflog")).toMatchObject({
    entries: [
      { id: next.id, kind: "replaced" },
      { id, kind: "added" },
    ],
  });
  setCompacted(true);
  expect(await call("memory.reflog")).toEqual({
    entries: [],
    truncated: false,
    compacted: true,
  });
  expect(writes()).toBe(before);
});
