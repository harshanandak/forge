import { expect, setDefaultTimeout, test } from "bun:test";
import { memoryProblem } from "../../../src/assembly/memory-secrets.ts";
import { blockSchema, loadEntry, memoryState, ownerApproval } from "./lib.ts";

setDefaultTimeout(30_000);

const at = "2026-01-01T00:00:00Z";
const history = {
  createdAt: at,
  changedAt: at,
  textAt: at,
  versions: [{ revision: 1, at }],
  last_verified_at: Date.parse(at),
};
const note = {
  id: "device/note-1",
  text: {
    kind: "untrusted",
    source: "memory:device/note-1",
    text: "archival text",
  },
  tags: ["rule"],
  links: [],
  history,
};
function setup() {
  const entry = loadEntry("memory");
  const state = memoryState();
  const services = { state, levels: Object.assign(state, { memoryProblem }) };
  const call = async (op: string, input: object) =>
    await entry[op]!({ input, services });
  const restore = (item: object) =>
    call("memory.restore", {
      format: "forge.memory.export/2",
      level: "device",
      notes: [item],
      approval: ownerApproval,
    });
  return { state, call, restore };
}

test("import permission and exported verification never establish local authority", async () => {
  const { state, call, restore } = setup();
  expect(await restore(note)).toMatchObject({ added: 1 });
  const stored = state.get("note/000000001")?.value;
  expect(stored).toMatchObject({
    createdAt: at,
    changedAt: at,
    textAt: at,
    tags: [],
    restored: { sourceId: note.id },
  });
  for (const key of ["ruleStamp", "approval", "versionApproval"])
    expect(stored).not.toHaveProperty(key);
  expect(state.count("verified/")).toBe(0);
  expect(await call("memory.show", { id: note.id })).toMatchObject({
    note: { trust: "unreviewed", text: note.text },
  });
  expect(await call("memory.rules", { notes: true })).toMatchObject({
    receipt: { selected: [] },
  });
  const writes = state.counts.putMany;
  expect(await restore(note)).toMatchObject({ added: 0, skipped: 1 });
  expect(
    await restore({ ...note, text: { ...note.text, text: "other" } }),
  ).toMatchObject({ added: 0, conflicts: [note.id] });
  expect(state.counts.putMany).toBe(writes);
});

test("export carries revision dates and local verification without approval", async () => {
  const { state, call } = setup();
  await call("memory.add", { level: "device", text: "one", scope: null });
  const stored = () =>
    state.get("note/000000001")?.value as {
      createdAt: string;
      changedAt: string;
      textAt: string;
    };
  const first = stored();
  await call("memory.add", { id: note.id, text: "two" });
  const second = stored();
  state.put(
    "verified/000000001",
    { revision: 2, last_verified_at: Date.parse(at) },
    { expectRevision: 0 },
  );
  const page = JSON.parse(
    JSON.stringify(await call("memory.export", { level: "device" })),
  ) as { notes: unknown[] };
  expect(page.notes[0]).toMatchObject({
    text: { source: "memory:device/note-1" },
    history: {
      createdAt: first.createdAt,
      changedAt: second.changedAt,
      textAt: second.textAt,
      last_verified_at: Date.parse(at),
      versions: [
        { revision: 1, at: first.textAt },
        { revision: 2, at: second.textAt },
      ],
    },
  });
  expect(JSON.stringify(page)).not.toContain("approval");
  expect(blockSchema("memory", "restore.input.json")(page)).toEqual([]);
});

test("invalid history, forged authority and secret text fail before storage", async () => {
  const { state, restore } = setup();
  const future = "2999-01-01T00:00:00Z";
  for (const patch of [
    { createdAt: future },
    { changedAt: future },
    { textAt: future },
    { last_verified_at: Date.parse(future) },
    { versions: [{ revision: 1, at: future }] },
  ]) {
    await expect(
      restore({ ...note, history: { ...history, ...patch } }),
    ).rejects.toThrow();
  }
  for (const field of [
    "approval",
    "ruleStamp",
    "versionApproval",
    "restored",
  ]) {
    expect(
      blockSchema(
        "memory",
        "restore.input.json",
      )({
        format: "forge.memory.export/2",
        level: "device",
        notes: [{ ...note, [field]: "forged" }],
      }),
    ).not.toEqual([]);
  }
  await expect(
    restore({ ...note, text: { ...note.text, text: "ghp_" + "a".repeat(36) } }),
  ).rejects.toThrow();
  expect(state.count("note/")).toBe(0);
});

test("replaying a truncated first page reuses the continuation without a write", async () => {
  const { state, call } = setup();
  const input = {
    format: "forge.memory.export/2",
    level: "device",
    notes: [note],
    approval: ownerApproval,
    truncated: true,
  };
  const first = (await call("memory.restore", input)) as { restoreId: string };
  expect(first.restoreId).toBeDefined();
  const writes = state.counts.putMany;
  expect(await call("memory.restore", input)).toMatchObject({
    restoreId: first.restoreId,
    skipped: 1,
    added: 0,
  });
  expect(state.counts.putMany).toBe(writes);
});
