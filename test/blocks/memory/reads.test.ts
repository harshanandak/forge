import { expect, test } from "bun:test";
import { blockSchema, loadEntry, memoryState } from "./lib.ts";

const validNotes = blockSchema("memory", "notes.output.json");
const validDecision = blockSchema("memory", "decision.output.json");

interface NotesPage {
  readonly notes: readonly {
    readonly id: string;
    readonly text: { readonly text: string };
  }[];
  readonly truncated: boolean;
  readonly next?: string;
}

function open(inProject = true) {
  const device = memoryState(undefined, { inProject });
  const project = memoryState();
  const state = {
    ...device,
    project: () =>
      Promise.resolve(
        inProject
          ? {
              identity: { id: "0123456789abcdef", name: "alpha" },
              state: project,
            }
          : undefined,
      ),
  };
  const entry = loadEntry("memory");
  const services = { state, levels: state };
  const call = async (op: string, input: unknown) =>
    JSON.parse(
      JSON.stringify(
        await entry[op]!({
          input,
          config: { decisions: { idPattern: "D-NNN" } },
          services,
        }),
      ),
    ) as unknown;
  const seed = (
    store: typeof project,
    number: number,
    fields: object = {},
  ): void => {
    store.put(
      `note/${String(number).padStart(9, "0")}`,
      { text: `note ${number}`, tags: [], links: [], previous: [], ...fields },
      { expectRevision: 0 },
    );
  };
  const list = async (input: object = {}) => {
    const page = (await call("memory.list", input)) as NotesPage;
    expect(validNotes(page)).toEqual([]);
    return page;
  };
  const numbers = async (input: object = {}) =>
    (await list(input)).notes.map((note) => Number(note.id.split("-").at(-1)));
  return { device, project, call, seed, list, numbers };
}

test("a list without a level reads the project inside one and the device elsewhere", async () => {
  const inside = open();
  inside.seed(inside.device, 1);
  inside.seed(inside.project, 2);
  expect((await inside.list()).notes.map((note) => note.id)).toEqual([
    "project/0123456789abcdef/note-2",
  ]);
  expect(await inside.numbers({ level: "device" })).toEqual([1]);

  const outside = open(false);
  outside.seed(outside.device, 3);
  expect(await outside.numbers()).toEqual([3]);
  await expect(outside.list({ level: "project" })).rejects.toMatchObject({
    error: { code: "LEVEL_UNAVAILABLE" },
  });
}, 60_000);

test("a list leaves out forgotten and replaced notes and applies every filter", async () => {
  const { project, call, seed, numbers } = open();
  seed(project, 1, { deleted: true, text: "" });
  seed(project, 2, { scope: "repo", tags: ["fact"] });
  seed(project, 3, { kind: "brainstorm", tags: ["fact"] });
  seed(project, 4);
  project.put("meta/note-counter", { last: 4 }, { expectRevision: 0 });
  await call("memory.add", {
    text: "a newer answer",
    level: "project",
    replaces: ["project/0123456789abcdef/note-4"],
  });
  expect(await numbers()).toEqual([5, 3, 2]);
  expect(await numbers({ kind: "note" })).toEqual([5, 2]);
  expect(await numbers({ kind: "brainstorm" })).toEqual([3]);
  expect(await numbers({ scope: "repo" })).toEqual([2]);
  expect(await numbers({ tag: "fact", scope: "repo" })).toEqual([2]);
}, 60_000);

test("pages follow the cursor to every note once, newest first", async () => {
  const { project, seed, list } = open();
  for (let number = 1; number <= 5; number += 1) seed(project, number);
  const seen: string[] = [];
  let after: string | undefined;
  do {
    const page = await list({ limit: 2, ...(after ? { after } : {}) });
    expect(page.next !== undefined).toBe(page.truncated);
    seen.push(...page.notes.map((note) => note.text.text));
    after = page.next;
  } while (after !== undefined);
  expect(seen).toEqual(["note 5", "note 4", "note 3", "note 2", "note 1"]);
}, 60_000);

test("a filter that matches only an old note still reaches it past one read window", async () => {
  const { project, seed, list } = open();
  seed(project, 1, { tags: ["old"] });
  for (let number = 2; number <= 1002; number += 1) seed(project, number);
  const first = await list({ tag: "old" });
  expect(first).toEqual({ notes: [], truncated: true, next: "n:3" });
  const second = await list({ tag: "old", after: first.next });
  expect(second.notes).toHaveLength(1);
  expect(second.truncated).toBe(false);
}, 60_000);

test("a page of long notes stays inside the block output limit", async () => {
  const { project, seed, list } = open();
  for (let number = 1; number <= 60; number += 1)
    seed(project, number, { text: "€".repeat(8000) });
  const page = await list({ limit: 60 });
  expect(page.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1_048_576);
  expect(page.next).toBe(`n:${61 - page.notes.length}`);
}, 60_000);

test("a decision is shown with its full text, reasoning and state", async () => {
  const { call } = open();
  await call("decision.propose", {
    title: "Use SQLite",
    text: "One file per project.",
    consequences: "No server to run.",
    rejectedAlternatives: [{ alternative: "Postgres", reason: "a server" }],
  });
  const shown = await call("decision.show", { id: "D-001" });
  expect(validDecision(shown)).toEqual([]);
  expect(shown).toMatchObject({
    id: "D-001",
    status: "proposed",
    title: { text: "Use SQLite" },
    text: { kind: "untrusted", text: "One file per project." },
    consequences: { kind: "untrusted", text: "No server to run." },
    rejectedAlternatives: [{ alternative: "Postgres", reason: "a server" }],
  });
  await expect(call("decision.show", { id: "D-009" })).rejects.toMatchObject({
    error: { code: "NOT_FOUND" },
  });
}, 60_000);
