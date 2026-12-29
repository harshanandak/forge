import { expect, setDefaultTimeout, test } from "bun:test";
import { loadEntry, memoryState } from "./lib.ts";

setDefaultTimeout(30_000);

const older =
  "Owner 2026-10-24: always use the fast service tier for Sol, Terra and Codex delegates; speed matters more than usage right now.";
const later =
  "Owner 2026-11-13: use the default service tier for every model and delegate; do not use fast or priority tiers.";
const original =
  "Owner 2026-11-21: service tier rule for every model and delegate (Sol, Terra, Codex CLI, delegate_task serviceTier, Claude fast mode). Default tier always. Use a fast, priority or ultrafast tier only when the owner says in the current conversation that there are spare limits to burn, and only for that conversation or the window he names. Never turn it on from an older note. Supersedes device/note-518 (always fast, 2026-10-24) and device/note-914 (default tier, 2026-11-13).";
const followUp =
  "Owner 2026-11-21: service tier rule for every model and delegate (Sol, Terra, Codex CLI, delegate_task serviceTier, Claude fast mode). Default tier always. Use fast, priority or ultrafast only when the owner says in the current conversation there are spare limits to burn, only for that conversation or the window he names. Never turn it on from an older note.";

const destination = { level: "device", scope: "general" };
type Added = { id: string; note: { revision: number } };

function fixture(config: object = {}) {
  const entry = loadEntry("memory");
  const identity = { id: "0123456789abcdef", name: "app" };
  const project = { identity, projectId: identity.id, state: memoryState() };
  const state = memoryState(undefined, {
    inProject: true,
    project: () => Promise.resolve(project),
  });
  const services = { state, levels: state };
  const call = (op: string, input: object) =>
    Promise.resolve(entry[op]!({ input, config, services }));
  const add = (text: string, fields: object = {}) =>
    call("memory.add", { ...destination, text, ...fields }) as Promise<Added>;
  return { state, call, add };
}

test("a close match is saved with a fenced first line and scope", async () => {
  const { add } = fixture();
  const { id } = await add(original);
  expect(await add(followUp)).toMatchObject({
    status: "added",
    similar: [{ id, scope: "general", firstLine: { text: original } }],
  });
});

test("an agent can keep both notes without explaining their overlap", async () => {
  const { add } = fixture();
  const { id } = await add(older);
  expect(await add(later)).toMatchObject({
    status: "added",
    similar: [{ id }],
  });
});

test("ten related notes yield three hints and a repeat returns the same id", async () => {
  const { add } = fixture({ conflictThreshold: 0 });
  for (let i = 0; i < 10; i++) await add("falcon guide version " + i);
  const result = (await add("falcon guide review")) as Added & {
    similar: unknown[];
  };
  expect(result.similar).toHaveLength(3);
  expect(await add("falcon guide review")).toMatchObject({
    status: "exists",
    id: result.id,
  });
  expect(await add("falcon guide review", { scope: "app" })).toMatchObject({
    status: "added",
  });
});

test("agent rule requests remain current evidence under the rollback rule filter", async () => {
  const { add, call, state } = fixture();
  const first = await add(older, { tags: ["preference", "rule"] });
  expect(first).toMatchObject({
    notice: expect.stringContaining("evidence") as unknown,
    note: { tags: ["preference"] },
  });
  const edited = await add(later, {
    id: first.id,
    expectRevision: first.note.revision,
    tags: ["decision", "rule"],
  });
  expect(edited).toMatchObject({
    status: "updated",
    note: { tags: ["decision"] },
  });
  expect(state.list("note/")).toHaveLength(1);
  for (const record of state.list("note/")) {
    const value = record.value as { tags: string[]; status?: string };
    expect(value.status === undefined && value.tags.includes("rule")).toBe(
      false,
    );
  }
  expect(edited.note).not.toHaveProperty("status");
  expect(edited.note).not.toHaveProperty("proposal");
  expect(
    JSON.stringify(await call("memory.rules", { notes: true })),
  ).not.toContain(later);
});

test.each([
  ["replaces", "device/note-1"],
  ["coexistsWith", "device/note-1"],
  ["replaces", "device/note-01"],
  ["coexistsWith", "device/note-01"],
])("%s with %s and a reason allows a conflicting note", async (field, ref) => {
  const { add, call } = fixture();
  const { id } = await add(older);
  const next = await add(later, {
    [field]: [ref],
    reason: "This is the current service tier policy.",
  });
  expect(next).toMatchObject({ status: "added", id: "device/note-2" });
  const shown = await call("memory.show", { id });
  if (field === "replaces")
    expect(shown).toMatchObject({ note: { replacedBy: [next.id] } });
  else expect(shown).not.toHaveProperty("note.replacedBy");
});

test("the scan leaves other levels and scopes out, and a revision can keep its own text", async () => {
  const { add } = fixture();
  const old = await add(older, { scope: null });
  expect(await add(older, { level: "project", scope: null })).toMatchObject({
    status: "added",
  });
  expect(await add(older, { scope: "app" })).toMatchObject({ status: "added" });
  expect(await add("Oaks shed leaves", { scope: null })).toMatchObject({
    status: "added",
  });
  expect(
    await add(older, { id: old.id, expectRevision: old.note.revision }),
  ).toMatchObject({ status: "updated", id: old.id });
});

test("the configured threshold overrides the starting value", async () => {
  const { add } = fixture({ conflictThreshold: 3 });
  await add(older);
  expect(await add(later)).toMatchObject({ status: "added" });
});

test("the save response names only the top three matches in score order", async () => {
  const { add, call } = fixture({ conflictThreshold: 0 });
  const inputs = [
    "falcon orchard releases",
    "falcon papaya",
    "falcon releases guide",
    "falcon stable releases details",
  ];
  const stored: string[] = [];
  for (const text of inputs) {
    const fields = {
      coexistsWith: [...stored],
      reason: "Distinct entries for this fixture.",
    };
    const { id } = await add(text, stored.length ? fields : {});
    stored.push(id);
  }
  const query = "falcon stable releases";
  const search = (await call("memory.search", {
    query,
    level: "device",
    scope: "general",
    limit: 3,
  })) as { hits: { id: string }[] };
  expect(await add(query)).toMatchObject({
    similar: search.hits.map(({ id }) => ({ id })),
  });
});

test("a general replacement leaves the project match visible and first", async () => {
  const { add, call } = fixture();
  const project = await add("falcon handbook", { scope: "app" });
  const general = await add("falcon reference", { replaces: [project.id] });
  const found = (await call("memory.search", {
    query: "falcon",
    level: "device",
  })) as { hits: { id: string }[] };
  expect(found.hits.map((hit) => hit.id)).toEqual([project.id, general.id]);
});

test("two agents saving concurrently keep distinct notes and share an exact copy", async () => {
  const { add, state } = fixture();
  const [a, b, c] = await Promise.all([add(older), add(later), add(older)]);
  expect(a.id).toBe(c.id);
  expect(b.id).not.toBe(a.id);
  expect(state.list("note/")).toHaveLength(2);
});

test.each([
  "replaced",
  "rejected",
  "withdrawn",
  "forgotten",
  "expired",
] as const)(
  "saving the exact text of a %s note creates a new current note",
  async (kind) => {
    const entry = loadEntry("memory");
    const state = memoryState();
    const call = (
      op: string,
      input: object,
      caller: "agent" | "human" = "agent",
    ) =>
      Promise.resolve(
        entry[op]!({
          input,
          config: {},
          services: { state, levels: { ...state, caller } },
        }),
      );
    const text = `unique ${kind} note text`;
    const isRule = kind === "rejected" || kind === "withdrawn";
    const first = (await call(
      "memory.add",
      {
        ...destination,
        text,
        ...(isRule ? { tags: ["rule"] } : {}),
        ...(kind === "expired" ? { validTo: "2020-01-01T00:00:00Z" } : {}),
      },
      isRule ? "human" : "agent",
    )) as Added;
    if (kind === "replaced")
      await call("memory.add", {
        ...destination,
        text: "replacement note text",
        replaces: [first.id],
      });
    if (kind === "forgotten")
      await call("memory.forget", {
        id: first.id,
        approval: { by: "agent", reason: "Retire old note" },
      });
    if (kind === "rejected")
      await call(
        "memory.reject",
        {
          items: [{ id: first.id, revision: first.note.revision, text }],
          approval: { by: "owner", reason: "Declined" },
        },
        "human",
      );
    if (kind === "withdrawn")
      await call(
        "memory.withdraw",
        {
          items: [{ id: first.id, revision: first.note.revision }],
          reason: "Withdrawn",
        },
        "human",
      );
    const again = (await call("memory.add", {
      ...destination,
      text,
      ...(kind === "expired" ? { validTo: "2099-01-01T00:00:00Z" } : {}),
    })) as { status: string; id: string };
    expect(again.status).toBe("added");
    expect(again.id).not.toBe(first.id);
    if (kind === "replaced" || kind === "forgotten" || kind === "expired") {
      const found = (await call("memory.search", {
        query: text,
        level: "device",
        scope: "general",
      })) as { hits: { id: string }[] };
      expect(found.hits.map((hit) => hit.id)).toContain(again.id);
      expect(found.hits.map((hit) => hit.id)).not.toContain(first.id);
    }
  },
);

test("saving again skips a replaced duplicate and matches a later visible copy", async () => {
  const { add, call } = fixture();
  const text = "alpha beta gamma";
  const first = await add(text);
  await add("delta epsilon zeta", { replaces: [first.id] });
  const live = await add(text);
  expect(live.id).not.toBe(first.id);
  expect(await call("memory.add", { ...destination, text })).toEqual({
    status: "exists",
    id: live.id,
  });
});

test("editing metadata on a duplicate note applies and editing text hints the duplicate", async () => {
  const { add, call } = fixture();
  const shared = "use pnpm";
  const other = "use npm";
  const a = await add(shared);
  const b = await add(other);
  const c = (await add(shared, {
    id: b.id,
    expectRevision: b.note.revision,
  })) as {
    status: string;
    id: string;
    note: { revision: number; text: { text: string } };
    similar?: { id: string }[];
  };
  expect(c.status).toBe("updated");
  expect(c.id).toBe(b.id);
  expect(c.note.text.text).toBe(shared);
  expect(c.similar?.map((item) => item.id)).toContain(a.id);
  const byTags = (await call("memory.add", {
    id: b.id,
    expectRevision: c.note.revision,
    text: shared,
    tags: ["tool"],
  })) as { status: string; note: { revision: number; tags: string[] } };
  expect(byTags.status).toBe("updated");
  expect(byTags.note.tags).toEqual(["tool"]);
  const byLinks = (await call("memory.add", {
    id: b.id,
    expectRevision: byTags.note.revision,
    text: shared,
    links: [a.id],
  })) as { status: string; note: { revision: number; links: string[] } };
  expect(byLinks.status).toBe("updated");
  expect(byLinks.note.links).toEqual([a.id]);
  const validTo = "2099-01-01T00:00:00Z";
  const byValidTo = (await call("memory.add", {
    id: b.id,
    expectRevision: byLinks.note.revision,
    validTo,
  })) as { status: string; note: { revision: number; validTo?: string } };
  expect(byValidTo.status).toBe("updated");
  expect(byValidTo.note.validTo).toBe(validTo);
  const byRule = (await call("memory.add", {
    id: b.id,
    expectRevision: byValidTo.note.revision,
    text: shared,
    tags: ["rule", "tool"],
  })) as { status: string; notice?: string; note: { tags: string[] } };
  expect(byRule.status).toBe("updated");
  expect(byRule.note.tags).toEqual(["tool"]);
  expect(byRule.notice).toContain("evidence");
});
