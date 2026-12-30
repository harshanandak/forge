import { expect, test } from "bun:test";
import {
  decisionItems,
  done,
  loadEntry,
  memoryState,
  openHarness,
  ownerApproval,
} from "./lib.ts";

const timeout = 30_000;
const approval = { by: "agent", reason: "Restore a backup" };
const sourceId = "0123456789abcdef";
const targetId = "fedcba9876543210";
const origin = "device/note-1";

type Page = { truncated: boolean; next?: number; notes: { id: string }[] };

function fixture(projectId: string) {
  const project = memoryState();
  const identity = { id: projectId, name: "alpha" };
  const state = memoryState(undefined, {
    inProject: true,
    defaultScope: "alpha",
    project: () => Promise.resolve({ identity, projectId, state: project }),
  });
  const entry = loadEntry("memory");
  const services = { state, levels: state };
  const call = async (op: string, input: object) =>
    await entry[op]!({ input, services });
  const add = (text: string, level = "device") =>
    call("memory.add", { text, level, scope: "alpha" });
  const move = (id: string) =>
    call("memory.move", { id, to: "project", expectRevision: 1 });
  const exported = async (after?: number) =>
    (await call("memory.export", {
      level: "project",
      ...(after === undefined ? {} : { after }),
    })) as Page;
  const show = (number: number) =>
    call("memory.show", { id: `project/${projectId}/note-${number}` });
  return { state, project, call, add, move, exported, show };
}

async function movedNote() {
  const source = fixture(sourceId);
  await source.add("moved note");
  await source.move(origin);
  return source;
}

test(
  "the catalog keeps a moved note's origin through export and restore into another project",
  { timeout },
  async () => {
    const source = await openHarness(["memory"]);
    const target = await openHarness(["memory"]);
    try {
      const note = { level: "device", scope: "alpha", text: "moved note" };
      done(await source.call("memory.add", note));
      const move = { id: origin, to: "project", expectRevision: 1 };
      const { to } = done(await source.call("memory.move", move)) as {
        to: string;
      };
      const before = done(await source.call("memory.show", { id: to }));
      expect(before).toMatchObject({ note: { from: origin } });
      const page = done(
        await source.call("memory.export", { level: "project" }),
      ) as Page;
      const input = { ...page, approval };
      expect(done(await target.call("memory.restore", input))).toMatchObject({
        added: 1,
        conflicts: [],
      });
      const { notes } = done(
        await target.call("memory.export", { level: "project" }),
      ) as Page;
      const { id } = notes[0]!;
      expect(id).not.toBe(to);
      expect(done(await target.call("memory.show", { id }))).toMatchObject({
        note: {
          from: origin,
          text: { source: `memory:${to}` },
          trust: "unreviewed",
        },
      });
    } finally {
      await Promise.all([source.close(), target.close()]);
    }
  },
);

test(
  "restoring a moved note twice into an empty store of its project adds it once with its origin",
  { timeout },
  async () => {
    const page = await (await movedNote()).exported();
    const target = fixture(sourceId);
    const input = { ...page, approval };
    expect(await target.call("memory.restore", input)).toEqual({
      added: 1,
      skipped: 0,
      conflicts: [],
    });
    expect(await target.show(1)).toMatchObject({ note: { from: origin } });
    expect(await target.call("memory.restore", input)).toEqual({
      added: 0,
      skipped: 1,
      conflicts: [],
    });
    expect((await target.exported()).notes).toMatchObject([{ from: origin }]);
  },
);

test(
  "a moved note on a later page keeps its origin in another project",
  { timeout },
  async () => {
    const source = fixture(sourceId);
    for (let number = 1; number <= 25; number += 1)
      await source.add(`filler ${number}`, "project");
    await source.add("moved note");
    await source.move(origin);
    const first = await source.exported();
    expect(first.truncated).toBe(true);
    const second = await source.exported(first.next);
    const target = fixture(targetId);
    const { restoreId } = (await target.call("memory.restore", {
      ...first,
      approval,
    })) as { restoreId: string };
    await target.call("memory.restore", {
      ...second,
      restoreId,
      approval: ownerApproval,
    });
    expect(await target.show(26)).toMatchObject({ note: { from: origin } });
  },
);

test(
  "a restored origin does not finish a later move of an unrelated note with that id",
  { timeout },
  async () => {
    const page = await (await movedNote()).exported();
    const target = fixture(targetId);
    await target.call("memory.restore", { ...page, approval });
    await target.add("unrelated note");
    const to = `project/${targetId}/note-2`;
    expect(await target.move(origin)).toMatchObject({ status: "moved", to });
    expect(await target.show(1)).toMatchObject({
      note: { from: origin, text: { text: "moved note" } },
    });
    expect(await target.show(2)).toMatchObject({
      note: { from: origin, text: { text: "unrelated note" } },
    });
  },
);

test(
  "a bundle with an origin that is not a note reference is refused whole",
  { timeout },
  async () => {
    const page = await (await movedNote()).exported();
    for (const from of ["elsewhere", "project/short/note-1", "device/note-0"]) {
      const target = fixture(targetId);
      const notes = page.notes.map((note) => ({ ...note, from }));
      await expect(
        target.call("memory.restore", { ...page, notes, approval }),
      ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
      expect(target.project.counts.puttedRecords).toBe(0);
    }
  },
);

test(
  "a note that was never moved exports no origin field",
  { timeout },
  async () => {
    const source = fixture(sourceId);
    await source.add("plain note", "project");
    expect((await source.exported()).notes[0]).not.toHaveProperty("from");
  },
);
test(
  "repeated project backups retain the first text source without duplicating notes",
  { timeout },
  async () => {
    const a = fixture(sourceId);
    await a.add("orchard", "project");
    const b = fixture(targetId);
    await b.call("memory.restore", { ...(await a.exported()), approval });
    const c = fixture("aaaaaaaaaaaaaaaa");
    const input = { ...(await b.exported()), approval };
    expect(await c.call("memory.restore", input)).toMatchObject({ added: 1 });
    expect(await c.call("memory.restore", input)).toMatchObject({
      added: 0,
      skipped: 1,
    });
    const source = "memory:project/" + sourceId + "/note-1";
    expect(await c.show(1)).toMatchObject({ note: { text: { source } } });
    expect(await c.call("memory.search", { query: "orchard" })).toMatchObject({
      hits: [{ snippet: { source } }],
    });
    expect((await c.exported()).notes).toMatchObject([{ text: { source } }]);
  },
);

test(
  "missing or malformed backup sources fall back to the exported note id",
  { timeout },
  async () => {
    const page = await (await movedNote()).exported();
    for (const source of [
      undefined,
      "memory:project/short/note-1",
      "memory:device/note-0",
      "gh" + "p_" + "A".repeat(36),
      "memory:device/note-" + "1".repeat(100),
    ]) {
      const target = fixture(targetId);
      const notes = page.notes.map((note) => ({
        ...note,
        text: {
          kind: "untrusted",
          text: "moved note",
          ...(source === undefined ? {} : { source }),
        },
      }));
      await target.call("memory.restore", { ...page, notes, approval });
      expect(await target.show(1)).toMatchObject({
        note: { text: { source: "memory:" + page.notes[0]!.id } },
      });
    }
  },
);

const id = `project/${targetId}/note-1`;
const imported = `memory:project/${sourceId}/note-1`;

async function restored(propose = false) {
  const a = fixture(sourceId);
  await a.add("orchard", "project");
  const page = await a.exported();
  const proposal = {
    text: { kind: "untrusted", text: "meadow" },
    tags: ["pending"],
    links: [],
    scope: "alpha",
    at: "2026-01-01T00:00:00Z",
  };
  const notes = propose
    ? page.notes.map((note) => ({ ...note, proposal }))
    : page.notes;
  const b = fixture(targetId);
  await b.call("memory.restore", { ...page, notes, approval });
  return b;
}

const pendingText = { text: "meadow", source: `memory:${id}:proposal` };

for (const filters of [{}, { tag: "pending", trust: "unreviewed" }]) {
  test(
    `restored pending search names the proposal ${JSON.stringify(filters)}`,
    { timeout },
    async () => {
      const b = await restored(true);
      expect(
        await b.call("memory.search", { query: "meadow", ...filters }),
      ).toMatchObject({
        hits: [{ snippet: pendingText }],
      });
    },
  );
}

test(
  "restored show separates proposal and accepted sources",
  { timeout },
  async () => {
    const b = await restored(true);
    expect(await b.show(1)).toMatchObject({
      note: {
        proposal: { text: pendingText },
        text: { source: imported, text: "orchard" },
      },
    });
  },
);

test(
  "accepted search keeps the imported source while a proposal waits",
  { timeout },
  async () => {
    const b = await restored(true);
    expect(await b.call("memory.search", { query: "orchard" })).toMatchObject({
      hits: [{ snippet: { source: imported, text: "orchard" } }],
    });
  },
);

for (const path of ["add", "accept"]) {
  test(
    `${path} attributes replacement text to its author across reads and backups`,
    { timeout },
    async () => {
      const b = await restored(path === "accept");
      if (path === "accept") {
        Object.assign(b.project.get("note/000000001")!.value as object, {
          tags: ["rule"],
        });
        await b.call("memory.accept", {
          items: await decisionItems(b.call, [id]),
          approval: ownerApproval,
        });
      } else
        await b.call("memory.add", { id, expectRevision: 1, text: "meadow" });
      const source = "memory:" + id;
      expect(await b.call("memory.show", { id, revision: 1 })).toMatchObject({
        note: { text: { source: imported, text: "orchard" } },
      });
      expect(await b.show(1)).toMatchObject({
        note: { text: { source, text: "meadow" } },
      });
      expect(await b.call("memory.search", { query: "meadow" })).toMatchObject({
        hits: [{ snippet: { source } }],
      });
      expect(await b.call("memory.list", { level: "project" })).toMatchObject({
        notes: [{ text: { source } }],
      });
      const page = await b.exported();
      expect(page.notes).toMatchObject([{ text: { source } }]);
      const c = fixture("aaaaaaaaaaaaaaaa");
      await c.call("memory.restore", { ...page, approval });
      expect(await c.show(1)).toMatchObject({ note: { text: { source } } });
      await b.call("memory.add", { id, expectRevision: 2, text: "orchard" });
      expect(await b.show(1)).toMatchObject({ note: { text: { source } } });
    },
  );
}

test(
  "resubmitting unchanged text with tags preserves its source through a move",
  { timeout },
  async () => {
    const b = await restored();
    await b.call("memory.add", {
      id,
      expectRevision: 1,
      text: "orchard",
      tags: ["fruit"],
    });
    expect(await b.show(1)).toMatchObject({
      note: { tags: ["fruit"], text: { source: imported } },
    });
    await b.call("memory.move", { id, to: "device", expectRevision: 2 });
    expect(await b.call("memory.show", { id: origin })).toMatchObject({
      note: { text: { source: imported } },
    });
  },
);

for (const legacy of [false, true]) {
  test(
    `copied imported source cannot label replacement text (legacy ${legacy})`,
    { timeout },
    async () => {
      const b = await restored();
      await b.call("memory.add", {
        id,
        text: "orchard",
        expectRevision: 1,
        tags: ["fruit"],
      });
      const key = "note/000000001";
      const value = b.project.get(key)!.value as Record<string, unknown>;
      expect(value.importedSource).toBe(imported);
      const copy = {
        ...value,
        text: "replacement",
        previous: legacy ? [{ revision: 1, text: "orchard" }] : [],
      };
      if (legacy) Reflect.deleteProperty(copy, "importedSourceDigest");
      b.project.put(key, copy, { expectRevision: 2 });
      expect(await b.show(1)).toMatchObject({
        note: { text: { source: "memory:" + id } },
      });
    },
  );
}

for (const tag of ["preference", "rule"])
  test(
    `restore keeps waiting ${tag} edits separately`,
    { timeout },
    async () => {
      const a = fixture(sourceId);
      await a.add("orchard", "project");
      const page = await a.exported();
      const notes = page.notes.map((note) => ({
        ...note,
        tags: [tag],
        proposal: {
          text: { kind: "untrusted", text: "meadow" },
          tags: ["rule", "pending"],
          links: [],
          at: "2026-01-01T00:00:00Z",
        },
      }));
      const b = fixture(targetId);
      expect(
        await b.call("memory.restore", {
          ...page,
          notes,
          approval: ownerApproval,
        }),
      ).toMatchObject({ added: 2, conflicts: [] });
      expect(await b.show(1)).toMatchObject({
        note: { text: { text: "orchard" } },
      });
      expect(await b.show(2)).toMatchObject({
        note: {
          text: { text: "meadow" },
          tags: ["pending"],
          links: [id],
          status: "proposed",
        },
      });
    },
  );

test(
  "a waiting edit leaves the next restore page's note number free",
  { timeout },
  async () => {
    const a = fixture(sourceId);
    await a.add("orchard", "project");
    await a.add("river", "project");
    const page = await a.exported();
    const b = fixture(targetId);
    const first = (await b.call("memory.restore", {
      ...page,
      truncated: true,
      notes: [
        {
          ...page.notes[0],
          tags: ["rule"],
          proposal: {
            text: { kind: "untrusted", text: "meadow" },
            tags: [],
            links: [],
            at: "2026-01-01T00:00:00Z",
          },
        },
      ],
      approval: ownerApproval,
    })) as { restoreId: string };
    expect(
      await b.call("memory.restore", {
        ...page,
        restoreId: first.restoreId,
        notes: page.notes.slice(1),
        approval: ownerApproval,
      }),
    ).toMatchObject({ added: 2, conflicts: [] });
    expect(await b.show(2)).toMatchObject({
      note: { text: { text: "river" } },
    });
    expect(await b.show(3)).toMatchObject({
      note: { text: { text: "meadow" }, links: [id], status: "proposed" },
    });
  },
);

for (const status of ["rejected", "withdrawn", "proposed"])
  test(
    `old ${status} preferences remain readable without approval after restore and later writes`,
    { timeout },
    async () => {
      const a = fixture(sourceId);
      await a.add("orchard", "project");
      Object.assign(a.project.get("note/000000001")!.value as object, {
        tags: ["preference"],
        status,
      });
      expect(await a.show(1)).toMatchObject({ note: { status } });
      const b = fixture(targetId);
      expect(
        await b.call("memory.restore", {
          ...(await a.exported()),
          approval: ownerApproval,
        }),
      ).toMatchObject({ added: 1, conflicts: [] });
      expect(await b.show(1)).toMatchObject({
        note: {
          status: status === "withdrawn" ? "withdrawn" : "proposed",
          text: { text: "orchard" },
        },
      });
      await b.add("river", "project");
      expect(await b.show(2)).toMatchObject({
        note: { text: { text: "river" } },
      });
    },
  );

async function waitingBackup(
  links: string[] = [],
  at = "2026-01-01T00:00:00Z",
) {
  const a = fixture(sourceId);
  await a.add("orchard", "project");
  const page = await a.exported();
  return {
    ...page,
    approval: ownerApproval,
    notes: [
      {
        ...page.notes[0]!,
        tags: ["rule"],
        proposal: {
          text: { kind: "untrusted", text: "meadow" },
          tags: [],
          links,
          at,
        },
      },
    ],
  };
}

test(
  "waiting backup retains all sixteen links and its parent",
  { timeout },
  async () => {
    const links = Array.from(
      { length: 16 },
      (_, i) => "device/note-" + (i + 1),
    );
    const b = fixture(targetId);
    await b.call("memory.restore", await waitingBackup(links));
    expect((await b.exported()).notes[1]).toMatchObject({ from: id, links });
  },
);

test(
  "waiting backup refuses exhausted note numbers atomically",
  { timeout },
  async () => {
    const page = await waitingBackup();
    page.notes[0]!.id = "project/" + sourceId + "/note-999999999";
    const b = fixture(targetId);
    await expect(b.call("memory.restore", page)).rejects.toMatchObject({
      error: { code: "INPUT_INVALID" },
    });
    expect((await b.exported()).notes).toEqual([]);
  },
);

test(
  "waiting backup refuses a future edit before writing",
  { timeout },
  async () => {
    const b = fixture(targetId);
    await expect(
      b.call("memory.restore", await waitingBackup([], "9999-01-01T00:00:00Z")),
    ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
    expect((await b.exported()).notes).toEqual([]);
  },
);

test(
  "waiting backup reports the edit skipped with its existing base",
  { timeout },
  async () => {
    const b = fixture(targetId);
    await b.add("orchard", "project");
    const result = (await b.call("memory.restore", await waitingBackup())) as {
      notice?: string;
    };
    expect(result).toMatchObject({ added: 0, skipped: 1 });
    expect(result.notice).toContain(id);
    expect((await b.exported()).notes).toHaveLength(1);
  },
);

for (const continued of [false, true])
  test(
    `waiting edits inherit expiry unless cleared (continued ${continued})`,
    { timeout },
    async () => {
      const page = await waitingBackup();
      const validTo = "2099-01-01T00:00:00Z";
      const first = { ...page.notes[0]!, validTo };
      const second = {
        ...first,
        id: first.id.replace("note-1", "note-2"),
        proposal: { ...first.proposal, validTo: null },
      };
      const b = fixture(targetId);
      const result = (await b.call("memory.restore", {
        ...page,
        notes: [first, second],
        truncated: continued,
      })) as { restoreId?: string };
      if (continued)
        await b.call("memory.restore", {
          ...page,
          restoreId: result.restoreId,
          notes: [],
        });
      const { notes } = await b.exported();
      expect(notes[2]).toMatchObject({ validTo });
      expect(notes[3]).not.toHaveProperty("validTo");
    },
  );

test(
  "151 large waiting edits survive page retries within the event limit",
  { timeout },
  async () => {
    const b = fixture(targetId);
    const put = b.project.putMany.bind(b.project);
    b.project.putMany = (entries, options) => {
      for (const entry of entries)
        expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThan(
          1_048_576,
        );
      return put(entries, options);
    };
    const page = await waitingBackup();
    const note = page.notes[0]!;
    note.proposal.text.text = "x".repeat(8000);
    let restoreId: string | undefined;
    for (const start of [1, 26, 51, 76, 101, 126, 151]) {
      const notes = Array.from({ length: start === 151 ? 1 : 25 }, (_, i) => ({
        ...note,
        id: note.id.replace("note-1", "note-" + (start + i)),
      }));
      const input = { ...page, restoreId, truncated: start !== 151, notes };
      const result = (await b.call("memory.restore", input)) as {
        restoreId: string;
      };
      restoreId = result.restoreId;
      expect(await b.call("memory.restore", input)).toMatchObject({ added: 0 });
    }
    expect(b.project.count("note/")).toBe(302);
    expect(
      b.project
        .list("restore/")
        .filter((r) => r.key.includes("waiting-edits"))
        .every((r) => JSON.stringify(r.value) === "[]"),
    ).toBe(true);
  },
);
