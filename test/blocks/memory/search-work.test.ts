import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  decisionItems,
  loadEntry,
  memoryState,
  ownerApproval,
  type Counts,
} from "./lib.ts";

interface SearchHit {
  id: string;
  score: number;
  trust: string;
  scope?: string;
  tags: string[];
  status?: string;
  pendingProposal?: boolean;
}

interface SearchResult {
  hits: SearchHit[];
  matched: number;
  scanned: number;
  truncated: boolean;
  next?: string;
}

function summarize(result: SearchResult) {
  return {
    hits: result.hits.map((hit) => ({
      id: hit.id,
      score: hit.score,
      trust: hit.trust,
      ...(hit.scope === undefined ? {} : { scope: hit.scope }),
      tags: hit.tags,
      ...(hit.status === undefined ? {} : { status: hit.status }),
      ...(hit.pendingProposal === undefined
        ? {}
        : { pendingProposal: hit.pendingProposal }),
    })),
    matched: result.matched,
    scanned: result.scanned,
    truncated: result.truncated,
    ...(result.next === undefined ? {} : { next: result.next }),
  };
}

const deviceCursor = (
  cursor: string,
  wanted: readonly string[],
  scope: string | null = null,
) =>
  `${createHash("sha256")
    .update(JSON.stringify([null, wanted, scope, null, null, "device"]))
    .digest("hex")
    .slice(0, 16)}:${cursor}`;

function resetCounts(counts: Counts) {
  for (const key of Object.keys(counts) as (keyof Counts)[]) counts[key] = 0;
}

function countingMap(tally: { sets: number }): unknown {
  class Counting extends Map<unknown, unknown> {
    override set(key: unknown, value: unknown): this {
      tally.sets += 1;
      return super.set(key, value);
    }
  }
  return Counting;
}

test("memory.search preserves exact hits, order, scores, counts, cursors and trust from main", async () => {
  const entry = loadEntry("memory");
  const state = memoryState(undefined, { caller: "human" });
  const services = { state, levels: state };
  const call = (op: string, input: object) =>
    Promise.resolve(entry[op]!({ input, services }));
  const add = (input: object) =>
    call("memory.add", { level: "device", ...input }) as Promise<{
      id: string;
    }>;

  const n1 = await add({
    text: "forge search window old guidance alpha beacon",
    scope: "forge",
    tags: ["fact"],
  });
  await add({
    text: "forge search window current guidance cobalt delta",
    scope: "forge",
    tags: ["fact"],
    replaces: [n1.id],
    reason: "replace old guidance",
  });
  const n3 = await add({
    text: "forge search deleted note ember fjord",
    scope: "forge",
    tags: ["fact"],
  });
  await call("memory.forget", { id: n3.id, approval: ownerApproval });
  await add({
    text: "forge search moved note granite harbor",
    scope: "forge",
    tags: ["fact"],
  });
  state.put(
    "note/000000004",
    {
      text: "",
      tags: [],
      links: [],
      previous: [],
      deleted: true,
      movedTo: "project/0123456789abcdef/note-1",
    },
    { expectRevision: 1 },
  );
  const n5 = await add({
    text: "forge search proposed owner rule ivory juniper",
    scope: "forge",
    tags: ["rule"],
  });
  const n6 = await add({
    text: "forge search accepted owner rule kestrel lantern",
    scope: "forge",
    tags: ["rule"],
    coexistsWith: [n5.id],
    reason: "distinct rule",
  });
  await call("memory.accept", {
    items: await decisionItems(call, [n6.id]),
    approval: ownerApproval,
  });
  await add({
    text: "forge search base note with meadow nectar",
    scope: "forge",
    tags: ["fact"],
  });
  const n7rec = state.get("note/000000007")!;
  state.put(
    "note/000000007",
    {
      ...(n7rec.value as object),
      proposal: {
        text: "forge search zephyr proposed text orchid prism",
        scope: "forge",
        tags: ["fact", "zephyrtag"],
        links: [],
        at: "2026-12-01T00:00:00.000Z",
      },
    },
    { expectRevision: n7rec.revision },
  );
  await add({
    text: "other scope forge search note quartz ridge",
    scope: "other",
    tags: ["fact"],
  });
  await add({
    text: "general scope forge search note sable topaz",
    scope: "general",
    tags: ["ops"],
  });
  const n10 = await add({
    text: "forge search older extra umber vortex",
    scope: "forge",
    tags: ["ops"],
  });
  const n11 = await add({
    text: "forge search older extra willow xylem",
    scope: "forge",
    tags: ["fact"],
    coexistsWith: [n10.id],
    reason: "distinct note",
  });
  await add({
    text: "forge search older extra yarrow zenith",
    scope: "forge",
    tags: ["fact"],
    replaces: [n10.id],
    coexistsWith: [n11.id],
    reason: "replace n10",
  });

  const expires =
    Date.parse(
      (state.get("note/000000001")!.value as { changedAt: string }).changedAt,
    ) +
    90 * 86_400_000;
  const search = async (input: object) =>
    summarize((await call("memory.search", input)) as SearchResult);

  expect(await search({ query: "forge search", limit: 3 })).toEqual({
    hits: [
      {
        id: "device/note-7",
        score: 0.102,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
        pendingProposal: true,
      },
      {
        id: "device/note-12",
        score: 0.1,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
      },
      {
        id: "device/note-11",
        score: 0.1,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
      },
    ],
    matched: 8,
    scanned: 10,
    truncated: true,
    next: deviceCursor("13:3", ["forge", "search"]) + "~" + expires,
  });

  const p1 = await search({
    query: "forge search",
    scope: "forge",
    limit: 2,
  });
  expect(p1).toEqual({
    hits: [
      {
        id: "device/note-7",
        score: 0.127,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
        pendingProposal: true,
      },
      {
        id: "device/note-12",
        score: 0.124,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
      },
    ],
    matched: 6,
    scanned: 8,
    truncated: true,
    next: deviceCursor("13:2", ["forge", "search"], "forge") + "~" + expires,
  });

  const p2 = await search({
    query: "forge search",
    scope: "forge",
    limit: 2,
    cursor: p1.next,
  });
  expect(p2).toEqual({
    hits: [
      {
        id: "device/note-11",
        score: 0.124,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
      },
    ],
    matched: 6,
    scanned: 8,
    truncated: true,
    next: deviceCursor("13:4", ["forge", "search"], "forge") + "~" + expires,
  });

  const p3 = await search({
    query: "forge search",
    scope: "forge",
    limit: 2,
    cursor: p2.next,
  });
  expect(p3).toEqual({
    hits: [
      {
        id: "device/note-6",
        score: 0.118,
        trust: "owner",
        scope: "forge",
        tags: ["rule"],
      },
      {
        id: "device/note-5",
        score: 0.118,
        trust: "unreviewed",
        scope: "forge",
        tags: ["rule"],
        status: "proposed",
      },
    ],
    matched: 6,
    scanned: 8,
    truncated: true,
    next: deviceCursor("13:6", ["forge", "search"], "forge") + "~" + expires,
  });

  expect(
    await search({ query: "forge search", tag: "ops", limit: 10 }),
  ).toEqual({
    hits: [
      {
        id: "device/note-9",
        score: 0.355,
        trust: "unreviewed",
        scope: "general",
        tags: ["ops"],
      },
    ],
    matched: 1,
    scanned: 2,
    truncated: false,
  });

  expect(
    await search({ query: "forge search", trust: "owner", limit: 10 }),
  ).toEqual({
    hits: [
      {
        id: "device/note-6",
        score: 0.575,
        trust: "owner",
        scope: "forge",
        tags: ["rule"],
      },
    ],
    matched: 1,
    scanned: 1,
    truncated: false,
  });

  expect(
    await search({ query: "forge search", trust: "unreviewed", limit: 10 }),
  ).toEqual({
    hits: [
      {
        id: "device/note-7",
        score: 0.113,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
        pendingProposal: true,
      },
      {
        id: "device/note-12",
        score: 0.111,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
      },
      {
        id: "device/note-11",
        score: 0.111,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
      },
      {
        id: "device/note-8",
        score: 0.105,
        trust: "unreviewed",
        scope: "other",
        tags: ["fact"],
      },
      {
        id: "device/note-5",
        score: 0.105,
        trust: "unreviewed",
        scope: "forge",
        tags: ["rule"],
        status: "proposed",
      },
      {
        id: "device/note-2",
        score: 0.105,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
      },
      {
        id: "device/note-9",
        score: 0.105,
        trust: "unreviewed",
        scope: "general",
        tags: ["ops"],
      },
    ],
    matched: 7,
    scanned: 9,
    truncated: false,
  });

  expect(await search({ query: "zephyr", scope: "forge", limit: 10 })).toEqual({
    hits: [
      {
        id: "device/note-7",
        score: 1.327,
        trust: "unreviewed",
        scope: "forge",
        tags: ["fact"],
        pendingProposal: true,
      },
    ],
    matched: 1,
    scanned: 8,
    truncated: false,
  });

  expect(await search({ query: "", scope: "forge", limit: 10 })).toEqual({
    hits: [],
    matched: 0,
    scanned: 8,
    truncated: false,
  });
}, 30_000);

test("memory.search skips non-query term entries and avoids redundant replacer reads", async () => {
  const tally = { sets: 0 };
  const entry = loadEntry("memory", undefined, { Map: countingMap(tally) });
  const state = memoryState();
  const services = { state, levels: state };
  const total = 1200;
  for (let number = 1; number <= total; number += 1) {
    const replaces =
      number > 10 && number % 12 === 0
        ? [`device/note-${number - 1}`]
        : undefined;
    const words = Array.from(
      { length: 40 },
      (_, i) => `word${(number * 13 + i) % 500}`,
    ).join(" ");
    state.put(
      `note/${String(number).padStart(9, "0")}`,
      {
        text: `alpha target ${words}`,
        scope: number % 2 === 0 ? "forge" : "other",
        tags: ["fact"],
        links: [],
        previous: [],
        ...(replaces ? { replaces } : {}),
      },
      { expectRevision: 0 },
    );
    if (replaces) {
      state.put(
        `replaced-by/${String(number - 1).padStart(9, "0")}/${String(number).padStart(9, "0")}`,
        number,
        { expectRevision: 0 },
      );
    }
  }
  state.put("meta/note-counter", { last: total }, { expectRevision: 0 });

  resetCounts(state.counts);
  tally.sets = 0;
  const p1 = (await entry["memory.search"]!({
    input: { query: "alpha", scope: "forge", limit: 5 },
    services,
  })) as SearchResult;
  expect(p1.hits).toHaveLength(5);
  expect(state.counts.get).toBe(0);
  expect(state.counts.list).toBe(1);
  expect(tally.sets).toBeLessThan(2000);

  resetCounts(state.counts);
  const p2 = (await entry["memory.search"]!({
    input: { query: "alpha", scope: "forge", limit: 5, cursor: p1.next },
    services,
  })) as SearchResult;
  expect(p2.hits).toHaveLength(5);
  expect(state.counts.get).toBe(0);

  resetCounts(state.counts);
  tally.sets = 0;
  const empty = (await entry["memory.search"]!({
    input: { query: "", scope: "forge", limit: 5 },
    services,
  })) as SearchResult;
  expect(empty.hits).toEqual([]);
  expect(empty.matched).toBe(0);
  expect(empty.scanned).toBe(500);
  expect(state.counts.get).toBe(0);
  expect(state.counts.list).toBe(1);
  expect(tally.sets).toBeLessThan(20);

  resetCounts(state.counts);
  const noMatchP2 = (await entry["memory.search"]!({
    input: {
      query: "nonexistenttermxyz",
      scope: "forge",
      limit: 5,
      cursor: deviceCursor("1201:5", ["nonexistenttermxyz"], "forge"),
    },
    services,
  })) as SearchResult;
  expect(noMatchP2.hits).toEqual([]);
  expect(state.counts.get).toBe(0);
  expect(state.counts.list).toBe(1);
}, 60_000);

test("memory.search still hides a scored note replaced by a newer out-of-window note", async () => {
  const entry = loadEntry("memory");
  const state = memoryState();
  const services = { state, levels: state };
  const total = 1005;
  for (let number = 1; number <= total; number += 1) {
    const text =
      number === 1
        ? "rareneedle original note"
        : number === 1005
          ? "replacement outside first window"
          : `filler word${number}`;
    const replaces = number === 1005 ? ["device/note-1"] : undefined;
    state.put(
      `note/${String(number).padStart(9, "0")}`,
      {
        text,
        scope: "forge",
        tags: ["fact"],
        links: [],
        previous: [],
        ...(replaces ? { replaces } : {}),
      },
      { expectRevision: 0 },
    );
    if (replaces) {
      state.put(
        `replaced-by/${String(1).padStart(9, "0")}/${String(number).padStart(9, "0")}`,
        number,
        { expectRevision: 0 },
      );
    }
  }
  state.put("meta/note-counter", { last: total }, { expectRevision: 0 });

  resetCounts(state.counts);
  const oldWindow = (await entry["memory.search"]!({
    input: {
      query: "rareneedle",
      scope: "forge",
      cursor: deviceCursor("6:0", ["rareneedle"], "forge"),
    },
    services,
  })) as SearchResult;
  expect(oldWindow.hits).toEqual([]);
  expect(oldWindow.matched).toBe(0);
  expect(state.counts.get).toBe(1);
}, 60_000);

test("memory.search orders equal scores across stores by creation time, source prefix, then note number", async () => {
  const entry = loadEntry("memory");
  const crypto = {
    randomUUID: () => "00000000-0000-4000-8000-000000000000",
    sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
  };
  const putNote = (
    store: ReturnType<typeof memoryState>,
    number: number,
    text: string,
    createdAt: string,
  ) => {
    store.put(
      `note/${String(number).padStart(9, "0")}`,
      { text, tags: ["fact"], links: [], previous: [], createdAt },
      { expectRevision: 0 },
    );
  };
  const device = memoryState();
  const alpha = memoryState();
  const beta = memoryState();
  putNote(device, 1, "tiebreak shared term", "2026-10-20T12:00:00Z");
  putNote(alpha, 5, "tiebreak shared term", "2026-10-20T06:00:00.000Z");
  putNote(beta, 2, "tiebreak shared term", "2026-10-20T17:30:00+05:30");

  const stores = new Map([
    ["alpha", { id: "aaaaaaaaaaaaaaaa", name: "alpha", state: alpha }],
    ["beta", { id: "bbbbbbbbbbbbbbbb", name: "beta", state: beta }],
  ]);
  const levels = {
    inProject: false,
    caller: "agent" as const,
    project: () => Promise.resolve(undefined),
    peer: (ref: string) => {
      const found = stores.get(ref);
      return Promise.resolve(
        found
          ? {
              status: "found" as const,
              identity: { id: found.id, name: found.name },
              state: found.state,
            }
          : { status: "not_found" as const },
      );
    },
  };
  const search = (input: Record<string, unknown>) =>
    entry["memory.search"]!({
      input,
      services: { state: device, levels, crypto },
    }) as Promise<SearchResult>;

  const expected = [
    "device/note-1",
    "project/bbbbbbbbbbbbbbbb/note-2",
    "project/aaaaaaaaaaaaaaaa/note-5",
  ];
  const forward = await search({
    query: "tiebreak",
    projects: ["alpha", "beta"],
  });
  const reversed = await search({
    query: "tiebreak",
    projects: ["beta", "alpha"],
  });
  expect(forward.hits.map((hit) => hit.id)).toEqual(expected);
  expect(reversed.hits.map((hit) => hit.id)).toEqual(expected);
  expect(new Set(forward.hits.map((hit) => hit.score)).size).toBe(1);

  const page1 = await search({
    query: "tiebreak",
    projects: ["alpha", "beta"],
    limit: 1,
  });
  const page2 = await search({
    query: "tiebreak",
    projects: ["alpha", "beta"],
    limit: 1,
    cursor: page1.next,
  });
  expect(page1.hits.map((hit) => hit.id)).toEqual(expected.slice(0, 1));
  expect(page2.hits.map((hit) => hit.id)).toEqual(expected.slice(1, 2));
}, 30_000);
test("deleting the first hit invalidates the next offset", async () => {
  const state = memoryState();
  const entry = loadEntry("memory");
  const services = {
    state: { ...state, namespaceRevision: () => state.counts.puttedRecords },
    levels: state,
  };
  const query = { query: "marble", level: "device", limit: 1 };
  const search = async (cursor?: string) =>
    (await entry["memory.search"]!({
      input: { ...query, cursor },
      config: {},
      services,
    })) as { hits: { id: string }[]; next: string };
  for (let i = 1; i <= 3; i++)
    state.put(
      "note/00000000" + i,
      { text: "marble", tags: ["fact"], links: [], previous: [] },
      { expectRevision: 0 },
    );
  const first = await search();
  expect(first.next).toBeDefined();
  const number = first.hits[0]!.id.split("-").at(-1);
  state.put(
    "note/00000000" + number,
    { text: "", tags: [], links: [], previous: [], deleted: true },
    { expectRevision: 1 },
  );
  await expect(search(first.next)).rejects.toMatchObject({
    error: { code: "INPUT_INVALID" },
  });
}, 30000);

test("an edit between FTS lookup and rehydration retries the search", async () => {
  const state = memoryState();
  const entry = loadEntry("memory");
  const write = (text: string, expectRevision: number) =>
    state.put(
      "note/000000001",
      { text, tags: ["fact"], links: [], previous: [] },
      { expectRevision },
    );
  write("marble", 0);
  let reads = 0;
  const searchIndex = {
    query() {
      reads++;
      if (reads === 1) write("granite", 1);
      return Promise.resolve({
        status: "ok",
        hits:
          reads === 1
            ? [{ number: 1, score: 1, current: true, pending: false }]
            : [],
        maxNumber: 1,
        hasMore: false,
      });
    },
  };
  const result = await entry["memory.search"]!({
    input: { level: "device", query: "marble" },
    config: {},
    services: {
      state: { ...state, namespaceRevision: () => state.counts.puttedRecords },
      levels: state,
      searchIndex,
    },
  });
  expect(result).toMatchObject({ hits: [] });
  expect(reads).toBe(2);
}, 30000);
test("an FTS offset expires with the earliest matching note", async () => {
  const state = memoryState();
  let now = 100;
  const entry = loadEntry("memory", undefined, {
    Date: class extends Date {
      static override now() {
        return now;
      }
    },
  });
  const hits = [3, 2, 1].map((number) => ({
    number,
    score: 1,
    current: true,
    pending: false,
  }));
  for (const { number } of hits)
    state.put(
      "note/00000000" + number,
      {
        text: "marble",
        tags: ["fact"],
        links: [],
        previous: [],
        ...(number === 3 ? { validTo: new Date(200).toISOString() } : {}),
      },
      { expectRevision: 0 },
    );
  let available = true;
  const searchIndex = {
    query: () =>
      Promise.resolve(
        !available
          ? { status: "unavailable" }
          : { status: "ok", hits, maxNumber: 3, hasMore: false },
      ),
  };
  const search = async (cursor?: string) =>
    (await entry["memory.search"]!({
      input: { query: "marble", level: "device", limit: 1, cursor },
      services: { state, levels: state, searchIndex },
      config: {},
    })) as { next: string };
  const page = await search();
  expect(page.next).toBeDefined();
  available = false;
  await expect(search(page.next)).rejects.toMatchObject({
    error: { code: "INPUT_INVALID" },
  });
  available = true;
  now = 200;
  await expect(search(page.next)).rejects.toMatchObject({
    error: { code: "INPUT_INVALID" },
  });
}, 30000);

test("a gap in dense FTS hits still takes one range read and excludes the gap", async () => {
  const state = memoryState();
  for (const number of [1, 2, 3, 4])
    state.put(
      "note/00000000" + number,
      { text: "marble", tags: ["fact"], links: [], previous: [] },
      { expectRevision: 0 },
    );
  const hits = [1, 4, 3].map((number) => ({
    number,
    score: 5 - number,
    current: true,
    pending: false,
  }));
  const result = (await loadEntry("memory")["memory.search"]!({
    input: { level: "device", query: "marble" },
    config: {},
    services: {
      state,
      levels: state,
      searchIndex: {
        query: () =>
          Promise.resolve({
            status: "ok",
            hits,
            scanned: 4,
            maxNumber: 4,
            hasMore: false,
          }),
      },
    },
  })) as SearchResult;
  expect(result.hits.map((hit) => hit.id)).toEqual([
    "device/note-1",
    "device/note-3",
    "device/note-4",
  ]);
  expect(state.counts).toMatchObject({ list: 1, listedRecords: 4, get: 0 });
}, 30000);
