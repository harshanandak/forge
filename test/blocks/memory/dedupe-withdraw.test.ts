import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  blockSchema,
  decisionItems,
  done,
  loadEntry,
  memoryState,
  openHarness,
  ownerApproval,
  type Harness,
} from "./lib.ts";

setDefaultTimeout(30_000);

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

interface Note {
  status?: string;
  tags: string[];
  text: { text: string };
  proposal?: { text: { text: string } };
  rejectedProposals?: {
    text: { text: string };
    withdrawn?: { by: string; reason: { text: string } };
  }[];
  revision: number;
}
interface Reply {
  status: string;
  id: string;
  notice?: string;
  similarTo?: string[];
  note: Note;
  results: { id: string; status: string }[];
}
interface Rules {
  text: { text: string };
  receipt: { selected: { id: string }[]; proposed?: { count: number } };
}
function setup(config: object = {}) {
  const entry = loadEntry("memory");
  const state = memoryState();
  const services = { state, levels: state };
  const call = <T = Reply>(op: string, input: unknown) =>
    entry[op]!({ input, services, config }) as Promise<T>;
  const rules = () => call<Rules>("memory.rules", { notes: true });
  return { call, rules };
}
type Call = ReturnType<typeof setup>["call"];
const duplicate = (id: string) => ({
  error: {
    message: `Note ${id} says the same thing; revise it with id and expectRevision instead.`,
  },
});
const choice = {
  error: { message: expect.stringContaining("Pass replaces") as unknown },
};
const propose = (call: Call, text: string, extra: object = {}) =>
  call("memory.add", { level: "device", text, tags: ["rule"], ...extra });
async function accept(call: Call, ids: string[]) {
  return call("memory.accept", {
    items: await decisionItems(call, ids),
    approval: ownerApproval,
  });
}
const withdraw = (call: Call, id: string, revision: number, reason = "dup") =>
  call("memory.withdraw", { items: [{ id, revision }], reason });

// Ten distinct words; dropping one leaves 9 shared of 10 in the union: exactly the similarity threshold.
const TEN = "alpha bravo charlie delta echo foxtrot golf hotel india juliet";
// Eighteen distinct words; swapping one leaves 17 shared of 19 in the union: just under it.
const EIGHTEEN = Array.from({ length: 18 }, (_, i) => `word${i + 1}x`);

test("five adds of the same owner rule make one proposal and four duplicate refusals", async () => {
  const { call, rules } = setup();
  const text = "Reviewers approve direction, never implementation details.";
  const first = await propose(call, text);
  expect(first.status).toBe("added");
  for (let i = 0; i < 4; i += 1) {
    await expect(propose(call, text)).rejects.toMatchObject(
      duplicate(first.id),
    );
  }
  expect((await rules()).receipt.proposed?.count).toBe(1);
  // No number was spent on the refused adds.
  const other = await propose(call, "A clearly different rule about releases.");
  expect(other.status).toBe("added");
  expect(other.id).toBe("device/note-2");
});

test("a clearly different rule still creates its own proposal", async () => {
  const { call, rules } = setup();
  await propose(call, "Always write the test first.");
  const other = await propose(call, "Merge only when hosted CI is green.");
  expect(other.status).toBe("added");
  expect((await rules()).receipt.proposed?.count).toBe(2);
});

test("case and spacing are duplicates but punctuation requires a choice", async () => {
  const { call } = setup();
  const first = await propose(call, "Write the test first.");
  await expect(
    propose(call, "  WRITE    the   test first.  "),
  ).rejects.toMatchObject(duplicate(first.id));
  await expect(propose(call, "Write the test, first!!")).rejects.toMatchObject(
    choice,
  );
});

const OPPOSITE_PAIRS = [
  ["Require replicas >= 3", "Require replicas <= 3"],
  ["Keep storage at -5 C", "Keep storage at +5 C"],
  ["Don't merge on red", "Do merge on red"],
] as const;

test("sign-only differences require a reason and an explicit choice", async () => {
  for (const [one, two] of OPPOSITE_PAIRS.slice(0, 2)) {
    for (const action of ["coexistsWith", "replaces"]) {
      const { call } = setup({
        approval: { ownerTags: [] },
        conflictThreshold: 1000,
      });
      const first = await propose(call, one, { tags: [] });
      await expect(propose(call, two, { tags: [] })).rejects.toMatchObject(
        choice,
      );
      const option = { tags: [], [action]: [first.id] };
      await expect(propose(call, two, option)).rejects.toMatchObject(choice);
      await propose(call, two, {
        ...option,
        reason: "Changed limits",
      });
      const served = JSON.stringify(
        await call("memory.search", {
          query: one.includes("replicas") ? "replicas" : "storage",
        }),
      );
      expect(served).toContain(two);
      expect(served.includes(one)).toBe(action === "coexistsWith");
    }
  }
});

test("a proposal below the overlap and topic thresholds is kept", async () => {
  for (const [one, two] of OPPOSITE_PAIRS.slice(2)) {
    const { call, rules } = setup();
    const first = await propose(call, one);
    await accept(call, [first.id]);
    const second = await propose(call, two);
    expect(second.status).toBe("added");
    expect(second.id).not.toBe(first.id);
    expect(second.note.status).toBe("proposed");
    expect((await rules()).receipt.proposed?.count).toBe(1);
  }
});

test("texts that differ in a sign, symbol or word are separate proposals on edit", async () => {
  for (const [one, two] of OPPOSITE_PAIRS) {
    // A pending note edited to the other text.
    const pendingSide = setup();
    const first = await propose(pendingSide.call, one);
    await accept(pendingSide.call, [first.id]);
    const pending = await propose(
      pendingSide.call,
      "An unrelated rule about releases.",
    );
    const moved = await pendingSide.call("memory.add", {
      id: pending.id,
      text: two,
    });
    expect(moved.status).toBe("updated");
    expect(moved.note.text.text).toBe(two);
    // An accepted note edited to the other text gets a pending revision.
    const activeSide = setup();
    const kept = await propose(activeSide.call, one);
    await accept(activeSide.call, [kept.id]);
    const active = await propose(
      activeSide.call,
      "Another unrelated rule about naming.",
    );
    await accept(activeSide.call, [active.id]);
    const revised = await activeSide.call("memory.add", {
      id: active.id,
      text: two,
    });
    expect(revised.status).toBe("updated");
    expect(revised.note.proposal?.text.text).toBe(two);
  }
});

test("an exact copy of an active rule is refused", async () => {
  const { call } = setup();
  const first = await propose(call, "Write the test first.");
  await accept(call, [first.id]);
  await expect(propose(call, "write the test first.")).rejects.toMatchObject(
    duplicate(first.id),
  );
});

test("add refuses at the 0.9 overlap boundary and keeps wording below it with a reason", async () => {
  const { call, rules } = setup();
  const base = await propose(call, TEN);
  expect(base.similarTo).toBeUndefined();
  const minusOne = TEN.split(" ").slice(0, 9).join(" ");
  await expect(propose(call, minusOne)).rejects.toMatchObject(choice);
  const minusTwo = TEN.split(" ").slice(0, 8).join(" ");
  const reason = "Both spellings are needed for this fixture";
  expect(
    (await propose(call, minusTwo, { coexistsWith: [base.id], reason }))
      .similarTo,
  ).toBeUndefined();

  const long = await propose(call, EIGHTEEN.join(" "));
  const swapped = [...EIGHTEEN.slice(0, 17), "newword"].join(" ");
  const under = await propose(call, swapped, {
    coexistsWith: [long.id],
    reason,
  });
  expect(under.status).toBe("added");
  expect(under.similarTo).toBeUndefined();
  await expect(
    propose(call, EIGHTEEN.slice(0, 17).join(" ")),
  ).rejects.toMatchObject(choice);
  expect((await rules()).receipt.proposed?.count).toBe(4);
});

test("the same words in another order are refused on add", async () => {
  const { call, rules } = setup();
  const first = await propose(
    call,
    "Always encrypt backups; never delete originals.",
  );
  await accept(call, [first.id]);
  await expect(
    propose(call, "Always delete originals; never encrypt backups."),
  ).rejects.toMatchObject(choice);
  const served = await rules();
  expect(served.text.text).toContain("Always encrypt backups");
  expect(served.text.text).not.toContain("Always delete originals");
  expect(served.receipt.proposed).toBeUndefined();
});

test("all tags are checked within each scope", async () => {
  const { call } = setup();
  expect(
    (await propose(call, "Write the test first.", { scope: "one" })).status,
  ).toBe("added");
  expect(
    (await propose(call, "Write the test first.", { scope: "two" })).status,
  ).toBe("added");
  const plain = (text: string) =>
    call("memory.add", { level: "device", text, tags: ["fact"] });
  const first = await plain("Write the test first.");
  expect(first.status).toBe("added");
  await expect(plain("Write the test first.")).rejects.toMatchObject(
    duplicate(first.id),
  );
});

test("an edit that would repeat another owner note is not proposed", async () => {
  const { call, rules } = setup();
  const rule = await propose(call, "Write the test first.");
  await accept(call, [rule.id]);
  const plain = await call("memory.add", {
    level: "device",
    text: "Read the release checklist.",
    tags: ["fact"],
  });
  const edited = await call("memory.add", {
    id: plain.id,
    text: "write the test first.",
    tags: ["rule"],
  });
  expect(edited).toMatchObject({ status: "exists", id: rule.id });
  const shown = await call("memory.show", { id: plain.id });
  expect(shown.note.proposal).toBeUndefined();
  expect(shown.note.tags).toEqual(["fact"]);
  expect((await rules()).receipt.proposed).toBeUndefined();
});

test("an edit never turns another note into a second proposal of an owner note's exact text", async () => {
  const { call } = setup();
  const rule = await propose(call, "Write the test first.");
  const pending = await propose(call, "Merge on green CI.");
  const edited = await call("memory.add", {
    id: pending.id,
    text: "WRITE THE TEST   FIRST.",
  });
  expect(edited).toMatchObject({ status: "exists", id: rule.id });
  const kept = await call("memory.show", { id: pending.id });
  expect(kept.note.text.text).toBe("Merge on green CI.");
  expect(kept.note.status).toBe("proposed");

  const withdrawn = await propose(call, "Review before merging.");
  await withdraw(call, withdrawn.id, withdrawn.note.revision);
  expect(
    await call("memory.add", {
      id: withdrawn.id,
      text: "Write the test first.",
    }),
  ).toMatchObject({ status: "exists", id: rule.id });
  expect((await call("memory.show", { id: withdrawn.id })).note.status).toBe(
    "withdrawn",
  );

  const rejected = await propose(call, "Ship small changes.");
  await call("memory.reject", {
    items: await decisionItems(call, [rejected.id]),
    approval: ownerApproval,
  });
  expect(
    await call("memory.add", {
      id: rejected.id,
      text: "WRITE THE TEST FIRST.",
    }),
  ).toMatchObject({ status: "exists", id: rule.id });
  expect((await call("memory.show", { id: rejected.id })).note.status).toBe(
    "rejected",
  );
});

test("a scope-only edit of a pending rule never makes a second proposal of another note's text", async () => {
  const { call } = setup();
  const first = await propose(call, "Write the test first.", { scope: "one" });
  const other = await propose(call, "Write the test first.", { scope: "two" });
  expect(other.status).toBe("added");
  const moved = await call("memory.add", {
    id: other.id,
    text: "Write the test first.",
    scope: "one",
  });
  expect(moved).toMatchObject({ status: "exists", id: first.id });
  const kept = await call("memory.show", { id: other.id });
  expect(kept.note.status).toBe("proposed");
  expect((kept.note as { scope?: string }).scope).toBe("two");
});

test("every notice stays inside the add output limit in the worst case", async () => {
  // The longest custom owner tag, project ids with 9-digit numbers, and two similar notes.
  const tag = "a".repeat(40);
  const config = { approval: { ownerTags: [tag] }, conflictThreshold: 100 };
  const entry = loadEntry("memory");
  const device = memoryState();
  const store = memoryState();
  store.put("meta/note-counter", { last: 99_999_999 }, { expectRevision: 0 });
  const services = {
    state: device,
    levels: {
      ...device,
      caller: "agent" as const,
      inProject: true,
      project: () =>
        Promise.resolve({
          identity: { id: "0123456789abcdef", name: "app" },
          state: store,
        }),
      peer: (ref: string) =>
        Promise.resolve({ status: "not_found" as const, ref }),
    },
  };
  const call = (input: object) =>
    entry["memory.add"]!({ input, config, services }) as Promise<Reply>;
  const valid = blockSchema("memory", "add.output.json");
  const add = (text: string) => call({ level: "project", text, tags: [tag] });
  const words = TEN.split(" ");
  const omit = (index: number) => words.filter((_, i) => i !== index).join(" ");
  await add(omit(0));
  await add(omit(1));
  await add(omit(2));
  const added = await add("Audit the permissions.");
  expect(added.similarTo).toBeUndefined();
  expect(added.id).toBe("project/0123456789abcdef/note-100000003");
  expect(added.notice!.length).toBeLessThanOrEqual(600);
  expect(valid(JSON.parse(JSON.stringify(added)))).toEqual([]);

  // Editing a pending note to similar wording, and putting a withdrawn note back, are bounded too.
  const other = await add("An unrelated rule about releases.");
  const edited = await call({ id: other.id, text: `${TEN}#` });
  expect(edited.similarTo).toHaveLength(2);
  expect(valid(JSON.parse(JSON.stringify(edited)))).toEqual([]);
  const closed = await add("Another unrelated rule about naming.");
  await entry["memory.withdraw"]!({
    input: {
      items: [{ id: closed.id, revision: closed.note.revision }],
      reason: "test",
    },
    services,
  });
  const again = await call({ id: closed.id, text: `${TEN}@` });
  expect(again.notice).toContain("proposed again");
  expect(again.similarTo).toHaveLength(2);
  expect(valid(JSON.parse(JSON.stringify(again)))).toEqual([]);

  // An exact repeat names one id and nothing else.
  await expect(add(omit(0))).rejects.toMatchObject(
    duplicate("project/0123456789abcdef/note-100000000"),
  );
});

test("an edit to close wording is kept and names the close note", async () => {
  const { call } = setup();
  const base = await propose(call, TEN);
  const other = await propose(call, "A different rule about releases.");
  const edited = await call("memory.add", {
    id: other.id,
    text: TEN.split(" ").slice(0, 9).join(" "),
  });
  expect(edited.status).toBe("updated");
  expect(edited.similarTo).toEqual([base.id]);
  expect(edited.notice).toContain("similar to");
});

test("the add notice tells agents which tags need the owner and how to take a proposal back", async () => {
  const { call } = setup();
  const added = await propose(call, "Write the test first.");
  expect(added.notice).toContain("directional");
  expect(added.notice).toContain("fact, procedure or reference");
  expect(added.notice).toContain("memory.withdraw");
  expect(added.notice!.length).toBeLessThanOrEqual(600);
});

test("withdraw closes a proposal, keeps it in history and never serves it", async () => {
  const { call, rules } = setup();
  const added = await propose(call, "Write the test first.");
  const shown = await call("memory.show", { id: added.id });
  expect(
    await call("memory.withdraw", {
      items: [{ id: added.id, revision: shown.note.revision }],
      reason: "Same rule as the note the owner already approved",
    }),
  ).toMatchObject({ results: [{ id: added.id, status: "withdrawn" }] });

  const after = await call("memory.show", { id: added.id });
  expect(after.note.status).toBe("withdrawn");
  expect(after.note.rejectedProposals?.[0]).toMatchObject({
    text: { text: "Write the test first." },
    withdrawn: {
      by: "agent",
      reason: { text: "Same rule as the note the owner already approved" },
    },
  });
  const served = await rules();
  expect(served.text.text).not.toContain("Write the test first.");
  expect(served.receipt.selected).toEqual([]);
  expect(served.receipt.proposed).toBeUndefined();
  const attached = await call<{ receipt: { selected: unknown[] } }>(
    "memory.attach",
    { ids: [added.id] },
  );
  expect(attached.receipt.selected).toEqual([]);
});

test("withdraw cannot be used to activate text or to take back an accepted note", async () => {
  const { call, rules } = setup();
  const rule = await propose(call, "Write the test first.");
  await accept(call, [rule.id]);
  const current = await call("memory.show", { id: rule.id });
  expect(await withdraw(call, rule.id, current.note.revision)).toMatchObject({
    results: [{ id: rule.id, status: "not_proposed" }],
  });
  expect((await rules()).text.text).toContain("Write the test first.");
  expect((await call("memory.show", { id: rule.id })).note.status).toBe(
    undefined,
  );

  const waiting = await propose(call, "Merge only on green CI.");
  const shown = await call("memory.show", { id: waiting.id });
  await withdraw(call, waiting.id, shown.note.revision);
  expect((await rules()).text.text).not.toContain("Merge only on green CI.");
  // A withdrawn note is not proposed any more, so the owner's accept leaves it alone.
  expect(
    await call("memory.accept", {
      items: [
        {
          id: waiting.id,
          revision: (await call("memory.show", { id: waiting.id })).note
            .revision,
          text: "Merge only on green CI.",
        },
      ],
      approval: ownerApproval,
    }),
  ).toMatchObject({ results: [{ id: waiting.id, status: "not_proposed" }] });
  expect((await rules()).text.text).not.toContain("Merge only on green CI.");
});

test("withdrawing a pending revision keeps the accepted text served", async () => {
  const { call, rules } = setup();
  const rule = await propose(call, "use bun");
  await accept(call, [rule.id]);
  const edited = await call("memory.add", { id: rule.id, text: "use npm" });
  expect(edited.note.proposal?.text.text).toBe("use npm");
  await withdraw(call, rule.id, edited.note.revision, "Bun is settled");
  const shown = await call("memory.show", { id: rule.id });
  expect(shown.note.proposal).toBeUndefined();
  expect(shown.note.status).toBeUndefined();
  expect(shown.note.text.text).toBe("use bun");
  expect(shown.note.rejectedProposals?.[0]).toMatchObject({
    text: { text: "use npm" },
    withdrawn: { by: "agent", reason: { text: "Bun is settled" } },
  });
  const served = await rules();
  expect(served.text.text).toContain("use bun");
  expect(served.text.text).not.toContain("use npm");
  expect(served.receipt.proposed).toBeUndefined();
});

test("a stale revision is left alone and unknown ids are reported", async () => {
  const { call } = setup();
  const added = await propose(call, "Write the test first.");
  const stale = await call("memory.withdraw", {
    items: [
      { id: added.id, revision: added.note.revision + 5 },
      { id: "device/note-99", revision: 1 },
    ],
    reason: "dup",
  });
  expect(stale.results).toEqual([
    { id: added.id, status: "conflict" },
    { id: "device/note-99", status: "not_found" },
  ]);
  expect((await call("memory.show", { id: added.id })).note.status).toBe(
    "proposed",
  );
});

test("editing a withdrawn owner-tagged note proposes it again", async () => {
  const { call } = setup();
  const added = await propose(call, "first try");
  await withdraw(call, added.id, added.note.revision);
  const edited = await call("memory.add", {
    id: added.id,
    text: "a better try",
  });
  expect(edited.note.status).toBe("proposed");
  expect(edited.notice).toContain("proposed again");
});

test("export and restore keep a withdrawn proposal withdrawn", async () => {
  const from = setup();
  const added = await propose(from.call, "Write the test first.");
  await withdraw(from.call, added.id, added.note.revision, "dup of note-9");
  const bundle = JSON.parse(
    JSON.stringify(await from.call("memory.export", { level: "device" })),
  ) as { format: string };
  expect(bundle.format).toBe("forge.memory.export/3");
  const restoreInput = { ...bundle, approval: ownerApproval };
  expect(blockSchema("memory", "restore.input.json")(restoreInput)).toEqual([]);
  const into = setup();
  await into.call("memory.restore", restoreInput);
  const shown = await into.call("memory.show", { id: added.id });
  expect(shown.note.status).toBe("withdrawn");
  expect(shown.note.rejectedProposals?.[0]?.withdrawn?.reason.text).toBe(
    "dup of note-9",
  );
  const served = await into.rules();
  expect(served.text.text).not.toContain("Write the test first.");
  expect(served.receipt.proposed).toBeUndefined();
});

test("an agent withdraws without owner approval and must say why", async () => {
  harness = await openHarness(["memory"]);
  const h = harness;
  const added = done(
    await h.call(
      "memory.add",
      { level: "device", text: "Write the test first.", tags: ["rule"] },
      { caller: "agent" },
    ),
  ) as Reply;
  const none = await h.call(
    "memory.withdraw",
    { items: [{ id: added.id, revision: added.note.revision }], reason: "" },
    { caller: "agent" },
  );
  expect(none.ok).toBe(false);
  const result = done(
    await h.call(
      "memory.withdraw",
      {
        items: [{ id: added.id, revision: added.note.revision }],
        reason: "Settled by the owner's earlier rule",
      },
      { caller: "agent" },
    ),
  ) as Reply;
  expect(result.results).toEqual([{ id: added.id, status: "withdrawn" }]);
});
