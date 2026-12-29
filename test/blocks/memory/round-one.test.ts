import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { StateEvent, StateRecord } from "../../../src/generated/types.ts";
import { accepted, loadEntry, memoryState } from "./lib.ts";

setDefaultTimeout(30_000);
const key = "note/000000001";
const day = (n: number) =>
  `2026-10-${String(n).padStart(2, "0")}T12:00:00.000Z`;
function setup() {
  let now = day(1);
  const state = memoryState(undefined, {
    caller: "human",
    defaultScope: "resolved",
  });
  const events: StateEvent[] = [];
  const put = state.put.bind(state);
  const stamp = (record: StateRecord) => {
    Object.assign(record, { updatedAt: now });
    events.push({
      type: "put",
      namespace: "forge/memory",
      key: record.key,
      revision: record.revision,
      at: now,
      actor: record.updatedBy,
      data: record.value,
    });
    return record;
  };
  state.put = (...args) => stamp(put(...args));
  const putMany = state.putMany.bind(state);
  state.putMany = (...args) => putMany(...args).map(stamp);
  state.history = (options) =>
    events
      .filter(
        (event) =>
          event.key === options.key &&
          event.revision < (options.before ?? Infinity),
      )
      .reverse()
      .slice(0, options.limit);
  const entry = loadEntry("memory", undefined, {
    Date: class extends Date {
      constructor() {
        super(now);
      }
    },
  });
  const services = { state, levels: state };
  const call = async (op: string, input: unknown) =>
    await entry[op]!({ input, services });
  const line = async () =>
    (
      (await call("memory.rules", { notes: true })) as {
        text: { text: string };
      }
    ).text.text.split("\n")[0];
  return {
    state,
    call,
    line,
    setDay: (n: number) => {
      now = day(n);
    },
  };
}

for (const change of ["marker", "links", "text", "tags", "scope"] as const)
  test(`legacy rule dates distinguish ${change} from subsequent verification`, async () => {
    const { state, call, line, setDay } = setup();
    const original = {
      text: "legacy owner rule",
      ruleStamp: JSON.stringify([
        "legacy owner rule",
        ["rule"],
        "general",
        null,
      ]),
      scope: "general",
      tags: ["rule"],
      links: [] as string[],
      previous: [] as { revision: number; text: string }[],
    };
    state.put(key, original, { expectRevision: 0 });
    if (change !== "marker") {
      setDay(2);
      state.put(
        key,
        {
          ...original,
          ruleStamp: JSON.stringify([
            change === "text" ? "revised owner rule" : original.text,
            change === "tags" ? ["rule", "reviewed"] : original.tags,
            change === "scope" ? "resolved" : "general",
            null,
          ]),
          previous: [{ revision: 1, text: original.text }],
          ...(change === "links" ? { links: ["device/note-2"] } : {}),
          ...(change === "text" ? { text: "revised owner rule" } : {}),
          ...(change === "tags" ? { tags: ["rule", "reviewed"] } : {}),
          ...(change === "scope" ? { scope: "resolved" } : {}),
        },
        { expectRevision: 1 },
      );
    }
    setDay(4);
    await call("memory.add", {
      id: "device/note-1",
      verify: true,
      expectRevision: state.get("note/000000001")!.revision,
    });
    const writes = state.counts.put + state.counts.putMany;
    const changed =
      change === "text" || change === "tags" || change === "scope";
    const scope = change === "scope" ? "resolved" : "general";
    expect(await line()).toBe(
      `- [${scope}] device/note-1 (created 2026-10-01${changed ? ", updated 2026-10-02" : ""}) ${change === "text" ? "revised owner rule" : original.text}`,
    );
    expect(state.counts.put + state.counts.putMany).toBe(writes);
  });

test("a new-format rule marker retains creation without a spurious updated date", async () => {
  const { call, line, setDay, state } = setup();
  await accepted(call, {
    level: "device",
    scope: "general",
    text: "new owner rule",
    tags: ["rule"],
  });
  setDay(4);
  await call("memory.add", {
    id: "device/note-1",
    verify: true,
    expectRevision: state.get("note/000000001")!.revision,
  });
  expect(await line()).toBe(
    "- [general] device/note-1 (created 2026-10-01) new owner rule",
  );
});

test("brainstorm fields and the decision chain round-trip through the local block", async () => {
  const { call } = setup();
  const added = (await call("memory.add", {
    text: "Compressed brainstorm outcome",
    level: "device",
    kind: "brainstorm",
    date: "2026-10-01",
    rawTrail: ["forge-7"],
    tags: ["brainstorm"],
  })) as { id?: string; status?: string };
  expect(added.status).toBe("added");
  expect(added.id).toBeDefined();
  const shownResult = (await call("memory.show", { id: added.id })) as {
    note?: { kind?: string; date?: string; rawTrail?: string[] };
    kind?: string;
    date?: string;
    rawTrail?: string[];
  };
  const shown = shownResult.note ?? shownResult;
  expect(shown).toMatchObject({
    kind: "brainstorm",
    date: "2026-10-01",
    rawTrail: ["forge-7"],
  });
  const entry = loadEntry("memory");
  const state = memoryState(undefined, { defaultScope: "resolved" });
  const services = { state, levels: state };
  const config = { decisions: { idPattern: "ADR-NNN" } };
  const proposed = (await entry["decision.propose"]!({
    input: {
      title: "Typed collection",
      text: "Notes are a typed collection",
      premises: ["Outcome slots expire"],
      evidence: ["forge-42"],
      rejectedAlternatives: [
        { alternative: "Outcome slots", reason: "They expire" },
      ],
      revisitTrigger: "Retention keeps results durably",
      rawTrail: ["forge-42"],
    },
    config,
    services,
  })) as { id?: string };
  expect(proposed.id).toBe("ADR-001");
  const listed = (await entry["decision.list"]!({
    input: {},
    config,
    services,
  })) as {
    decisions: Record<string, unknown>[];
  };
  expect(listed.decisions[0]).toMatchObject({
    id: "ADR-001",
    premises: ["Outcome slots expire"],
    evidence: ["forge-42"],
    rejectedAlternatives: [
      { alternative: "Outcome slots", reason: "They expire" },
    ],
    revisitTrigger: "Retention keeps results durably",
    rawTrail: ["forge-42"],
  });
});

test("brainstorm metadata survives an export and restore round trip", async () => {
  const first = setup();
  await first.call("memory.add", {
    text: "Compressed brainstorm outcome",
    level: "device",
    kind: "brainstorm",
    date: "2026-10-01",
    rawTrail: ["forge-7"],
    tags: ["brainstorm"],
  });
  const bundle = (await first.call("memory.export", { level: "device" })) as {
    format: string;
    level: string;
    notes: Record<string, unknown>[];
  };
  expect(bundle.notes[0]).toMatchObject({
    kind: "brainstorm",
    date: "2026-10-01",
    rawTrail: ["forge-7"],
  });
  const second = setup();
  await second.call("memory.restore", {
    ...bundle,
    approval: { by: "agent", reason: "test restore" },
  });
  const shownResult = (await second.call("memory.show", {
    id: "device/note-1",
  })) as { note?: Record<string, unknown> };
  expect(shownResult.note).toMatchObject({
    kind: "brainstorm",
    date: "2026-10-01",
    rawTrail: ["forge-7"],
  });
});

test("a pending owner revision carries brainstorm metadata through acceptance", async () => {
  const { state, call } = setup();
  state.put(
    key,
    {
      text: "accepted owner rule",
      scope: "general",
      tags: ["rule"],
      links: [],
      previous: [],
    },
    { expectRevision: 0 },
  );
  const edited = (await call("memory.add", {
    id: "device/note-1",
    text: "accepted owner rule revised",
    kind: "brainstorm",
    date: "2026-10-02",
    rawTrail: ["forge-9"],
    expectRevision: 1,
  })) as {
    status?: string;
    note?: { proposal?: Record<string, unknown>; revision?: number };
  };
  expect(edited.status).toBe("updated");
  expect(edited.note?.proposal).toMatchObject({
    kind: "brainstorm",
    date: "2026-10-02",
    rawTrail: ["forge-9"],
  });
  await call("memory.accept", {
    items: [
      {
        id: "device/note-1",
        revision: edited.note?.revision,
        text: "accepted owner rule revised",
      },
    ],
    approval: { by: "owner", quote: "yes, that revision" },
  });
  const shownResult = (await call("memory.show", {
    id: "device/note-1",
  })) as { note?: Record<string, unknown> };
  expect(shownResult.note).toMatchObject({
    kind: "brainstorm",
    date: "2026-10-02",
    rawTrail: ["forge-9"],
  });
});

test("export pages stop when raw trails would exceed the page budget", async () => {
  const { state, call } = setup();
  const trail = Array.from({ length: 32 }, () => "t".repeat(2000));
  for (let n = 1; n <= 17; n++) {
    state.put(
      `note/${String(n).padStart(9, "0")}`,
      {
        text: `trail note ${n}`,
        kind: "brainstorm",
        date: "2026-10-01",
        rawTrail: trail,
        tags: [],
        links: [],
        previous: [],
      },
      { expectRevision: 0 },
    );
  }
  const bundle = (await call("memory.export", { level: "device" })) as {
    notes: unknown[];
    truncated: boolean;
    next?: number;
  };
  expect(bundle.truncated).toBe(true);
  expect(bundle.notes.length).toBeGreaterThan(0);
  expect(bundle.notes.length).toBeLessThan(17);
  expect(typeof bundle.next).toBe("number");
});

test("decision.list bounds pages by serialized size and continues with next", async () => {
  const { state, call } = setup();
  const trail = Array.from({ length: 32 }, () => "t".repeat(2000));
  for (let n = 1; n <= 17; n++) {
    state.put(
      `decision/${String(n).padStart(9, "0")}`,
      {
        id: `ADR-${n}`,
        number: n,
        title: `Decision ${n}`,
        text: `decision ${n}`,
        status: "proposed",
        rawTrail: trail,
      },
      { expectRevision: 0 },
    );
  }
  const first = (await call("decision.list", {})) as {
    truncated: boolean;
    next?: number;
    decisions: { number: number }[];
  };
  expect(first.truncated).toBe(true);
  expect(typeof first.next).toBe("number");
  expect(first.decisions.length).toBeGreaterThan(0);
  expect(first.decisions.length).toBeLessThan(17);
  const second = (await call("decision.list", { after: first.next })) as {
    truncated: boolean;
    decisions: { number: number }[];
  };
  expect(second.truncated).toBe(false);
  const numbers = [...first.decisions, ...second.decisions].map(
    (decision) => decision.number,
  );
  expect(numbers).toEqual(Array.from({ length: 17 }, (_v, i) => i + 1));
});

test("memory.add rejects impossible calendar dates", async () => {
  const { call } = setup();
  await expect(
    call("memory.add", {
      text: "bad date note",
      level: "device",
      kind: "brainstorm",
      date: "2026-02-30",
      tags: [],
    }),
  ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
  const added = (await call("memory.add", {
    text: "leap day note",
    level: "device",
    kind: "brainstorm",
    date: "2028-02-29",
    tags: [],
  })) as { status?: string };
  expect(added.status).toBe("added");
});

test("an oversized rendered decision file is refused before commit", async () => {
  const entry = loadEntry("memory");
  const state = memoryState(undefined, { defaultScope: "resolved" });
  const services = { state, levels: state };
  const config = {
    decisions: {
      idPattern: "ADR-NNN",
      layout: "file-per-record",
      path: "decisions",
    },
  };
  const emoji = "😀".repeat(1000);
  await expect(
    Promise.resolve().then(() =>
      entry["decision.propose"]!({
        input: {
          title: "Oversized render",
          text: emoji.repeat(8),
          premises: Array.from({ length: 32 }, () => emoji),
          assumptions: Array.from({ length: 32 }, () => emoji),
          evidence: Array.from({ length: 32 }, () => emoji),
          rawTrail: Array.from({ length: 32 }, () => "😀".repeat(2000)),
        },
        config,
        services,
      }),
    ),
  ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
  const listed = (await entry["decision.list"]!({
    input: {},
    config,
    services,
  })) as { decisions: unknown[] };
  expect(listed.decisions).toEqual([]);
});

test("export pages budget by serialized bytes including escaping", async () => {
  const { state, call } = setup();
  const trail = Array.from({ length: 32 }, () => "\u0001".repeat(2000));
  for (let n = 1; n <= 3; n++) {
    state.put(
      `note/${String(n).padStart(9, "0")}`,
      {
        text: `escaped trail note ${n}`,
        kind: "brainstorm",
        date: "2026-10-01",
        rawTrail: trail,
        tags: [],
        links: [],
        previous: [],
      },
      { expectRevision: 0 },
    );
  }
  const bundle = (await call("memory.export", { level: "device" })) as {
    notes: unknown[];
    truncated: boolean;
    next?: number;
  };
  expect(bundle.notes).toHaveLength(1);
  expect(bundle.truncated).toBe(true);
  expect(typeof bundle.next).toBe("number");
});

test("memory.add docs require conversational owner approval without promising a terminal prompt", () => {
  const docs = JSON.parse(
    readFileSync(
      new URL("../../../src/blocks/memory/docs/records.json", import.meta.url),
      "utf8",
    ),
  ) as { operations: Record<string, { description: string }> };
  const description = docs.operations["memory.add"]!.description;
  expect(description).toContain("owner");
  expect(description).toContain("conversation");
  expect(description).not.toMatch(
    /interactive terminal.*prompt|terminal.*confirmation|confirmed in terminal/i,
  );
});
