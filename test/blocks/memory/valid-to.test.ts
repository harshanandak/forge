import { expect, setDefaultTimeout, test } from "bun:test";
import { memoryOwnerAsk } from "../../../src/assembly/approval.ts";
import { createHash } from "node:crypto";
import {
  accepted,
  blockSchema,
  decisionItems,
  loadEntry,
  memoryState,
  ownerApproval,
} from "./lib.ts";

setDefaultTimeout(30_000);

const PAST = "2020-01-01T00:00:00Z";
const PAST_MS = "2020-01-01T00:00:00.500Z";
const FUTURE = "2099-01-01T00:00:00Z";
const NOW_ISO = "2026-06-15T12:00:00.250Z";
const NOW_MS = Date.parse(NOW_ISO);

const validAddInput = blockSchema("memory", "add.input.json");
const validSearchInput = blockSchema("memory", "search.input.json");
const validSearchOutput = blockSchema("memory", "search.output.json");
const validNotesInput = blockSchema("memory", "notes.input.json");
const validNotesOutput = blockSchema("memory", "notes.output.json");
const validShowOutput = blockSchema("memory", "show.output.json");
const validExportOutput = blockSchema("memory", "export.output.json");
const validRestoreInput = blockSchema("memory", "restore.input.json");

function fixedDate(iso: string): DateConstructor {
  const fixed = Date.parse(iso);
  return class extends Date {
    constructor(value?: string | number | Date) {
      super(value === undefined ? fixed : value);
    }
    static override now(): number {
      return fixed;
    }
  } as DateConstructor;
}

function makeHarness(clockIso?: string) {
  const entry = loadEntry(
    "memory",
    undefined,
    clockIso === undefined ? {} : { Date: fixedDate(clockIso) },
  );
  const state = memoryState(undefined, { caller: "human" });
  const projectState = memoryState(undefined, { caller: "human" });
  const levels = {
    ...state,
    inProject: true,
    defaultScope: "alpha",
    projectKey: "0123456789abcdef",
    project() {
      return Promise.resolve({
        identity: { id: "0123456789abcdef", name: "alpha" },
        state: projectState,
      });
    },
  };
  const services = { state, levels };
  const call = (op: string, input: object = {}, config: object = {}) =>
    Promise.resolve(entry[op]!({ input, config, services }));
  return { call, state, projectState };
}

function jsonCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function expectInputInvalid(run: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ error: { code: "INPUT_INVALID" } });
}

test("memory.add validates strict UTC validTo and rejects non-UTC offsets or impossible calendar dates", async () => {
  const { call } = makeHarness(NOW_ISO);
  const created = (await call("memory.add", {
    level: "device",
    text: "strict utc valid to note",
    validTo: "2026-06-15T12:00:00.5Z",
    tags: ["fact"],
  })) as { id: string; note: { validTo?: string } };
  expect(created.note.validTo).toBe("2026-06-15T12:00:00.5Z");
  expect(
    validAddInput({
      level: "device",
      text: "strict utc valid to note",
      validTo: "2026-06-15T12:00:00.500Z",
    }),
  ).toEqual([]);
  expect(
    validAddInput({
      id: created.id,
      expectRevision: 1,
      validTo: null,
    }),
  ).toEqual([]);
  expect(validAddInput({ level: "device" }).length).toBeGreaterThan(0);
  expect(
    validAddInput({ id: created.id, expectRevision: 1 }).length,
  ).toBeGreaterThan(0);
  expect(
    validAddInput({
      level: "device",
      text: "offset rejected",
      validTo: "2026-06-15T12:00:00+05:30",
    }).length,
  ).toBeGreaterThan(0);

  for (const bad of [
    "2026-06-15T12:00:00+05:30",
    "2026-06-15T12:00:00-07:00",
    "2026-06-15T12:00:00",
    "2026-06-15",
    "2026-02-30T00:00:00Z",
    "2026-02-29T00:00:00Z",
    "2026-06-15T24:00:00Z",
    "2026-06-15T12:60:00Z",
    "2026-06-15T12:00:60Z",
    "2026-06-15T12:00:00.1234Z",
  ]) {
    await expectInputInvalid(() =>
      call("memory.add", {
        level: "device",
        text: `bad date ${bad}`,
        validTo: bad,
      }),
    );
  }

  const leap = (await call("memory.add", {
    level: "device",
    text: "leap day utc valid to",
    validTo: "2024-02-29T23:59:59.999Z",
  })) as { note: { validTo?: string } };
  expect(leap.note.validTo).toBe("2024-02-29T23:59:59.999Z");

  const unset = (await call("memory.add", {
    level: "device",
    text: "null on create leaves validTo unset",
    validTo: null,
  })) as { note: { validTo?: string } };
  expect("validTo" in unset.note).toBe(false);
}, 30_000);

test("expired note (validTo <= now) is hidden from memory.search, memory.list, memory.rules, memory.attach and conflict checks", async () => {
  const { call } = makeHarness(NOW_ISO);
  const expired = await accepted<{ id: string }>(call, {
    level: "device",
    text: "cobalt lantern protocol rotates keys weekly",
    scope: "alpha",
    tags: ["rule", "on:cobalt"],
    validTo: NOW_ISO,
  });
  const replaced = (await call("memory.add", {
    level: "device",
    text: "cobalt replaced legacy note",
    scope: "alpha",
    tags: ["fact"],
    validTo: PAST,
  })) as { id: string };
  await call("memory.add", {
    level: "device",
    text: "fresh unrelated replacement target",
    scope: "alpha",
    tags: ["fact"],
    replaces: [replaced.id],
    reason: "supersede legacy record",
  });

  const searched = (await call("memory.search", {
    query: "cobalt lantern",
    level: "device",
  })) as { hits: { id: string }[] };
  expect(validSearchOutput(jsonCopy(searched))).toEqual([]);
  expect(searched.hits.map((h) => h.id)).not.toContain(expired.id);
  expect(searched.hits.map((h) => h.id)).not.toContain(replaced.id);

  const listed = (await call("memory.list", { level: "device" })) as {
    notes: { id: string }[];
  };
  expect(validNotesOutput(jsonCopy(listed))).toEqual([]);
  expect(listed.notes.map((n) => n.id)).not.toContain(expired.id);

  const rules = (await call("memory.rules", { notes: true })) as {
    text: { text: string };
    receipt: { selected: { id: string }[] };
  };
  expect(rules.text.text).toContain("alpha 1");
  expect(rules.receipt.selected.map((s) => s.id)).not.toContain(expired.id);

  const autoAttached = (await call("memory.attach", {
    labels: ["cobalt"],
    paths: ["src/cobalt/index.ts"],
  })) as { receipt: { selected: { id: string }[] } };
  expect(autoAttached.receipt.selected.map((s) => s.id)).not.toContain(
    expired.id,
  );

  const explicitAttached = (await call("memory.attach", {
    ids: [expired.id],
  })) as { receipt: { selected: { id: string }[] } };
  expect(explicitAttached.receipt.selected.map((s) => s.id)).toContain(
    expired.id,
  );

  const fresh = (await call("memory.add", {
    level: "device",
    text: "cobalt lantern protocol rotates keys weekly",
    scope: "alpha",
    tags: ["fact"],
  })) as { id: string };
  expect(fresh.id).not.toBe(expired.id);

  const shownReplaced = (await call("memory.show", {
    id: replaced.id,
  })) as {
    note: { validTo?: string; replacedBy?: string[] };
  };
  expect(shownReplaced.note.validTo).toBe(PAST);
  expect(shownReplaced.note.replacedBy?.length).toBe(1);
  expect(Date.parse(NOW_ISO)).toBe(NOW_MS);
}, 30_000);

test("future note (validTo > now) stays active in search, list, rules and conflict checks", async () => {
  const { call } = makeHarness(NOW_ISO);
  const future = await accepted<{ id: string }>(call, {
    level: "device",
    text: "emerald harbor checkpoint stays enabled",
    scope: "alpha",
    tags: ["rule", "on:emerald"],
    validTo: new Date(NOW_MS + 1).toISOString(),
  });

  const searched = (await call("memory.search", {
    query: "emerald harbor",
    level: "device",
  })) as { hits: { id: string; validTo?: string }[] };
  expect(validSearchOutput(jsonCopy(searched))).toEqual([]);
  expect(searched.hits.map((h) => h.id)).toContain(future.id);
  expect(searched.hits[0]?.validTo).toBe(new Date(NOW_MS + 1).toISOString());

  const listed = (await call("memory.list", { level: "device" })) as {
    notes: { id: string; validTo?: string }[];
  };
  expect(validNotesOutput(jsonCopy(listed))).toEqual([]);
  expect(listed.notes.map((n) => n.id)).toContain(future.id);

  const rules = (await call("memory.rules", { notes: true })) as {
    text: { text: string };
    receipt: { selected: { id: string }[] };
  };
  expect(rules.text.text).toContain("alpha 1");
  expect(rules.receipt.selected.map((s) => s.id)).toContain(future.id);

  const attached = (await call("memory.attach", {
    ids: [future.id],
  })) as { receipt: { selected: { id: string }[] } };
  expect(attached.receipt.selected.map((s) => s.id)).toContain(future.id);

  expect(
    await call("memory.add", {
      level: "device",
      text: "emerald harbor checkpoint stays enabled",
      scope: "alpha",
      tags: ["fact"],
    }),
  ).toMatchObject({ status: "exists", id: future.id });
}, 30_000);

test("memory.show returns softly superseded note with validTo while forgotten notes stay unreadable", async () => {
  const { call } = makeHarness(NOW_ISO);
  const expired = (await call("memory.add", {
    level: "device",
    text: "amber canyon note remains readable",
    tags: ["fact"],
    validTo: PAST,
  })) as { id: string };
  const shown = (await call("memory.show", { id: expired.id })) as {
    status: string;
    note: { validTo?: string; text: { text: string } };
  };
  expect(validShowOutput(jsonCopy(shown))).toEqual([]);
  expect(shown.status).toBe("found");
  expect(shown.note.validTo).toBe(PAST);
  expect(shown.note.text.text).toBe("amber canyon note remains readable");

  await call("memory.forget", { id: expired.id, approval: ownerApproval });
  const forgotten = (await call("memory.show", { id: expired.id })) as {
    status: string;
  };
  expect(validShowOutput(jsonCopy(forgotten))).toEqual([]);
  expect(forgotten.status).toBe("forgotten");
  expect(JSON.stringify(forgotten)).not.toContain("amber canyon");

  const searchAll = (await call("memory.search", {
    query: "amber canyon",
    level: "device",
    includeExpired: true,
  })) as { hits: { id: string }[] };
  expect(searchAll.hits).toEqual([]);
}, 30_000);

test("memory.search and memory.list return expired notes only when includeExpired is true, and cursors cannot cross includeExpired", async () => {
  const { call } = makeHarness(NOW_ISO);
  const ids: string[] = [];
  for (const [i, extra] of ["alpha", "beta", "gamma"].entries()) {
    const added = (await call("memory.add", {
      level: "device",
      text: `quartz signal ${extra} ${i}`,
      tags: ["fact"],
      ...(i === 0 ? { validTo: PAST } : {}),
    })) as { id: string };
    ids.push(added.id);
  }
  expect(validSearchInput({ query: "quartz", includeExpired: true })).toEqual(
    [],
  );
  expect(validNotesInput({ includeExpired: true })).toEqual([]);

  const defaultPage = (await call("memory.search", {
    query: "quartz signal",
    level: "device",
    limit: 1,
  })) as { hits: { id: string }[]; matched: number; next?: string };
  expect(defaultPage.matched).toBe(2);
  expect(defaultPage.next).toBe(
    `${createHash("sha256")
      .update(
        JSON.stringify([
          "device",
          ["quartz", "signal"],
          null,
          null,
          null,
          "device",
        ]),
      )
      .digest("hex")
      .slice(0, 16)}:4:1~${NOW_MS + 90 * 86_400_000}`,
  );

  const includedPage = (await call("memory.search", {
    query: "quartz signal",
    level: "device",
    includeExpired: true,
    limit: 1,
  })) as { hits: { id: string }[]; matched: number; next?: string };
  expect(includedPage.matched).toBe(3);
  expect(includedPage.next).toBeDefined();
  expect(includedPage.next?.split(":")[0]).not.toBe(
    defaultPage.next?.split(":")[0],
  );

  await expectInputInvalid(() =>
    call("memory.search", {
      query: "quartz signal",
      level: "device",
      includeExpired: true,
      cursor: defaultPage.next,
    }),
  );
  await expectInputInvalid(() =>
    call("memory.search", {
      query: "quartz signal",
      level: "device",
      includeExpired: false,
      cursor: includedPage.next,
    }),
  );

  const defaultList = (await call("memory.list", { level: "device" })) as {
    notes: { id: string }[];
  };
  expect(defaultList.notes.map((n) => n.id)).not.toContain(ids[0]!);

  const includedList = (await call("memory.list", {
    level: "device",
    includeExpired: true,
  })) as { notes: { id: string; validTo?: string }[] };
  expect(includedList.notes.map((n) => n.id)).toContain(ids[0]!);
  expect(includedList.notes.find((n) => n.id === ids[0])?.validTo).toBe(PAST);
}, 30_000);

test("editing validTo on an accepted owner-tagged note creates a pending proposal instead of expiring the live rule", async () => {
  const { call } = makeHarness(NOW_ISO);
  const rule = await accepted<{ id: string }>(call, {
    level: "device",
    text: "always verify migrations in staging",
    scope: "alpha",
    tags: ["rule"],
  });
  const proposed = (await call("memory.add", {
    id: rule.id,
    expectRevision: 2,
    validTo: PAST,
    approval: ownerApproval,
  })) as {
    status: string;
    note: {
      revision: number;
      validTo?: string;
      proposal?: { validTo?: string | null };
    };
  };
  expect(
    validShowOutput(jsonCopy({ status: "found", note: proposed.note })),
  ).toEqual([]);
  expect(proposed.status).toBe("updated");
  expect(proposed.note.validTo).toBeUndefined();
  expect(proposed.note).toMatchObject({ trust: "owner" });
  expect(proposed.note.proposal?.validTo).toBe(PAST);

  const rulesBefore = (await call("memory.rules", { notes: true })) as {
    receipt: { selected: { id: string }[] };
  };
  expect(rulesBefore.receipt.selected.map((s) => s.id)).toContain(rule.id);

  async function confirmExpiry(changedValidTo: string | null) {
    const queue = (await call("memory.proposals")) as {
      groups: { items: { changedValidTo?: string | null }[] }[];
    };
    expect(queue.groups[0]?.items[0]?.changedValidTo).toBe(changedValidTo);
    const items = await decisionItems(call, [rule.id]);
    await expect(
      Promise.resolve().then(() =>
        call("memory.accept", { items, approval: ownerApproval }),
      ),
    ).rejects.toMatchObject({ error: { code: "PROPOSAL_CHANGED" } });
    const confirmed = items.map((item) => ({ ...item, changedValidTo }));
    expect(memoryOwnerAsk("memory.accept", { items: confirmed })).toContain(
      changedValidTo ?? "no expiry",
    );
    await call("memory.accept", { items: confirmed, approval: ownerApproval });
  }
  await confirmExpiry(PAST);
  const afterAccept = (await call("memory.show", { id: rule.id })) as {
    note: { validTo?: string; revision: number };
  };
  expect(afterAccept.note.validTo).toBe(PAST);

  const rulesAfter = (await call("memory.rules", { notes: true })) as {
    receipt: { selected: { id: string }[] };
  };
  expect(rulesAfter.receipt.selected.map((s) => s.id)).not.toContain(rule.id);

  await call("memory.add", {
    id: rule.id,
    expectRevision: afterAccept.note.revision,
    validTo: null,
  });
  const pendingClear = (await call("memory.show", { id: rule.id })) as {
    note: { validTo?: string; proposal?: { validTo?: string | null } };
  };
  expect(pendingClear.note.validTo).toBe(PAST);
  expect(pendingClear.note.proposal?.validTo).toBeNull();

  await confirmExpiry(null);
  const reactivated = (await call("memory.show", { id: rule.id })) as {
    note: { validTo?: string };
  };
  expect("validTo" in reactivated.note).toBe(false);
}, 30_000);

test("editing with validTo null reactivates an expired note; editing validTo without text keeps existing text and versions", async () => {
  const { call } = makeHarness(NOW_ISO);
  const created = (await call("memory.add", {
    level: "device",
    text: "initial note text",
    tags: ["fact"],
    validTo: PAST_MS,
  })) as { id: string; note: { revision: number } };

  const revised = (await call("memory.add", {
    id: created.id,
    expectRevision: created.note.revision,
    text: "second note text",
  })) as { note: { revision: number; validTo?: string; versions: unknown[] } };
  expect(revised.note.validTo).toBe(PAST_MS);
  expect(revised.note.versions).toHaveLength(2);

  const movedExpiry = (await call("memory.add", {
    id: created.id,
    expectRevision: revised.note.revision,
    validTo: PAST,
  })) as {
    note: {
      revision: number;
      validTo?: string;
      text: { text: string };
      versions: { revision: number }[];
    };
  };
  expect(movedExpiry.note.text.text).toBe("second note text");
  expect(movedExpiry.note.validTo).toBe(PAST);
  expect(movedExpiry.note.versions).toHaveLength(2);
  expect(movedExpiry.note.versions.map((v) => v.revision)).toEqual([1, 2]);
  const hiddenWhileExpired = (await call("memory.search", {
    query: "second note",
    level: "device",
  })) as { hits: { id: string }[] };
  expect(hiddenWhileExpired.hits.map((h) => h.id)).not.toContain(created.id);

  const cleared = (await call("memory.add", {
    id: created.id,
    expectRevision: movedExpiry.note.revision,
    validTo: null,
  })) as {
    note: {
      validTo?: string;
      text: { text: string };
      versions: { revision: number }[];
    };
  };
  expect("validTo" in cleared.note).toBe(false);
  expect(cleared.note.text.text).toBe("second note text");
  expect(cleared.note.versions).toHaveLength(2);

  const searched = (await call("memory.search", {
    query: "second note",
    level: "device",
  })) as { hits: { id: string }[] };
  expect(searched.hits.map((h) => h.id)).toContain(created.id);
}, 30_000);

test("memory.move, memory.export, memory.restore and memory.forget undo preserve validTo", async () => {
  const first = makeHarness(NOW_ISO);
  const added = (await first.call("memory.add", {
    level: "device",
    text: "portable expiring fact",
    scope: "alpha",
    tags: ["fact"],
    validTo: FUTURE,
  })) as { id: string; note: { revision: number } };

  const exported = jsonCopy(
    await first.call("memory.export", { level: "device" }),
  ) as { notes: { validTo?: string }[] };
  expect(validExportOutput(exported)).toEqual([]);
  expect(exported.notes[0]?.validTo).toBe(FUTURE);

  const second = makeHarness(NOW_ISO);
  const restorePayload = { ...exported, approval: ownerApproval };
  expect(validRestoreInput(restorePayload)).toEqual([]);
  await second.call("memory.restore", restorePayload);
  const restoredShow = (await second.call("memory.show", {
    id: added.id,
  })) as { note: { validTo?: string } };
  expect(restoredShow.note.validTo).toBe(FUTURE);

  await first.call("memory.forget", {
    id: added.id,
    expectRevision: added.note.revision,
    approval: ownerApproval,
  });
  const undone = (await first.call("memory.forget", {
    id: added.id,
    undo: true,
    approval: ownerApproval,
  })) as { note: { revision: number; validTo?: string } };
  expect(undone.note.validTo).toBe(FUTURE);

  const moved = (await first.call("memory.move", {
    id: added.id,
    to: "project",
    expectRevision: undone.note.revision,
  })) as { to: string };
  const movedShow = (await first.call("memory.show", { id: moved.to })) as {
    note: { validTo?: string };
  };
  expect(movedShow.note.validTo).toBe(FUTURE);
}, 30_000);

test("expired rules do not block an identical addition or a proposed edit", async () => {
  const { call } = makeHarness(NOW_ISO);
  const rule = { level: "device", scope: "alpha", tags: ["rule"] };
  const text = "validate migrations before release";
  await accepted(call, { ...rule, text, validTo: PAST });
  const pending = (await call("memory.add", {
    ...rule,
    text: "record release dates",
  })) as { id: string };
  expect(
    await call("memory.add", { id: pending.id, text, expectRevision: 1 }),
  ).toMatchObject({ status: "updated" });
  const fresh = makeHarness(NOW_ISO);
  await accepted(fresh.call, { ...rule, text, validTo: PAST });
  expect(await fresh.call("memory.add", { ...rule, text })).toMatchObject({
    status: "added",
  });
}, 30_000);

test("search restricts each pending revision by expiry and scope", async () => {
  const { call } = makeHarness(NOW_ISO);
  const rule = await accepted<{ id: string }>(call, {
    level: "device",
    scope: "alpha",
    text: "original marble",
    tags: ["rule"],
  });
  await call("memory.add", {
    id: rule.id,
    expectRevision: 2,
    text: "pending zircon",
    scope: "beta",
    validTo: PAST,
  });
  for (const filters of [
    { scope: "alpha", includeExpired: true },
    { scope: "beta" },
  ]) {
    expect(
      await call("memory.search", { query: "zircon", ...filters }),
    ).toMatchObject({ hits: [] });
  }
  expect(
    await call("memory.search", {
      query: "zircon",
      scope: "beta",
      includeExpired: true,
    }),
  ).toMatchObject({ matched: 1 });
});
test("search refuses an offset after expiry changes its window", async () => {
  const clock = fixedDate(NOW_ISO);
  const entry = loadEntry("memory", undefined, { Date: clock });
  const state = memoryState(undefined, { caller: "human" });
  const services = { state, levels: { ...state, inProject: false } };
  const call = (op: string, input: object) =>
    Promise.resolve(entry[op]!({ input, config: {}, services }));
  await call("memory.add", {
    level: "device",
    text: "quartz distant mountain",
    tags: ["fact"],
  });
  await call("memory.add", {
    level: "device",
    text: "quartz",
    validTo: FUTURE,
    tags: ["fact"],
  });
  const query = { query: "quartz", level: "device", limit: 1 };
  const page = (await call("memory.search", query)) as { next: string };
  expect(page.next).toBeDefined();
  clock.now = () => Date.parse(FUTURE);
  await expectInputInvalid(() =>
    call("memory.search", { ...query, cursor: page.next }),
  );
});
test("deleting the first hit invalidates the next offset", async () => {
  const state = memoryState(undefined, { caller: "human" });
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
test("restored pending text inherits expiry unless explicitly cleared", async () => {
  const { state, call } = makeHarness(NOW_ISO);
  const value = {
    text: "old",
    tags: ["rule"],
    links: [],
    previous: [],
    validTo: PAST,
  };
  const proposal = {
    text: "pending zircon",
    tags: ["rule"],
    links: [],
    at: NOW_ISO,
  };
  state.put("note/000000001", { ...value, proposal }, { expectRevision: 0 });
  expect(await call("memory.search", { query: "zircon" })).toMatchObject({
    hits: [],
  });
  state.put(
    "note/000000001",
    { ...value, proposal: { ...proposal, validTo: null } },
    { expectRevision: 1 },
  );
  expect(await call("memory.search", { query: "zircon" })).toMatchObject({
    matched: 1,
  });
}, 30000);

test("conflict checks use the expiry of the accepted text and the pending edit separately", async () => {
  const rule = { level: "device", scope: "alpha", tags: ["rule"] };
  const start = async (acceptedEnd: string, pendingEnd: string | null) => {
    const { call } = makeHarness(NOW_ISO);
    const { id } = await accepted<{ id: string }>(call, {
      ...rule,
      text: "original marble",
      validTo: acceptedEnd,
    });
    await call("memory.add", {
      id,
      expectRevision: 2,
      text: "pending zircon",
      validTo: pendingEnd,
    });
    return (text: string) => call("memory.add", { ...rule, text });
  };
  const live = await start(FUTURE, PAST);
  expect(await live("pending zircon")).toMatchObject({ status: "added" });
  expect(await (await start(FUTURE, PAST))("original marble")).toMatchObject({
    status: "exists",
  });
  for (const end of [FUTURE, null]) {
    expect(await (await start(PAST, end))("pending zircon")).toMatchObject({
      status: "exists",
    });
  }
});
