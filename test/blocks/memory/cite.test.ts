import { expect, test } from "bun:test";
import { loadEntry, memoryState, ownerApproval } from "./lib.ts";

function fixture(
  state = memoryState(undefined, {
    caller: "human",
    defaultScope: "my-project",
  }),
) {
  const entry = loadEntry("memory");
  return (op: string, input: object) =>
    Promise.resolve(
      entry["memory." + op]!({ input, services: { state, levels: state } }),
    );
}

test("scoped quotes resolve only the current scope and never replace stored ids", async () => {
  const call = fixture();
  const id = "device/note-1";
  const cite = "my-project/note-1";
  const level = "device";
  await call("add", { level, scope: "my-project", text: "falcon" });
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
  const scope = "my-project";
  const level = "device";
  await call("add", { level, scope, text: "first" });
  const cite = "my-project/note-1";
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

test("pending scope search quotes the stored scope", async () => {
  const call = fixture();
  await call("add", { level: "device", scope: "my-project", text: "old" });
  await call("add", {
    id: "note-1",
    expectRevision: 1,
    scope: "forge",
    tags: ["rule"],
    text: "falcon",
  });
  expect(
    await call("search", { query: "falcon", scope: "forge" }),
  ).toMatchObject({ hits: [{ scope: "forge", cite: "my-project/note-1" }] });
}, 10000);

test("completed add replays before resolving stale links but new intents check them", async () => {
  const state = memoryState(undefined, { caller: "human" });
  const call = fixture(state);
  await call("add", { level: "device", scope: "my-project", text: "first" });
  const input = {
    level: "device",
    text: "second",
    links: ["my-project/note-1"],
  };
  const saved = await call("add", input);
  const prior = state.get("note/000000002");
  await call("add", {
    id: "note-1",
    scope: "forge",
    expectRevision: 1,
    text: "first",
  });
  await expect(call("add", input)).rejects.toThrow("forge/note-1");
  Object.assign(state, { keyed: true, prior: () => prior });
  expect(await call("add", input)).toEqual(saved);
}, 10000);

test("a stale second quote leaves the first proposal pending", async () => {
  const call = fixture();
  for (const text of ["first", "second"])
    await call("add", {
      level: "device",
      scope: "my-project",
      tags: ["rule"],
      text,
    });
  await expect(
    call("withdraw", {
      items: [
        { id: "note-1", revision: 1 },
        { id: "forge/note-2", revision: 1 },
      ],
      reason: "duplicate",
    }),
  ).rejects.toThrow("my-project/note-2");
  expect(await call("show", { id: "note-1" })).toMatchObject({
    note: { status: "proposed", revision: 1 },
  });
}, 10000);

test("hosted memory accepts only stable ids and bare note numbers", async () => {
  const { hostedMemory } = await import("../../../src/blocks/memory/hosted.ts");
  expect(
    hostedMemory.tools.find((tool) => tool.name === "memory_show")?.inputSchema,
  ).toMatchObject({
    properties: {
      id: {
        maxLength: 40,
        pattern: "^(?:(?:device|project/[0-9a-f]{16})/)?note-[0-9]{1,9}$",
      },
    },
  });
}, 10000);
