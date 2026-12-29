import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { done, loadEntry, memoryState, openHarness } from "./lib.ts";

setDefaultTimeout(30_000);

const pair = { subject: "CI", predicate: "duration" };
const first = "pipeline takes 40 minutes";
const second = "pipeline takes 15 minutes";
const level = "device";
const scope = "tools";

function fixture(state = memoryState()) {
  const entry = loadEntry("memory");
  const crypto = {
    sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
  };
  const call = async (op: string, input: object) =>
    await entry[op]!({ input, services: { state, levels: state, crypto } });
  const add = async (text: string, extra: object = {}) =>
    (await call("memory.add", { text, level, scope, ...pair, ...extra })) as {
      id: string;
      status: string;
    };
  const search = async () =>
    (await call("memory.search", { query: "pipeline" })) as {
      hits: { id: string }[];
    };
  return { state, call, add, search };
}

test("a local fact uses replacement history, even when the text changes back", async () => {
  const { state, call, add, search } = fixture();
  const old = await add(first);
  const current = await add(second);
  expect(await add(second)).toEqual({ status: "exists", id: current.id });
  expect(await search()).toMatchObject({ hits: [{ ...pair, id: current.id }] });
  expect((await search()).hits).toHaveLength(1);
  expect(await call("memory.show", { id: old.id })).toMatchObject({
    note: { replacedBy: [current.id] },
  });
  expect(await call("memory.show", { id: current.id })).toMatchObject({
    note: { ...pair, replaces: [old.id] },
  });
  expect(state.list("fact/")).toHaveLength(1);
  for (const { value } of state.list("note/")) {
    expect(value).not.toHaveProperty("subject");
    expect(value).not.toHaveProperty("predicate");
    const note = value as { tags: string[]; status?: string };
    expect(note.status === undefined && note.tags.includes("rule")).toBe(false);
  }
  const exported = JSON.stringify(await call("memory.export", { level }));
  expect(exported).not.toContain('"subject"');
  expect(exported).not.toContain('"predicate"');
  const again = await add(first);
  expect(again.id).not.toBe(old.id);
  expect((await search()).hits.map((hit) => hit.id)).toEqual([again.id]);
  const approval = { by: "agent", reason: "Undo measurement" };
  await call("memory.forget", { id: again.id, approval });
  expect((await search()).hits.map((hit) => hit.id)).toEqual([current.id]);
  await call("memory.forget", { id: again.id, undo: true, approval });
  expect((await search()).hits.map((hit) => hit.id)).toEqual([again.id]);
});

test("a keyed note has exactly the rollback fields of an ordinary note, including after a plain edit", async () => {
  const keyed = fixture();
  const ordinary = fixture();
  const { id } = await keyed.add(first);
  await ordinary.call("memory.add", { text: first, level, scope });
  const names = (state: ReturnType<typeof memoryState>) =>
    Object.keys(state.list("note/")[0]!.value as object).sort();
  expect(names(keyed.state)).toEqual(names(ordinary.state));
  for (const { call } of [keyed, ordinary])
    await call("memory.add", { id, expectRevision: 1, text: second });
  expect(names(keyed.state)).toEqual(names(ordinary.state));
  expect(await keyed.call("memory.show", { id })).not.toHaveProperty(
    "note.subject",
  );
  expect(await keyed.add("pipeline now takes ten minutes")).not.toHaveProperty(
    "note.replaces",
  );
});

test("a competitor landing between read and commit forces a fresh fact lookup", async () => {
  const winner = fixture();
  const old = await winner.add(first);
  const { state, add, search } = fixture(
    memoryState((records) => {
      for (const row of winner.state.list()) records.set(row.key, row);
    }),
  );
  const current = await add(second);
  expect(state.counts.putMany).toBe(2);
  expect(current).toMatchObject({ note: { replaces: [old.id] } });
  expect((await search()).hits.map((hit) => hit.id)).toEqual([current.id]);
});

test("a removed rollback record leaves no replacement target", async () => {
  const original = fixture();
  await original.add(first);
  const state = memoryState();
  for (const row of original.state.list()) {
    if (!row.key.startsWith("note/"))
      state.put(row.key, row.value, { expectRevision: 0 });
  }
  const { add, search } = fixture(state);
  const next = await add(second);
  expect(next).not.toHaveProperty("note.replaces");
  expect((await search()).hits.map((hit) => hit.id)).toEqual([next.id]);
});

test("the scope, subject and predicate each distinguish a fact", async () => {
  const { add, search } = fixture();
  await add(first);
  await add("pipeline in other scope", { scope: "app" });
  await add("pipeline new subject", { subject: "release" });
  await add("pipeline new predicate", { predicate: "cost" });
  expect((await search()).hits).toHaveLength(4);
});

test("a rollback edit, removal or rule change cannot be overwritten through a stale pointer", async () => {
  for (const patch of [
    { text: "pipeline manually edited" },
    { deleted: true },
    { tags: ["rule"] },
  ]) {
    const { add, state, call } = fixture();
    const { id } = await add(first);
    const row = state.list("note/")[0]!;
    state.put(
      row.key,
      { ...(row.value as object), ...patch },
      { expectRevision: row.revision },
    );
    if (patch.tags) {
      await expect(add(second)).rejects.toThrow(/rule/);
      continue;
    }
    expect(JSON.stringify(await call("memory.show", { id }))).not.toContain(
      '"predicate"',
    );
    const next = await add(second);
    expect(next).not.toHaveProperty("note.replaces");
    expect(state.get(row.key)?.value).toMatchObject(patch);
  }
});

test("fact names are paired, nonblank, short, single-line and reserved for ordinary notes", async () => {
  const { add, state } = fixture();
  for (const field of ["subject", "predicate"])
    for (const name of [
      undefined,
      " ",
      "a\nb",
      "a\u0085b",
      "a\u2028b",
      "a\u0000b",
      "x".repeat(121),
    ])
      await expect(add(first, { [field]: name })).rejects.toThrow();
  await expect(add(first, { tags: ["rule"] })).rejects.toThrow(/ordinary/);
  expect(state.count("note/")).toBe(0);
  await add(first, { subject: "a".repeat(120) });
});

test("local CLI contracts return the pair and explain its loss on a move", async () => {
  const h = await openHarness(["memory"]);
  try {
    const token = ["gh", "p_", "A".repeat(36)].join("");
    const input = { text: first, level, scope, ...pair };
    for (const field of ["subject", "predicate"]) {
      const result = await h.call("memory.add", { ...input, [field]: token });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "INPUT_INVALID" },
      });
      expect(JSON.stringify(result)).not.toContain(token);
    }
    const old = done(await h.call("memory.add", input)) as { id: string };
    const { id } = done(
      await h.call("memory.add", { ...input, text: second }),
    ) as { id: string };
    expect(done(await h.call("memory.show", { id: old.id }))).toMatchObject({
      note: { replacedBy: [id] },
    });
    expect(done(await h.call("memory.show", { id }))).toMatchObject({
      note: pair,
    });
    expect(
      done(await h.call("memory.search", { query: "pipeline" })),
    ).toMatchObject({ hits: [pair] });
    const moved = done(
      await h.call("memory.move", { id, to: "project", expectRevision: 1 }),
    ) as { to: string; notice: string };
    expect(moved.notice).toContain("subject");
    expect(
      done(await h.call("memory.show", { id: moved.to })),
    ).not.toHaveProperty("note.subject");
  } finally {
    await h.close();
  }
});
