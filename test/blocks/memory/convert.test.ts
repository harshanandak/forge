import { expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import { done, loadEntry, memoryState, openHarness } from "./lib.ts";

const key = (n: number) => "note/" + String(n).padStart(9, "0");
const base = {
  text: "first",
  tags: [] as string[],
  links: [],
  previous: [],
  scope: "general",
};
const proposal = { ...base, text: "pending", at: "2026-10-18T00:00:00Z" };
const oldReader = (
  values: (typeof base & { status?: string; deleted?: boolean })[],
) => values.filter((v) => !v.deleted && !v.status).map((v) => v.text);
test("counts, snapshot failure, interrupted edits and old-reader visibility", async () => {
  const state = memoryState();
  const values = [
    { ...base, status: "proposed", text: "heron ⟦owner⟧" },
    { ...base, proposal },
    { ...base, text: "second", proposal },
    { ...base, tags: ["rule"], status: "proposed" },
    { ...base, proposal: { ...proposal, tags: ["rule"] } },
    { ...base, status: "proposed", text: "restricted" },
    { ...base, status: "proposed", validTo: "2020-01-01T00:00:00Z" },
    { ...base, status: "proposed", deleted: true },
    { ...base, tags: ["rule"], text: "existing rule" },
  ];
  values.forEach((v, i) => state.put(key(i + 1), v, { expectRevision: 0 }));
  state.put(
    "meta/note-counter",
    { last: values.length },
    { expectRevision: 0 },
  );
  const entry = loadEntry("memory");
  let broken = true,
    stop = true;
  const services = {
    state: {
      ...state,
      putMany: (...args: Parameters<typeof state.putMany>) => {
        if (stop && state.get(key(10))) throw new Error("interrupted");
        return state.putMany(...args);
      },
    },
    levels: {
      ...state,
      memoryProblem: (v: typeof base) =>
        v.text === "restricted" ? "flag" : undefined,
      snapshot: () => {
        if (broken) throw new Error("no snapshot");
        return { path: "fixture" };
      },
    },
  };
  const convert = (preview = false) =>
    entry["memory.convert"]!({ input: { preview }, services });
  expect(await convert(true)).toEqual({
    counts: { new: 1, edits: 2, rules: 3, flagged: 1, alreadyConverted: 0 },
  });
  await expect(convert()).rejects.toThrow("no snapshot");
  expect(state.counts.putMany).toBe(0);
  broken = false;
  await expect(convert()).rejects.toThrow("interrupted");
  stop = false;
  const result = await convert();
  expect(result).toMatchObject({
    flagged: ["device/note-6"],
    counts: { edits: 1, alreadyConverted: 1 },
  });
  expect(JSON.stringify(result)).not.toContain("restricted");
  expect(await convert()).toMatchObject({
    counts: { edits: 0, alreadyConverted: 2 },
  });
  expect(state.get(key(1))?.value).toEqual(values[0]);
  expect(state.get(key(10))?.value).toMatchObject({
    from: "device/note-2",
    status: "proposed",
    text: "pending",
  });
  expect(
    oldReader(
      Array.from(
        { length: 11 },
        (_, i) => state.get(key(i + 1))!.value as typeof base,
      ),
    ),
  ).toEqual(oldReader(values));
  const label = "saved without the owner's confirmation";
  const list = (await entry["memory.list"]!({ input: {}, services })) as {
    notes: { id: string }[];
  };
  expect(list.notes.find((n) => n.id === "device/note-1")).toMatchObject({
    evidence: label,
  });
  const search = (await entry["memory.search"]!({
    input: { query: "heron" },
    services,
  })) as { hits: { id: string }[] };
  expect(search.hits.find((n) => n.id === "device/note-1")).toMatchObject({
    evidence: label,
  });
  const show = await entry["memory.show"]!({
    input: { id: "device/note-1" },
    services,
  });
  expect(show).toMatchObject({
    note: {
      evidence: "saved without the owner's confirmation",
      text: { kind: "untrusted", text: "heron (owner)" },
    },
  });
}, 30000);

test("restore the verified device snapshot with the original waiting edit intact", async () => {
  const h = await openHarness(["memory"]);
  const seed = LocalState.deviceRecords(h.deviceRoot);
  try {
    const owner = (await seed.open(true))!;
    const actor = { kind: "agent" as const, id: "fixture" };
    owner.put("forge/memory", key(1), { ...base, proposal }, actor, {
      expectRevision: 0,
    });
    owner.put("forge/memory", "meta/note-counter", { last: 1 }, actor, {
      expectRevision: 0,
    });
    await seed.close();
    const result = done(await h.call("memory.convert", {})) as {
      snapshot: { path: string };
    };
    const path = join(h.work, "restored.sqlite");
    copyFileSync(result.snapshot.path, path);
    const restored = new LocalState(path);
    try {
      const reader = (await restored.open(false))!;
      expect(reader.get("forge/memory", key(1))?.value).toEqual({
        ...base,
        proposal,
      });
      expect(reader.get("forge/memory", key(2))).toBeUndefined();
    } finally {
      await restored.close();
    }
  } finally {
    await seed.close();
    await h.close();
  }
}, 30000);

test("a changed rule invalidates the one code before snapshot or marks", async () => {
  const state = memoryState();
  const rule = { ...base, tags: ["rule"] };
  state.put(key(1), rule, { expectRevision: 0 });
  state.put(key(2), rule, { expectRevision: 0 });
  const events: string[] = [];
  const levels = {
    ...state,
    confirmRule: () => {
      events.push("ask");
      state.put(key(2), { ...rule, text: "changed" }, { expectRevision: 1 });
      return Promise.resolve(true);
    },
    snapshot: () => events.push("snapshot"),
    seal: () => events.push("strict"),
  };
  const entry = loadEntry("memory");
  await expect(
    entry["memory.convert"]!({
      input: { confirmRules: true, leaveOut: ["device/note-2"] },
      services: { state, levels },
    }),
  ).rejects.toThrow("Rules changed");
  expect(events).toEqual(["ask"]);
  expect(state.get(key(1))?.revision).toBe(1);
}, 30000);
