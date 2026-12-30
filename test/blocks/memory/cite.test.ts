import { expect, test } from "bun:test";
import { loadEntry, memoryState, ownerApproval } from "./lib.ts";

function fixture() {
  const state = memoryState(undefined, {
    caller: "human",
    defaultScope: "sidenote",
  });
  const entry = loadEntry("memory");
  return (op: string, input: object) =>
    Promise.resolve(
      entry["memory." + op]!({ input, services: { state, levels: state } }),
    );
}

test("scoped quotes resolve only the current scope and never replace stored ids", async () => {
  const call = fixture();
  const id = "device/note-1";
  const cite = "sidenote/note-1";
  const level = "device";
  await call("add", { level, scope: "sidenote", text: "falcon" });
  for (const ref of [id, cite, "note-1"])
    expect(await call("show", { id: ref })).toMatchObject({
      note: { id, cite },
    });
  expect(await call("list", { level })).toMatchObject({
    notes: [{ id, cite }],
  });
  expect(await call("search", { query: "falcon" })).toMatchObject({
    hits: [{ id, cite }],
  });
  const bundle = (await call("export", { level })) as { notes: object[] };
  expect(Object.keys(bundle).sort()).toEqual([
    "count",
    "format",
    "level",
    "notes",
    "truncated",
  ]);
  expect(Object.keys(bundle.notes[0]!).sort()).toEqual([
    "history",
    "id",
    "links",
    "revision",
    "scope",
    "tags",
    "text",
  ]);
  const restored = fixture();
  expect(
    await restored("restore", { ...bundle, approval: ownerApproval }),
  ).toMatchObject({
    added: 1,
    conflicts: [],
  });
  expect(await restored("show", { id })).toMatchObject({ note: { id, cite } });
  expect(JSON.stringify(await call("attach", { ids: [cite] }))).toContain(cite);
  await call("add", {
    id: cite,
    expectRevision: 1,
    text: "falcon",
    scope: "forge",
  });
  for (const op of ["show", "forget", "move", "diff", "propose-forget"])
    await expect(call(op, { id: cite })).rejects.toThrow("forge/note-1");
  expect(await call("show", { id })).toMatchObject({
    note: { id, cite: "forge/note-1" },
  });
}, 10000);

test("unsafe and unscoped quotes retain device ids", async () => {
  const call = fixture();
  for (const [i, scope] of [
    null,
    "general",
    "project",
    "device",
    "a b",
    "a/b",
    "0123456789abcdef",
  ].entries()) {
    const id = "device/note-" + (i + 1);
    await call("add", { level: "device", scope, text: "sample " + i });
    expect(await call("show", { id })).toMatchObject({
      note: { id, cite: id },
    });
  }
}, 10000);

test("links and replacements persist canonical ids after quoted input", async () => {
  const call = fixture();
  const scope = "sidenote";
  const level = "device";
  await call("add", { level, scope, text: "first" });
  const cite = "sidenote/note-1";
  await expect(
    call("add", { level, scope, text: "second", links: ["forge/note-1"] }),
  ).rejects.toThrow(cite);
  expect(
    await call("add", {
      level,
      scope,
      text: "second",
      links: [cite],
      replaces: [cite],
    }),
  ).toMatchObject({
    note: {
      id: "device/note-2",
      links: ["device/note-1"],
      replaces: ["device/note-1"],
    },
  });
}, 10000);
