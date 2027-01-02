import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { loadEntry, memoryState, ownerApproval } from "./lib.ts";

const timeout = 30_000;
const approval = { by: "agent", reason: "Restore cross-page links" };
const sourceId = "0123456789abcdef";
const targetId = "fedcba9876543210";
const otherId = "aaaaaaaaaaaaaaaa";
const sourcePrefix = `project/${sourceId}`;
const targetPrefix = `project/${targetId}`;
const otherPrefix = `project/${otherId}`;
const unissuedId = "00000000-0000-4000-8000-000000000001";

type RestoreResult = {
  added: number;
  skipped: number;
  conflicts: string[];
  restoreId?: string;
};
type ExportPage = {
  format: string;
  level: string;
  project: { id: string; name: string };
  count: number;
  truncated: boolean;
  next?: number;
  notes: {
    id: string;
    scope?: string;
    tags: string[];
    links: string[];
    text: { kind: string; source: string; text: string };
    proposal?: {
      tags: string[];
      links: string[];
      text: { kind: string; source: string; text: string };
      at: string;
    };
    rejectedProposals?: {
      tags: string[];
      links: string[];
      text: { kind: string; source: string; text: string };
      at: string;
    }[];
  }[];
};

function fixture(projectId = targetId) {
  const project = memoryState();
  const identity = { id: projectId, name: "alpha" };
  const state = memoryState(undefined, {
    inProject: true,
    defaultScope: "alpha",
    project: () => Promise.resolve({ identity, projectId, state: project }),
  });
  const entry = loadEntry("memory");
  const services = {
    state,
    levels: state,
    crypto: {
      randomUUID,
      sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
    },
  };
  const call = async (op: string, input: object) =>
    await entry[op]!({ input, services });
  const add = (text: string, fields: object = {}) =>
    call("memory.add", {
      text,
      level: "project",
      scope: "alpha",
      ...fields,
    });
  return { state, project, call, add };
}

const item = (
  id: string,
  links: readonly string[] = [],
  text = `wren ${id}`,
) => ({
  id,
  scope: "alpha",
  tags: [] as string[],
  links: [...links],
  text: { kind: "untrusted", source: "fixture", text },
});

const bundle = (notes: ReturnType<typeof item>[], projectId = sourceId) => ({
  format: "forge.memory.export/2",
  level: "project",
  project: { id: projectId, name: "alpha" },
  notes,
  approval,
});

async function startPage(
  call: ReturnType<typeof fixture>["call"],
  page: object,
) {
  const result = (await call("memory.restore", {
    ...page,
    truncated: true,
    approval,
  })) as RestoreResult;
  expect(result.restoreId).toBeDefined();
  return result;
}

test(
  "paged project restore rewrites backward and forward cross-page links",
  { timeout },
  async () => {
    const source = fixture(sourceId);
    const target = fixture(targetId);
    const otherLink = `${otherPrefix}/note-5`;
    const deviceLink = "device/note-5";
    await source.add("first note");
    for (let number = 2; number <= 25; number += 1)
      await source.add(`filler ${number}`);
    await source.add("twenty sixth", {
      links: [`${sourcePrefix}/note-1`],
    });
    await source.add("first note", {
      id: `${sourcePrefix}/note-1`,
      links: [`${sourcePrefix}/note-26`, deviceLink, otherLink],
    });
    const first = (await source.call("memory.export", {
      level: "project",
    })) as ExportPage;
    const second = (await source.call("memory.export", {
      level: "project",
      after: first.next,
    })) as ExportPage;
    expect(first.count).toBe(25);
    expect(first.truncated).toBe(true);
    expect(second.count).toBe(1);

    const started = await startPage(target.call, first);
    const restoreId = started.restoreId ?? unissuedId;
    const continued = (await target.call("memory.restore", {
      ...second,
      restoreId,
      approval: ownerApproval,
    })) as RestoreResult;
    expect(continued).toMatchObject({
      added: 1,
      skipped: 0,
      conflicts: [],
      restoreId,
    });

    const targetOne = `${targetPrefix}/note-1`;
    const targetTwentySix = `${targetPrefix}/note-26`;
    const shownOne = (await target.call("memory.show", {
      id: targetOne,
    })) as { status: string; note: { links: string[] } };
    const shownTwentySix = (await target.call("memory.show", {
      id: targetTwentySix,
    })) as { status: string; note: { links: string[] } };
    expect(shownOne.status).toBe("found");
    expect(shownOne.note.links).toEqual([
      targetTwentySix,
      deviceLink,
      otherLink,
    ]);
    expect(shownTwentySix.status).toBe("found");
    expect(shownTwentySix.note.links).toEqual([targetOne]);

    const found = (await target.call("memory.search", {
      query: "twenty sixth",
      level: "project",
    })) as { hits: { id: string }[] };
    expect(found.hits.map((hit) => hit.id)).toEqual([targetTwentySix]);

    const exportedAgain = (await target.call("memory.export", {
      level: "project",
    })) as ExportPage;
    expect(
      exportedAgain.notes.find((note) => note.id === targetOne)?.links,
    ).toEqual([targetTwentySix, deviceLink, otherLink]);
    const exportedSecond = (await target.call("memory.export", {
      level: "project",
      after: exportedAgain.next,
    })) as ExportPage;
    expect(
      exportedSecond.notes.find((note) => note.id === targetTwentySix)?.links,
    ).toEqual([targetOne]);
  },
);

test(
  "a forward link resolved by a later page keeps the note's text revision readable",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const id = `${targetPrefix}/note-1`;
    const started = await startPage(
      target.call,
      bundle([item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`])]),
    );
    const original = await target.call("memory.show", { id, revision: 1 });
    expect(original).toMatchObject({ status: "found" });
    await target.call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-26`)]),
      restoreId: started.restoreId,
      approval: ownerApproval,
    });
    expect(await target.call("memory.show", { id })).toMatchObject({
      status: "found",
      note: { links: [`${targetPrefix}/note-26`] },
    });
    expect(await target.call("memory.show", { id, revision: 1 })).toMatchObject(
      { status: "found" },
    );
  },
);

test(
  "a conflicted target keeps the exported link in both directions",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const conflictNote = item(`${sourcePrefix}/note-1`, [
      `${sourcePrefix}/note-26`,
    ]);
    await target.add("local note occupying slot 1");
    const started = await startPage(target.call, bundle([conflictNote]));
    const restoreId = started.restoreId ?? unissuedId;
    expect(started.conflicts).toEqual([`${targetPrefix}/note-1`]);
    await target.call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-26`, [`${sourcePrefix}/note-1`])]),
      restoreId,
      approval: ownerApproval,
    });
    expect(
      await target.call("memory.show", { id: `${targetPrefix}/note-26` }),
    ).toMatchObject({
      status: "found",
      note: { links: [`${sourcePrefix}/note-1`] },
    });

    const forward = fixture(targetId);
    const first = await startPage(
      forward.call,
      bundle([item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`])]),
    );
    const forwardId = first.restoreId ?? unissuedId;
    forward.project.put(
      "note/000000026",
      {
        text: "unrelated local twenty six",
        tags: [],
        links: [],
        previous: [],
        scope: "alpha",
      },
      { expectRevision: 0 },
    );
    const second = (await forward.call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-26`, [`${sourcePrefix}/note-1`])]),
      restoreId: forwardId,
      approval: ownerApproval,
    })) as RestoreResult;
    expect(second.conflicts).toEqual([`${targetPrefix}/note-26`]);
    expect(
      await forward.call("memory.show", { id: `${targetPrefix}/note-1` }),
    ).toMatchObject({
      status: "found",
      note: { links: [`${sourcePrefix}/note-26`] },
    });
  },
);

test(
  "an unrelated local note with the same number and text is never linked",
  { timeout },
  async () => {
    const target = fixture(targetId);
    await target.add("same text");
    const started = await startPage(
      target.call,
      bundle([
        item(`${sourcePrefix}/note-1`, [], "same text"),
        item(`${sourcePrefix}/note-2`, [`${sourcePrefix}/note-26`]),
      ]),
    );
    const restoreId = started.restoreId ?? unissuedId;
    expect(started.skipped).toBe(1);
    await target.call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-26`, [`${sourcePrefix}/note-1`])]),
      restoreId,
      approval: ownerApproval,
    });
    expect(
      await target.call("memory.show", { id: `${targetPrefix}/note-26` }),
    ).toMatchObject({
      status: "found",
      note: { links: [`${sourcePrefix}/note-1`] },
    });
    expect(
      await target.call("memory.show", { id: `${targetPrefix}/note-2` }),
    ).toMatchObject({
      status: "found",
      note: { links: [`${targetPrefix}/note-26`] },
    });
  },
);

test(
  "an edit between pages survives when a forward link resolves",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const started = await startPage(
      target.call,
      bundle([item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`])]),
    );
    const restoreId = started.restoreId ?? unissuedId;
    await target.call("memory.add", {
      id: `${targetPrefix}/note-1`,
      scope: "alpha",
      text: "edited between pages",
      tags: ["fact"],
    });
    await target.call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-26`)]),
      restoreId,
      approval: ownerApproval,
    });
    expect(
      await target.call("memory.show", { id: `${targetPrefix}/note-1` }),
    ).toMatchObject({
      status: "found",
      note: {
        text: { text: "edited between pages" },
        tags: ["fact"],
        links: [`${targetPrefix}/note-26`],
      },
    });
  },
);

test(
  "a note forgotten between pages is not brought back by a later page",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const started = await startPage(
      target.call,
      bundle([item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`])]),
    );
    const restoreId = started.restoreId ?? unissuedId;
    await target.call("memory.forget", {
      id: `${targetPrefix}/note-1`,
      approval,
    });
    const forgotten = target.project.get("note/000000001");
    expect(forgotten).toBeDefined();
    await target.call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-26`)]),
      restoreId,
      approval: ownerApproval,
    });
    expect(
      await target.call("memory.show", { id: `${targetPrefix}/note-1` }),
    ).toMatchObject({ status: "forgotten" });
    expect(target.project.get("note/000000001")).toEqual(forgotten);
    expect(
      await target.call("memory.show", { id: `${targetPrefix}/note-26` }),
    ).toMatchObject({ status: "found" });
  },
);

test(
  "a concurrent edit on a waiting note raises RESTORE_CONFLICT and writes nothing",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const started = await startPage(
      target.call,
      bundle([item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`])]),
    );
    const restoreId = started.restoreId ?? unissuedId;
    const commit = target.project.putMany.bind(target.project);
    target.project.putMany = (entries, options) => {
      const current = target.project.get("note/000000001")!;
      target.project.put(
        "note/000000001",
        { ...(current.value as object), text: "concurrent edit" },
        { expectRevision: current.revision },
      );
      return commit(entries, options);
    };
    await expect(
      target.call("memory.restore", {
        ...bundle([item(`${sourcePrefix}/note-26`)]),
        restoreId,
        approval: ownerApproval,
      }),
    ).rejects.toMatchObject({ error: { code: "RESTORE_CONFLICT" } });
    expect(target.project.get("note/000000026")).toBeUndefined();
    expect(target.project.get("note/000000001")?.value).toMatchObject({
      text: "concurrent edit",
      links: [`${sourcePrefix}/note-26`],
    });
  },
);

test(
  "a link target that appears between two reads of one page raises RESTORE_CONFLICT",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const read = target.project.get.bind(target.project);
    let appeared = false;
    target.project.get = (key) => {
      const found = read(key);
      if (key === "note/000000026" && !appeared) {
        appeared = true;
        target.project.put(
          key,
          { text: "another writer", tags: [], links: [] },
          { expectRevision: 0 },
        );
      }
      return found;
    };
    await expect(
      startPage(
        target.call,
        bundle([
          item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`]),
          item(`${sourcePrefix}/note-2`, [`${sourcePrefix}/note-26`]),
        ]),
      ),
    ).rejects.toMatchObject({ error: { code: "RESTORE_CONFLICT" } });
    expect(appeared).toBe(true);
    expect(read("note/000000001")).toBeUndefined();
  },
);

test(
  "a later page without its project object still resolves waiting links",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const started = await startPage(
      target.call,
      bundle([item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`])]),
    );
    await target.call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-26`)]),
      project: undefined,
      restoreId: started.restoreId ?? unissuedId,
      approval: ownerApproval,
    });
    expect(target.project.get("note/000000001")?.value).toMatchObject({
      links: [`${targetPrefix}/note-26`],
    });
  },
);

test(
  "replaying a page after cross-page resolution is idempotent",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const pageOne = bundle([
      item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`]),
    ]);
    const pageTwo = bundle([
      item(`${sourcePrefix}/note-26`, [`${sourcePrefix}/note-1`]),
    ]);
    const started = await startPage(target.call, pageOne);
    const restoreId = started.restoreId ?? unissuedId;
    await target.call("memory.restore", {
      ...pageTwo,
      restoreId,
      approval: ownerApproval,
    });
    const writes = target.project.counts.puttedRecords;
    const replayOne = await target.call("memory.restore", {
      ...pageOne,
      restoreId,
      approval: ownerApproval,
    });
    const replayTwo = await target.call("memory.restore", {
      ...pageTwo,
      restoreId,
      approval: ownerApproval,
    });
    expect(replayOne).toEqual({
      added: 0,
      skipped: 1,
      conflicts: [],
      restoreId,
    });
    expect(replayTwo).toEqual({
      added: 0,
      skipped: 1,
      conflicts: [],
      restoreId,
    });
    expect(target.project.counts.puttedRecords).toBe(writes);
  },
);

test(
  "pending and rejected proposal links rewrite across pages",
  { timeout },
  async () => {
    const target = fixture(targetId);
    const at = "2026-01-01T00:00:00.000Z";
    const proposalNote = {
      ...item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-26`]),
      proposal: {
        tags: [],
        links: [`${sourcePrefix}/note-26`],
        text: {
          kind: "untrusted",
          source: "fixture",
          text: "pending revision",
        },
        at,
      },
      rejectedProposals: [
        {
          tags: [],
          links: [`${sourcePrefix}/note-26`],
          text: {
            kind: "untrusted",
            source: "fixture",
            text: "rejected revision",
          },
          at,
        },
      ],
    };
    const started = await startPage(target.call, {
      format: "forge.memory.export/3",
      level: "project",
      project: { id: sourceId, name: "alpha" },
      notes: [proposalNote],
      approval,
    });
    const restoreId = started.restoreId ?? unissuedId;
    await target.call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-26`)]),
      restoreId,
      approval: ownerApproval,
    });
    expect(target.project.get("note/000000001")?.value).toMatchObject({
      links: [`${targetPrefix}/note-26`],
      proposal: { links: [`${targetPrefix}/note-26`] },
      rejectedProposals: [{ links: [`${targetPrefix}/note-26`] }],
    });
  },
);

test(
  "relinking a restored fact keeps its key across pages",
  { timeout },
  async () => {
    const { call, add } = fixture();
    const pair = { subject: "CI", predicate: "duration" };
    const at = new Date(Date.now() - 1000).toISOString();
    const first = {
      ...item(`${sourcePrefix}/note-1`, [`${sourcePrefix}/note-2`]),
      ...pair,
      history: {
        createdAt: at,
        changedAt: at,
        textAt: at,
        versions: [{ revision: 1, at }],
      },
    };
    const { restoreId } = await startPage(call, bundle([first]));
    await call("memory.restore", {
      ...bundle([item(`${sourcePrefix}/note-2`)]),
      restoreId,
      approval: ownerApproval,
    });
    const id = `${targetPrefix}/note-1`;
    expect(await call("memory.show", { id })).toMatchObject({
      note: { ...pair, links: [`${targetPrefix}/note-2`] },
    });
    expect(await add(first.text.text, pair)).toMatchObject({
      status: "exists",
      id,
    });
  },
);

test(
  "a continuation resolving a waiting fact link and transferring the same fact key succeeds",
  { timeout },
  async () => {
    const { call, add, project } = fixture();
    const pair = { subject: "CI", predicate: "duration" };
    const earlier = new Date(Date.now() - 2000).toISOString();
    const later = new Date(Date.now() - 1000).toISOString();
    const first = {
      ...item(
        `${sourcePrefix}/note-1`,
        [`${sourcePrefix}/note-2`],
        "CI takes 5m",
      ),
      ...pair,
      history: {
        createdAt: earlier,
        changedAt: earlier,
        textAt: earlier,
        versions: [{ revision: 1, at: earlier }],
      },
    };
    const second = {
      ...item(`${sourcePrefix}/note-2`, [], "CI takes 3m"),
      ...pair,
      history: {
        createdAt: later,
        changedAt: later,
        textAt: later,
        versions: [{ revision: 1, at: later }],
      },
    };
    const { restoreId } = await startPage(call, bundle([first]));
    const continued = (await call("memory.restore", {
      ...bundle([second]),
      restoreId,
      approval: ownerApproval,
    })) as RestoreResult;
    expect(continued).toMatchObject({
      added: 1,
      skipped: 0,
      conflicts: [],
      restoreId,
    });
    const firstId = `${targetPrefix}/note-1`;
    const secondId = `${targetPrefix}/note-2`;
    expect(await call("memory.show", { id: firstId })).toMatchObject({
      status: "found",
      note: { links: [secondId] },
    });
    expect(await call("memory.show", { id: secondId })).toMatchObject({
      status: "found",
      note: { ...pair, replaces: [firstId] },
    });
    const factKey = project.get("fact-index/000000002")?.value as string;
    expect(project.get(factKey)?.value).toMatchObject({
      ...pair,
      number: 2,
      revision: 1,
    });
    expect(await add(second.text.text, pair)).toMatchObject({
      status: "exists",
      id: secondId,
    });
  },
);
