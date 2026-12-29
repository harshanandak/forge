import { expect, test } from "bun:test";
import { memoryProblem } from "../../../src/assembly/memory-secrets.ts";
import { loadEntry, memoryState } from "./lib.ts";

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

test("a waiting note moved from another level counts as new", async () => {
  const state = memoryState();
  state.put(
    key(1),
    { ...base, status: "proposed", from: "project/0123456789abcdef/note-1" },
    { expectRevision: 0 },
  );
  expect(
    await loadEntry("memory")["memory.convert"]!({
      input: { preview: true },
      services: { state, levels: state },
    }),
  ).toMatchObject({ counts: { new: 1, alreadyConverted: 0 } });
}, 5000);

test("flagged rules appear by ID only and invalidate confirmation when changed", async () => {
  const state = memoryState();
  const token = ["gh", "p_", "A".repeat(36)].join("");
  const rule = { ...base, tags: ["rule"], validTo: "2099-01-01T00:00:00Z" };
  state.put(key(1), rule, { expectRevision: 0 });
  state.put(key(2), { ...rule, text: token }, { expectRevision: 0 });
  state.put(
    key(3),
    { ...rule, text: "history-only", previous: [{ text: token, revision: 1 }] },
    { expectRevision: 0 },
  );
  state.put(
    key(4),
    { ...rule, text: "proposal-only", proposal: { ...proposal, text: token } },
    { expectRevision: 0 },
  );
  const prompts: string[] = [];
  const levels = {
    ...state,
    memoryProblem,
    confirmRule: (ask: string) => {
      prompts.push(ask);
      state.put(key(2), rule, { expectRevision: 1 });
      return Promise.resolve(true);
    },
    snapshot: () => {
      throw new Error("unexpected snapshot");
    },
    seal: () => {
      throw new Error("unexpected seal");
    },
  };
  await expect(
    loadEntry("memory")["memory.convert"]!({
      input: { confirmRules: true },
      services: { state, levels },
    }),
  ).rejects.toThrow("Rules changed");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(
    'device/note-1 "general" "first" tags=["rule"] expires="2099-01-01T00:00:00Z"',
  );
  expect(prompts[0]).toContain(
    "Rules that will stop loading\n1. device/note-2 (possible secret)\n",
  );
  expect(JSON.stringify(prompts)).not.toContain(token);
  expect(prompts[0]).toContain(
    "2. device/note-3 (possible secret)\n3. device/note-4 (possible secret)\n",
  );
  expect(prompts[0]).not.toMatch(/history-only|proposal-only/);
  expect(state.get(key(1))?.revision).toBe(1);
}, 5000);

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

const future = "2099-01-01T00:00:00Z";
const past = "2020-01-01T00:00:00Z";
async function splitEdit(
  validTo: string,
  edit: typeof proposal & { validTo?: string | null },
) {
  const state = memoryState();
  state.put(
    key(1),
    { ...base, validTo, proposal: edit },
    { expectRevision: 0 },
  );
  state.put("meta/note-counter", { last: 1 }, { expectRevision: 0 });
  await loadEntry("memory")["memory.convert"]!({
    input: {},
    services: {
      state,
      levels: { ...state, snapshot: () => ({ path: "fixture" }) },
    },
  });
  return state;
}

test("split edits inherit expiry unless explicitly cleared", async () => {
  const inherited = await splitEdit(future, proposal);
  expect(inherited.get(key(2))?.value).toMatchObject({ validTo: future });
  const cleared = await splitEdit(future, { ...proposal, validTo: null });
  expect(cleared.get(key(2))!.value).not.toHaveProperty("validTo");
}, 5000);

test("live edits split without reviving expired originals", async () => {
  for (const validTo of [future, null]) {
    const state = await splitEdit(past, { ...proposal, validTo });
    expect(state.get(key(2))?.value).toMatchObject({
      text: "pending",
      status: "proposed",
    });
    expect(state.get(key(1))?.value).toMatchObject({ ...base, validTo: past });
    expect(state.get(key(1))?.value).not.toHaveProperty("proposal");
  }
  expect((await splitEdit(past, proposal)).get(key(2))).toBeUndefined();
}, 5000);
