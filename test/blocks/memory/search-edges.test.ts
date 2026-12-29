import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { loadEntry, memoryState } from "./lib.ts";

setDefaultTimeout(30_000);

const crypto = {
  randomUUID: () => "00000000-0000-4000-8000-000000000000",
  sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
};

function setup() {
  const entry = loadEntry("memory");
  const state = memoryState();
  const services = { state, levels: state, crypto };
  const add = (text: string, tags: string[] = ["fact"]) =>
    entry["memory.add"]!({
      input: { level: "device", text, tags },
      services,
    });
  const search = (input: Record<string, unknown>) =>
    entry["memory.search"]!({
      input,
      services,
    }) as Promise<{
      hits: { id: string; snippet: { text: string } }[];
      matched: number;
      scanned: number;
      next?: string;
    }>;
  return { entry, state, services, add, search };
}

test("memory search finds one-character CJK, letter and digit terms while dropping stop words a and i", async () => {
  const { add, search } = setup();
  await add("水 is water in Japanese");
  await add("C programming language reference");
  await add("Level 7 cache tuning notes");
  await add("Alpha bravo charlie");

  const cjk = await search({ query: "水" });
  expect(cjk.matched).toBe(1);
  expect(cjk.hits[0]?.snippet.text).toContain("水");

  const letter = await search({ query: "C" });
  expect(letter.matched).toBe(1);
  expect(letter.hits[0]?.snippet.text).toContain("C programming");

  const digit = await search({ query: "7" });
  expect(digit.matched).toBe(1);
  expect(digit.hits[0]?.snippet.text).toContain("Level 7");

  const stopA = await search({ query: "a" });
  expect(stopA.matched).toBe(0);

  const stopI = await search({ query: "i" });
  expect(stopI.matched).toBe(0);

  await add("It's the owner's rule and we don't skip it");
  for (const query of ["what's bravo", "can’t bravo"])
    expect((await search({ query })).matched).toBe(1);
  expect((await search({ query: "'C'" })).matched).toBe(1);
});

test("memory search refuses level device combined with projects before opening any peer store", async () => {
  const { entry, state } = setup();
  const opened: string[] = [];
  const levels = {
    inProject: true,
    caller: "agent" as const,
    project: () => Promise.resolve(undefined),
    peer: (ref: string) => {
      opened.push(ref);
      return Promise.resolve({ status: "not_found" as const });
    },
  };
  let caught: unknown;
  try {
    await entry["memory.search"]!({
      input: { query: "note", level: "device", projects: ["other-project"] },
      services: { state, levels, crypto },
    });
  } catch (error) {
    caught = error;
  }
  expect(
    (caught as { error?: { code?: string; message?: string } })?.error?.code,
  ).toBe("INPUT_INVALID");
  expect(
    (caught as { error?: { message?: string } })?.error?.message,
  ).toContain("omit level");
  expect(opened).toEqual([]);
});

test("memory search binds cursor to source set and order and refuses old-format cursors", async () => {
  const { entry, state } = setup();
  const peerA = memoryState();
  const peerB = memoryState();
  const peerC = memoryState();
  const stores = new Map([
    ["alpha", { id: "aaaaaaaaaaaaaaaa", name: "alpha", state: peerA }],
    ["beta", { id: "bbbbbbbbbbbbbbbb", name: "beta", state: peerB }],
    ["gamma", { id: "cccccccccccccccc", name: "gamma", state: peerC }],
  ]);
  for (const [name, store] of stores) {
    for (let i = 0; i < 2; i += 1) {
      await entry["memory.add"]!({
        input: { level: "device", text: `cursorbind ${name} note ${i}` },
        services: { state: store.state, levels: store.state, crypto },
      });
    }
  }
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
      services: { state, levels, crypto },
    }) as Promise<{ next?: string; hits: unknown[] }>;
  const first = await search({
    query: "cursorbind",
    projects: ["alpha", "beta"],
    limit: 1,
  });
  expect(first.next).toBeDefined();
  expect(first.next).not.toContain("alpha");
  expect(first.next).not.toContain("beta");
  expect(first.next).not.toContain("aaaaaaaaaaaaaaaa");
  const sameSet = await search({
    query: "cursorbind",
    projects: ["alpha", "beta"],
    limit: 1,
    cursor: first.next,
  });
  expect(sameSet.hits).toHaveLength(1);
  for (const bad of [
    {
      query: "cursorbind",
      projects: ["alpha", "gamma"],
      limit: 1,
      cursor: first.next,
    },
    {
      query: "cursorbind",
      projects: ["beta", "alpha"],
      limit: 1,
      cursor: first.next,
    },
    {
      query: "cursorbind",
      projects: ["alpha", "beta"],
      limit: 1,
      cursor: "3.3.3:1",
    },
  ]) {
    let caught: unknown;
    try {
      await search(bad);
    } catch (error) {
      caught = error;
    }
    const err = (caught as { error?: { code?: string; message?: string } })
      ?.error;
    expect(err?.code).toBe("INPUT_INVALID");
    expect(err?.message).toContain("This cursor belongs to a different search");
  }
});

test("decision propose and supersede refuse numbers wider than idPattern before writing anything", async () => {
  const { entry, state } = setup();
  const services = { state, levels: state, crypto };
  const proposeConfig = { decisions: { idPattern: "D-N", highest: 9 } };
  let proposeErr: unknown;
  try {
    await entry["decision.propose"]!({
      input: { title: "Overflow propose", text: "Should not write" },
      config: proposeConfig,
      services,
    });
  } catch (error) {
    proposeErr = error;
  }
  expect(
    (proposeErr as { error?: { code?: string; message?: string } })?.error
      ?.code,
  ).toBe("INPUT_INVALID");
  expect(
    (proposeErr as { error?: { message?: string } })?.error?.message,
  ).toContain("wider pattern");
  expect(state.get("meta/decision-counter")).toBeUndefined();

  const ok = (await entry["decision.propose"]!({
    input: { title: "Max single digit", text: "Fits D-N" },
    config: { decisions: { idPattern: "D-N", highest: 8 } },
    services,
  })) as { id: string; revision: number };
  expect(ok.id).toBe("D-9");
  await entry["decision.adopt"]!({
    input: {
      id: "D-9",
      expectRevision: ok.revision,
      approval: { by: "owner", quote: "Adopt D-9" },
    },
    services,
  });

  let supersedeErr: unknown;
  try {
    await entry["decision.supersede"]!({
      input: {
        id: "D-9",
        expectRevision: ok.revision + 1,
        title: "Overflow supersede",
        text: "Should not write",
        approval: { by: "owner", quote: "Try supersede" },
      },
      config: { decisions: { idPattern: "D-N" } },
      services,
    });
  } catch (error) {
    supersedeErr = error;
  }
  expect(
    (supersedeErr as { error?: { code?: string; message?: string } })?.error
      ?.code,
  ).toBe("INPUT_INVALID");
  expect(
    (supersedeErr as { error?: { message?: string } })?.error?.message,
  ).toContain("wider pattern");
  expect(
    (state.get("meta/decision-counter")?.value as { last: number })?.last,
  ).toBe(9);
  const shown = (await entry["decision.show"]!({
    input: { id: "D-9" },
    services,
  })) as { status: string };
  expect(shown.status).toBe("adopted");
});

test("a decision id keeps a prefix that contains N and measures only the trailing digits", async () => {
  const { entry, state } = setup();
  const propose = (highest: number) =>
    entry["decision.propose"]!({
      input: { title: `After ${highest}`, text: "Prefix with N" },
      config: { decisions: { idPattern: "NOTE-N", highest } },
      services: { state, levels: state, crypto },
    });
  expect(await propose(0)).toMatchObject({ id: "NOTE-1" });
  let caught: unknown;
  try {
    await propose(9);
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ error: { code: "INPUT_INVALID" } });
});

test("topic coverage outranks repetition and exact phrases outrank reordered words", async () => {
  const { state, search } = setup();
  const queries = [
    "slack broke failed",
    "cache write timeout",
    "invoice export stalled",
    "mobile login blocked",
    "calendar sync delayed",
    "image upload denied",
    "runner queue full",
    "proxy route missing",
    "editor save frozen",
    "backup restore slow",
    "email delivery bounced",
    "printer spool jammed",
  ];
  let number = 0;
  const seed = (text: string) =>
    state.put(
      "note/" + String(++number).padStart(9, "0"),
      { text, tags: [], links: [], previous: [] },
      { expectRevision: 0 },
    );
  for (const [index, query] of queries.entries()) {
    const [topic, action, symptom] = query.split(" ");
    seed(
      `Incident report from the afternoon shift with detailed reproduction steps and a workaround for ${query} after maintenance`,
    );
    seed(
      index % 2
        ? `${topic} ${action} ${action}`
        : `${symptom} ${action} ${topic}`,
    );
    if (index % 2 === 0) seed(`checkout ${symptom} ${symptom} ${symptom}`);
  }
  const missed = [];
  for (const query of queries) {
    const { hits } = await search({ query });
    if (!hits[0]?.snippet.text.includes(query)) missed.push(query);
  }
  expect(missed).toEqual([]);
}, 30_000);
