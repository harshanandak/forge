import { expect, setDefaultTimeout, test } from "bun:test";
import { loadEntry, memoryState } from "./lib.ts";

setDefaultTimeout(30_000);

const ONLY_OVERLAP = { conflictThreshold: 1000 };
const ANY_SCORE = { conflictThreshold: 0 };
const PAST = "2020-01-01T00:00:00Z";
const entry = loadEntry("memory");

type Seed = string | ({ text: string } & Record<string, unknown>);

const ids = (numbers: readonly number[]) =>
  numbers.map((number) => `device/note-${number}`).join(", ");
const duplicate = (number: number) =>
  `INPUT_INVALID: Note device/note-${number} says the same thing; revise it with id and expectRevision instead.`;
const conflict = (...numbers: number[]) =>
  `INPUT_INVALID: Notes ${ids(numbers)} cover the same topic. Pass replaces to retire them or coexistsWith to keep both. Either option needs a nonblank single-line reason.`;

async function adding(
  text: string,
  notes: readonly Seed[],
  config: object = {},
): Promise<string> {
  const state = memoryState();
  notes.forEach((note, index) =>
    state.put(
      `note/${String(index + 1).padStart(9, "0")}`,
      {
        tags: [],
        links: [],
        previous: [],
        scope: "general",
        ...(typeof note === "string" ? { text: note } : note),
      },
      { expectRevision: 0 },
    ),
  );
  state.put("meta/note-counter", { last: notes.length }, { expectRevision: 0 });
  try {
    const added = (await entry["memory.add"]!({
      input: { text, level: "device", scope: "general" },
      config,
      services: { state, levels: state },
    })) as { status: string };
    return added.status;
  } catch (cause) {
    const { error } = cause as { error: { code: string; message: string } };
    return `${error.code}: ${error.message}`;
  }
}

test.each([
  ["case", "Keep THE Falcon", "keep the falcon"],
  [
    "runs of space, tabs and newlines",
    "keep  the\t\nfalcon",
    "keep the falcon",
  ],
  ["surrounding space", "  keep the falcon\n", "keep the falcon"],
  ["a no-break space", "keep\u00a0the falcon", "keep the falcon"],
  ["only stopwords", "The", "the"],
  ["only punctuation", "?!", " ?! "],
  ["one emoji", "🚀", "🚀"],
  ["non-Latin case", "ДЕРЖАТЬ СОКОЛА", "держать сокола"],
  ["Japanese", "本番 デプロイ", "本番  デプロイ"],
])("folding ignores %s: the same text is a duplicate", async (_, old, text) => {
  expect(await adding(text, ["harbour", old], ONLY_OVERLAP)).toBe(duplicate(2));
});

test.each([
  ["a sign", "replicas >= 3", "replicas <= 3"],
  ["a final mark", "ship it now", "ship it now!"],
  ["a language suffix", "prefer c++", "prefer c#"],
  ["a decimal point", "wait 1.5 minutes", "wait 1 5 minutes"],
  ["a ligature", "ﬁle names", "file names"],
  ["full-width letters", "ＡＢＣ names", "abc names"],
  ["an emoji", "falcon 🚀", "falcon 🔥"],
])("%s keeps two texts apart, as a conflict", async (_, old, text) => {
  expect(await adding(text, [old], ONLY_OVERLAP)).toBe(conflict(1));
});

test("texts without words never overlap", async () => {
  expect(await adding("🚀🚀", ["🚀", "?!", "…"], ANY_SCORE)).toBe("added");
  expect(await adding("of", ["a", "the"], ANY_SCORE)).toBe("added");
  expect(await adding("x", ["y"], ANY_SCORE)).toBe("added");
});

const nouns = Array.from({ length: 20 }, (_, index) => `noun${index}x`);
const first = (count: number) => nouns.slice(0, count).join(" ");

test.each([
  ["exactly 0.9 (9 of 10)", 9, 10, conflict(1)],
  ["exactly 0.9 (18 of 20)", 18, 20, conflict(1)],
  ["just below 0.9 (17 of 19)", 17, 19, "added"],
  ["just below 0.9 (8 of 9)", 8, 9, "added"],
])("word overlap of %s", async (_, shared, total, expected) => {
  expect(await adding(first(total), [first(shared)], ONLY_OVERLAP)).toBe(
    expected,
  );
  expect(await adding(first(shared), [first(total)], ONLY_OVERLAP)).toBe(
    expected,
  );
});

test("overlap compares word sets, so repeats and order do not count", async () => {
  expect(await adding("red red blue", ["blue red"], ONLY_OVERLAP)).toBe(
    conflict(1),
  );
});

const matching = "falcon perch";
const unrelated = (count: number) =>
  Array.from({ length: count }, (_, index) => `filler${index}x word${index}x`);

test("the default score limit lies between 1.79 (8 notes) and 1.90 (9 notes)", async () => {
  expect(await adding("falcon sky", [matching, ...unrelated(7)])).toBe("added");
  expect(await adding("falcon sky", [matching, ...unrelated(8)])).toBe(
    conflict(1),
  );
});

test("a score equal to the limit is not a conflict", async () => {
  const notes = [matching, ...unrelated(8)];
  const score = (Math.log(1 + 8.5 / 1.5) * 2.2) / (1 + 1.2);
  expect(
    await adding("falcon sky", notes, { conflictThreshold: score + 1e-9 }),
  ).toBe("added");
  expect(await adding("falcon sky", notes, { conflictThreshold: score })).toBe(
    "added",
  );
  expect(
    await adding("falcon sky", notes, { conflictThreshold: score - 1e-9 }),
  ).toBe(conflict(1));
});

test("only the best three scores are named, best first", async () => {
  const notes = [
    "falcon a1x a2x a3x a4x a5x",
    "falcon b1x",
    "falcon c1x c2x c3x",
    "falcon falcon",
    "falcon d1x d2x",
  ];
  expect(await adding("falcon sky", notes, ANY_SCORE)).toBe(conflict(4, 2, 5));
});

test("equal scores name the newest notes first", async () => {
  const notes = ["one1x", "two2x", "three3x", "four4x", "five5x"].map(
    (word) => `falcon ${word}`,
  );
  expect(await adding("falcon sky", notes, ANY_SCORE)).toBe(conflict(5, 4, 3));
});

test("overlapping notes follow the best three in note order, each named once", async () => {
  const notes = [
    "falcon sky!",
    "falcon sky?",
    "falcon sky.",
    "falcon sky;",
    "falcon sky:",
  ];
  expect(await adding("falcon sky", notes, ANY_SCORE)).toBe(
    conflict(5, 4, 3, 1, 2),
  );
});

test("scoring drops contraction endings, stopwords and a plural s", async () => {
  const notes = (text: string) => [text, ...unrelated(8)];
  expect(await adding("the falcon’s sky", notes("falcons perch"))).toBe(
    conflict(1),
  );
  expect(await adding("gas sky", notes("ga perch"))).toBe("added");
  expect(await adding("the sky", notes("the perch"))).toBe("added");
  expect(await adding("c++ sky", notes("c# perch"))).toBe("added");
});

test("scoring covers non-Latin text and tags", async () => {
  expect(await adding("сокол небо", ["сокол гнездо", ...unrelated(8)])).toBe(
    conflict(1),
  );
  expect(
    await adding("falcon sky", [
      { text: "perch", tags: ["falcon"] },
      ...unrelated(8),
    ]),
  ).toBe(conflict(1));
});

test("the first duplicate wins over earlier conflicts", async () => {
  expect(
    await adding("falcon sky", ["falcon sky!", "Falcon sky", "falcon sky"]),
  ).toBe(duplicate(2));
});

test.each([
  ["expired", { validTo: PAST }],
  ["forgotten", { deleted: true }],
  ["in another scope", { scope: "app" }],
])("a note that is %s neither matches nor counts", async (_, fields) => {
  expect(await adding("falcon sky", [{ text: "falcon sky", ...fields }])).toBe(
    "added",
  );
  expect(
    await adding("falcon sky", [
      matching,
      ...unrelated(7),
      { text: "extra1x extra2x", ...fields },
    ]),
  ).toBe("added");
});

test("a replaced note is no topic match, still counts, and still overlaps", async () => {
  const replaced = (text: string) => [
    text,
    { text: "harbour lights", replaces: ["device/note-1"] },
  ];
  expect(await adding("falcon sky", replaced(matching), ANY_SCORE)).toBe(
    "added",
  );
  expect(await adding("falcon sky", replaced("falcon sky!"), ANY_SCORE)).toBe(
    conflict(1),
  );
  expect(
    await adding("harbour sky", [
      ...replaced("extra1x extra2x"),
      ...unrelated(7),
    ]),
  ).toBe(conflict(2));
});

test("a waiting proposal is matched beside its accepted text", async () => {
  const note = {
    text: "harbour lights",
    proposal: { text: "Falcon sky", tags: [], scope: "general", links: [] },
  };
  expect(await adding("falcon sky", [note], ONLY_OVERLAP)).toBe(duplicate(1));
  expect(await adding("harbour lights!", [note], ONLY_OVERLAP)).toBe(
    conflict(1),
  );
  expect(
    await adding(
      "falcon sky",
      [{ ...note, proposal: { ...note.proposal, scope: "app" } }],
      ONLY_OVERLAP,
    ),
  ).toBe("added");
});
