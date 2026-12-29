import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import {
  done,
  fixtureRuleStamp,
  openHarness,
  ownerApproval,
  loadEntry,
  memoryState,
} from "./lib.ts";

setDefaultTimeout(30_000);

test("SQLite ages unchecked notes on days 90 and 180, preserves confirmed rules and resets only the checked revision", async () => {
  const h = await openHarness(["memory"]);
  const state = new LocalState(join(h.deviceRoot, "records.sqlite"));
  try {
    const store = (await state.open(true))!;
    const now = Date.now();
    const namespace = "forge/memory";
    const actor = { kind: "human" as const, id: "fixture" };
    const key = (n: number) => "note/" + String(n).padStart(9, "0");
    const id = (n: number) => "device/note-" + n;
    for (const [i, days] of [89, 90, 179, 180, 365, 365].entries()) {
      const tags = i >= 4 ? ["rule"] : [];
      const changedAt = new Date(now - days * 86_400_000).toISOString();
      const base = { text: "quartz sample" + (i + 1), tags, scope: "general" };
      store.put(
        namespace,
        key(i + 1),
        {
          ...base,
          changedAt,
          createdAt: changedAt,
          links: [],
          previous: [],
          ...(i === 4
            ? { ruleStamp: fixtureRuleStamp(base) }
            : i === 5
              ? { status: "proposed" }
              : {}),
        },
        actor,
        { expectRevision: 0 },
      );
    }
    const call = async (op: string, input: object) =>
      done(await h.call(op, input, { caller: "agent" }));
    const show = async (n: number) =>
      ((await call("memory.show", { id: id(n) })) as { note: object }).note;
    const search = async (includeArchived = false) =>
      (
        (await call("memory.search", {
          query: "quartz",
          includeArchived,
          level: "device",
        })) as { hits: { id: string; age?: string }[] }
      ).hits;
    const verify = async (n: number) =>
      call("memory.add", { id: id(n), verify: true, expectRevision: 1 });
    const before = store.get(namespace, key(4))!;
    expect(await show(1)).not.toHaveProperty("age");
    expect(await show(2)).toHaveProperty("age", "stale");
    expect(await show(3)).toHaveProperty("age", "stale");
    expect(await show(4)).toHaveProperty("age", "archived");
    expect(await show(5)).not.toHaveProperty("age");
    expect(
      (await search())
        .filter((hit) => [id(1), id(2), id(3), id(4)].includes(hit.id))
        .map((hit) => hit.id),
    ).toEqual([id(1), id(2), id(3)]);
    expect((await search(true)).find((hit) => hit.id === id(4))?.age).toBe(
      "archived",
    );
    const listed = (await call("memory.list", { level: "device" })) as {
      notes: { id: string; age?: string }[];
    };
    expect(listed.notes.find((note) => note.id === id(2))?.age).toBe("stale");
    expect(listed.notes.some((note) => note.id === id(4))).toBe(false);
    expect(await call("memory.rules", { notes: true })).toMatchObject({
      receipt: { selected: [{ id: id(5) }] },
    });
    await verify(5);
    expect(await call("memory.rules", { notes: true })).toMatchObject({
      receipt: { selected: [{ id: id(5) }] },
    });
    await verify(6);
    expect(await show(6)).toHaveProperty("status", "proposed");
    expect(await verify(4)).toEqual({ status: "verified", id: id(4) });
    expect(store.get(namespace, key(4))).toEqual(before);
    expect(await show(4)).not.toHaveProperty("age");
    const ranked = (await search()).map((hit) => hit.id);
    expect(ranked).toContain(id(4));
    expect(ranked.indexOf(id(4))).toBeLessThan(ranked.indexOf(id(2)));
    const exported = (await call("memory.export", { level: "device" })) as {
      notes: { id: string; history: { last_verified_at?: number } }[];
    };
    expect(
      exported.notes.find((n) => n.id === id(4))?.history.last_verified_at,
    ).toBeGreaterThanOrEqual(now);
    expect(
      exported.notes.find((n) => n.id === id(2))?.history,
    ).not.toHaveProperty("last_verified_at");
    store.put(
      namespace,
      key(4),
      { ...(before.value as object), text: "quartz plain older edit" },
      actor,
      { expectRevision: 1 },
    );
    expect(await show(4)).toHaveProperty("age", "archived");
    await expect(verify(4)).rejects.toThrow(/REVISION_CONFLICT/);
    await verify(2);
    const moved = (await call("memory.move", {
      id: id(2),
      to: "project",
      expectRevision: 1,
    })) as { to: string };
    expect(await call("memory.show", { id: moved.to })).toMatchObject({
      note: { age: "stale" },
    });
    await verify(3);
    for (const undo of [false, true])
      done(
        await h.call("memory.forget", {
          id: id(3),
          undo,
          approval: ownerApproval,
        }),
      );
    expect(await show(3)).toHaveProperty("age", "stale");
  } finally {
    await state.close();
    await h.close();
  }
});

test("an injected clock expires a search page exactly when verification changes rank", async () => {
  const state = memoryState();
  const entry = loadEntry("memory");
  const day = 86_400_000;
  let time = Date.UTC(2030, 0, 1);
  const services = { state, levels: state, now: () => time };
  const call = async (op: string, input: object) =>
    await entry[op]!({ input, services });
  const id = "device/note-1";
  for (const text of ["cobalt one", "cobalt two"])
    await call("memory.add", { text, level: "device" });
  const check = { id, expectRevision: 1, verify: true };
  await expect(
    call("memory.add", { ...check, text: "tamper" }),
  ).rejects.toThrow();
  await call("memory.add", check);
  await call("memory.add", { ...check, id: "device/note-2" });
  time += 90 * day - 1;
  const page = (await call("memory.search", { query: "cobalt", limit: 1 })) as {
    next: string;
  };
  expect(page.next).toBeDefined();
  time++;
  await expect(
    call("memory.search", { query: "cobalt", cursor: page.next }),
  ).rejects.toThrow();
  expect(await call("memory.show", { id })).toMatchObject({
    note: { age: "stale" },
  });
  time += 90 * day;
  expect(await call("memory.show", { id })).toMatchObject({
    note: { age: "archived" },
  });
  await call("memory.add", check);
  expect(await call("memory.show", { id })).not.toHaveProperty("note.age");
});
