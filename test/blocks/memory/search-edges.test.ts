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
  const add = async (text: string, tags: string[] = ["fact"]) =>
    entry["memory.add"]!({
      input: { level: "device", text, tags },
      services,
    });
  const search = async (input: Record<string, unknown>) =>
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
});

test("memory search refuses level device combined with projects before opening any peer store", async () => {
  const { entry, state } = setup();
  const opened: string[] = [];
  const levels = {
    inProject: true,
    caller: "agent" as const,
    project: async () => undefined,
    peer: async (ref: string) => {
      opened.push(ref);
      return { status: "not_found" as const };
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
  expect((caught as { error?: { code?: string; message?: string } })?.error?.code).toBe(
    "INPUT_INVALID",
  );
  expect(
    (caught as { error?: { message?: string } })?.error?.message,
  ).toContain("omit level");
  expect(opened).toEqual([]);
});

