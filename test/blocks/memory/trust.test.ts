import { expect, setDefaultTimeout, test } from "bun:test";
import { blockSchema, loadEntry, memoryState } from "./lib.ts";

setDefaultTimeout(30_000);

const owner = {
  by: "owner",
  quote: "Approved in conversation",
  at: "2026-10-18T00:00:00.000Z",
} as const;
const agent = {
  by: "agent",
  reason: "Reviewed as a routine fact",
  at: "2026-10-18T00:00:00.000Z",
} as const;
type StoredApproval = typeof owner | typeof agent;

function key(number: number) {
  return `note/${String(number).padStart(9, "0")}`;
}
function note(
  text: string,
  approval?: StoredApproval,
  extra: Record<string, unknown> = {},
) {
  return {
    text,
    tags: [],
    links: [],
    previous: [],
    ...(approval === undefined ? {} : { approval, versionApproval: approval }),
    ...extra,
  };
}
function setup() {
  const entry = loadEntry("memory");
  const state = memoryState();
  const services = { state, levels: state };
  return { entry, state, services };
}
async function search(
  entry: ReturnType<typeof loadEntry>,
  services: unknown,
  input: Record<string, unknown>,
) {
  return (await entry["memory.search"]!({ input, services })) as {
    hits: { id: string; trust: string; pendingProposal?: true }[];
    matched: number;
    scanned: number;
    truncated: boolean;
    next?: string;
  };
}
async function show(
  entry: ReturnType<typeof loadEntry>,
  services: unknown,
  input: Record<string, unknown>,
) {
  return (await entry["memory.show"]!({ input, services })) as {
    status: string;
    note?: { id: string; trust: string; text: { text: string } };
  };
}

test("search hits and shown notes carry owner agent or unreviewed trust", async () => {
  const { entry, state, services } = setup();
  state.put(key(1), note("alpha owner approved", owner), {
    expectRevision: 0,
  });
  state.put(key(2), note("alpha agent reviewed", agent), {
    expectRevision: 0,
  });
  state.put(key(3), note("alpha legacy"), { expectRevision: 0 });
  state.put(
    key(4),
    note("alpha owner text", owner, {
      proposal: {
        text: "alpha replacement waiting",
        tags: [],
        links: [],
        at: "2026-10-18T00:00:00.000Z",
      },
    }),
    { expectRevision: 0 },
  );

  const shownOwner = await show(entry, services, { id: "device/note-1" });
  expect(shownOwner.note?.trust).toBe("owner");
  expect(
    blockSchema(
      "memory",
      "show.output.json",
    )(JSON.parse(JSON.stringify(shownOwner))),
  ).toEqual([]);
  const shownAgent = await show(entry, services, { id: "device/note-2" });
  expect(shownAgent.note?.trust).toBe("agent");
  const shownLegacy = await show(entry, services, { id: "device/note-3" });
  expect(shownLegacy.note?.trust).toBe("unreviewed");
  const pending = await show(entry, services, { id: "device/note-4" });
  expect(pending.note?.trust).toBe("owner");

  const found = await search(entry, services, { query: "alpha", limit: 50 });
  expect(
    blockSchema(
      "memory",
      "search.output.json",
    )(JSON.parse(JSON.stringify(found))),
  ).toEqual([]);
  expect(
    Object.fromEntries(found.hits.map((hit) => [hit.id, hit.trust])),
  ).toEqual({
    "device/note-1": "owner",
    "device/note-2": "agent",
    "device/note-3": "unreviewed",
    "device/note-4": "owner",
  });
  expect(found.hits.find((hit) => hit.id === "device/note-4")).toMatchObject({
    pendingProposal: true,
  });
});

test("a hit that serves pending proposal text is unreviewed, not the accepted tier", async () => {
  const { entry, state, services } = setup();
  state.put(
    key(1),
    note("alpha accepted", owner, {
      proposal: {
        text: "bravo waiting",
        tags: [],
        links: [],
        at: "2026-10-18T00:00:00.000Z",
      },
    }),
    { expectRevision: 0 },
  );
  for (const [query, trust, text] of [
    ["bravo", "unreviewed", "bravo waiting"],
    ["alpha", "owner", "alpha accepted"],
  ] as const) {
    const found = await search(entry, services, { query });
    expect(found.hits).toMatchObject([{ trust, snippet: { text } }]);
    expect((await search(entry, services, { query, trust })).matched).toBe(1);
  }
  expect(
    (await search(entry, services, { query: "bravo", trust: "owner" })).matched,
  ).toBe(0);
});

test("proposed rejected and withdrawn notes are unreviewed even when approval fields exist", async () => {
  const { entry, state, services } = setup();
  for (const [number, status, approval] of [
    [1, "proposed", owner],
    [2, "rejected", agent],
    [3, "withdrawn", owner],
  ] as const)
    state.put(key(number), note(`review ${status}`, approval, { status }), {
      expectRevision: 0,
    });

  for (const trust of ["owner", "agent"] as const) {
    const found = await search(entry, services, { query: "review", trust });
    expect(found.hits).toEqual([]);
    expect(found.matched).toBe(0);
  }
  const unreviewed = await search(entry, services, {
    query: "review",
    trust: "unreviewed",
  });
  expect(unreviewed.hits.map((hit) => hit.id)).toEqual([
    "device/note-3",
    "device/note-2",
    "device/note-1",
  ]);
  for (const id of ["device/note-1", "device/note-2", "device/note-3"])
    expect((await show(entry, services, { id })).note?.trust).toBe(
      "unreviewed",
    );
});

test("edited text after approval is unreviewed while an approved retained version keeps its tier", async () => {
  const { entry, state, services } = setup();
  state.put(key(1), note("approved alpha text", owner), { expectRevision: 0 });
  state.put(
    key(1),
    note("edited alpha text", undefined, {
      approval: owner,
      previous: [
        {
          revision: 1,
          text: "approved alpha text",
          at: "2026-10-18T00:00:00.000Z",
          approval: owner,
        },
      ],
    }),
    { expectRevision: 1 },
  );

  const current = await show(entry, services, { id: "device/note-1" });
  expect(current.note?.trust).toBe("unreviewed");
  expect(current.note?.text.text).toBe("edited alpha text");
  const retained = await show(entry, services, {
    id: "device/note-1",
    revision: 1,
  });
  expect(retained.note?.trust).toBe("owner");
  expect(retained.note?.text.text).toBe("approved alpha text");
  const found = await search(entry, services, { query: "alpha" });
  expect(found.hits).toHaveLength(1);
  expect(found.hits[0]).toMatchObject({
    id: "device/note-1",
    trust: "unreviewed",
  });
});

test("the trust filter selects before limit and paging and its absence keeps the baseline walk", async () => {
  const { entry, state, services } = setup();
  for (const number of [1, 2, 3])
    state.put(key(number), note("paging alpha", owner), {
      expectRevision: 0,
    });
  state.put(key(4), note("paging alpha"), { expectRevision: 0 });

  const baseline = await search(entry, services, {
    query: "paging alpha",
    limit: 1,
  });
  expect(baseline.hits.map((hit) => hit.id)).toEqual(["device/note-4"]);
  expect(baseline.matched).toBe(4);
  expect(baseline.scanned).toBe(4);

  const first = await search(entry, services, {
    query: "paging alpha",
    trust: "owner",
    limit: 2,
  });
  expect(first.hits.map((hit) => hit.id)).toEqual([
    "device/note-3",
    "device/note-2",
  ]);
  expect(first.matched).toBe(3);
  expect(first.scanned).toBe(3);
  expect(first.truncated).toBe(true);
  expect(first.next).toBeDefined();
  const second = await search(entry, services, {
    query: "paging alpha",
    trust: "owner",
    limit: 2,
    cursor: first.next,
  });
  expect(second.hits.map((hit) => hit.id)).toEqual(["device/note-1"]);
  expect(second.truncated).toBe(false);
});

test("moved notes keep the tier of the moved text and forgotten notes serve none", async () => {
  const entry = loadEntry("memory");
  const device = memoryState();
  const project = memoryState();
  const levels = {
    ...device,
    caller: "agent" as const,
    inProject: true,
    project: () =>
      Promise.resolve({
        identity: { id: "0123456789abcdef", name: "alpha" },
        state: project,
      }),
    peer: (ref: string) =>
      Promise.resolve({ status: "not_found" as const, ref }),
  };
  const services = { state: levels, levels };
  device.put(key(1), note("move alpha", owner), { expectRevision: 0 });
  const moved = (await entry["memory.move"]!({
    input: { id: "device/note-1", to: "project", expectRevision: 1 },
    services,
  })) as { to: string };
  const followed = await show(entry, services, { id: "device/note-1" });
  expect(followed).toMatchObject({
    status: "found",
    note: { id: moved.to, trust: "owner" },
  });
  const found = await search(entry, services, {
    query: "move alpha",
    trust: "owner",
  });
  expect(found.hits.map((hit) => hit.id)).toEqual([moved.to]);

  await entry["memory.forget"]!({
    input: { id: moved.to, approval: { by: "agent", reason: "done" } },
    services,
  });
  const forgotten = await show(entry, services, { id: moved.to });
  expect(forgotten.status).toBe("forgotten");
  expect(forgotten.note).toBeUndefined();
  const after = await search(entry, services, {
    query: "move alpha",
    trust: "owner",
  });
  expect(after.hits).toEqual([]);
});

test("restored notes are unreviewed regardless of import permission and search input validates trust", async () => {
  const { entry, services } = setup();
  await entry["memory.restore"]!({
    input: {
      format: "forge.memory.export/2",
      level: "device",
      approval: { by: "agent", reason: "Restore a reviewed fixture" },
      notes: [
        {
          id: "device/note-1",
          text: { kind: "untrusted", source: "fixture", text: "restore alpha" },
          tags: [],
          links: [],
        },
      ],
    },
    services,
  });
  expect(
    (await show(entry, services, { id: "device/note-1" })).note?.trust,
  ).toBe("unreviewed");

  const input = blockSchema("memory", "search.input.json");
  for (const trust of ["owner", "agent", "unreviewed"])
    expect(input({ query: "alpha", trust })).toEqual([]);
  expect(input({ query: "alpha", trust: "trusted" }).length).toBeGreaterThan(0);
});
