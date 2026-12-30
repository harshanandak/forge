import { expect, setDefaultTimeout, test } from "bun:test";
import type { Actor } from "../../../src/generated/types.ts";
import { blockSchema } from "./lib.ts";
import { day, setupHistory } from "./history-store.ts";

setDefaultTimeout(30_000);

test("memory blame attributes current text past metadata writes, hides other scopes and skips forgotten notes", async () => {
  const { call, setTime, setActor, writes } = setupHistory();
  const validateOut = blockSchema("memory", "blame.output.json");
  setTime(day(1));
  setActor({ kind: "agent", id: "initial-agent" });
  const note = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "initial wording",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(2));
  setActor({ kind: "human", id: "owner-editor" });
  await call("memory.add", {
    id: note.id,
    text: "final wording",
    expectRevision: 1,
  });
  setTime(day(3));
  setActor({ kind: "agent", id: "flagger-agent" });
  await call("memory.add", {
    validTo: "2099-01-01T00:00:00.000Z",
    id: note.id,
    expectRevision: 2,
  });
  setTime(day(4));
  await call("memory.add", {
    level: "device",
    scope: "beta",
    text: "other scope note",
    tags: ["fact"],
  });
  const forgotten = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "gone alpha note",
    tags: ["fact"],
  })) as { id: string };
  await call("memory.forget", {
    id: forgotten.id,
    expectRevision: 1,
    approval: { by: "agent", reason: "gone" },
  });
  const beforeWrites = writes();
  const blamed = (await call("memory.blame", { scope: "alpha" })) as {
    scope: string;
    entries: {
      id: string;
      scope: string;
      revision: number;
      actor?: Actor;
      at?: string;
    }[];
    truncated: boolean;
  };
  expect(validateOut(structuredClone(blamed))).toEqual([]);
  expect(blamed.scope).toBe("alpha");
  expect(blamed.truncated).toBe(false);
  expect(blamed.entries).toEqual([
    {
      id: note.id,
      scope: "alpha",
      revision: 2,
      actor: { kind: "human", id: "owner-editor" },
      at: day(2),
    },
  ]);
  expect(writes()).toBe(beforeWrites);
});

test("memory blame uses destination history for moved notes instead of source textRevision", async () => {
  const { call, setTime, setActor } = setupHistory({ withProject: true });
  setTime(day(1));
  setActor({ kind: "agent", id: "device-author" });
  const src = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "v1 moved text",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(2));
  await call("memory.add", {
    id: src.id,
    text: "v2 moved text",
    expectRevision: 1,
  });
  setTime(day(3));
  await call("memory.add", {
    id: src.id,
    text: "v3 moved text",
    expectRevision: 2,
  });
  setTime(day(4));
  setActor({ kind: "human", id: "mover" });
  const moved = (await call("memory.move", {
    id: src.id,
    to: "project",
    expectRevision: 3,
  })) as { to: string };
  const blamed = (await call("memory.blame", {
    scope: "alpha",
    level: "project",
  })) as {
    entries: {
      id: string;
      scope: string;
      revision: number;
      at?: string;
      actor?: Actor;
      movedFrom?: string;
    }[];
  };
  expect(blamed.entries).toEqual([
    {
      id: moved.to,
      scope: "alpha",
      revision: 1,
      at: day(4),
      actor: { kind: "human", id: "mover" },
      movedFrom: src.id,
    },
  ]);
});

test("memory blame reports compacted history explicitly without inventing missing actors", async () => {
  const { call, setTime, setActor, setCompacted } = setupHistory();
  setTime(day(1));
  setActor({ kind: "agent", id: "author-one" });
  const plain = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "plain alpha note",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(2));
  setActor({ kind: "human", id: "text-author" });
  const meta = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "metadata alpha note",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(3));
  setActor({ kind: "agent", id: "meta-actor" });
  await call("memory.add", {
    validTo: "2099-01-01T00:00:00.000Z",
    id: meta.id,
    expectRevision: 1,
  });
  setCompacted(true);
  const blamed = (await call("memory.blame", { scope: "alpha" })) as {
    compacted?: boolean;
    entries: {
      id: string;
      revision: number;
      actor?: Actor;
      compacted?: boolean;
    }[];
  };
  expect(blamed.compacted).toBe(true);
  expect(blamed.entries.find((row) => row.id === plain.id)?.actor).toEqual({
    kind: "agent",
    id: "author-one",
  });
  const metaRow = blamed.entries.find((row) => row.id === meta.id)!;
  expect(metaRow.compacted).toBe(true);
  expect(metaRow.revision).toBe(1);
  expect(metaRow.actor).toBeUndefined();
});

test("memory blame pages without gaps or repeats across device and project stores", async () => {
  const { call, setTime } = setupHistory({ withProject: true });
  for (let i = 1; i <= 3; i += 1) {
    setTime(day(i));
    await call("memory.add", {
      level: "device",
      scope: "alpha",
      text: `device alpha entry ${i} distinct payload ${i * 31}`,
      tags: ["fact"],
    });
    await call("memory.add", {
      level: "project",
      scope: "alpha",
      text: `project alpha entry ${i} distinct payload ${i * 37}`,
      tags: ["fact"],
    });
  }
  const seen: string[] = [];
  let after: string | undefined;
  for (;;) {
    const page = (await call("memory.blame", {
      scope: "alpha",
      limit: 2,
      ...(after === undefined ? {} : { after }),
    })) as { entries: { id: string }[]; truncated: boolean; next?: string };
    seen.push(...page.entries.map((entry) => entry.id));
    if (!page.truncated) {
      expect(page.next).toBeUndefined();
      break;
    }
    after = page.next;
  }
  expect(seen).toHaveLength(6);
  expect(new Set(seen).size).toBe(6);
});

test("memory blame input schema requires scope and rejects unknown fields", () => {
  const blameIn = blockSchema("memory", "blame.input.json");
  expect(blameIn({ scope: "alpha" })).toEqual([]);
  expect(blameIn({})).not.toEqual([]);
  expect(blameIn({ scope: "alpha", extra: 1 })).not.toEqual([]);
});

test("a pending proposal cannot take credit for accepted text before or after compaction", async () => {
  const { device, call, setActor, setCompacted } = setupHistory();
  const id = "device/note-1";
  device.state.put(
    "note/000000001",
    {
      text: "accepted",
      scope: "alpha",
      tags: ["rule"],
      links: [],
      previous: [],
    },
    { expectRevision: 0 },
  );
  setActor({ kind: "agent", id: "proposer" });
  await call("memory.add", { id, text: "pending", expectRevision: 1 });
  expect(await call("memory.blame", { scope: "alpha" })).toMatchObject({
    entries: [{ id, revision: 1, actor: { id: "agent-one" } }],
  });
  setCompacted(true);
  const result = await call("memory.blame", { scope: "alpha" });
  expect(result).toMatchObject({
    entries: [{ id, revision: 1, unavailable: true, compacted: true }],
  });
  expect(JSON.stringify(result)).not.toContain("proposer");
});

test("a compacted move with a later metadata edit never credits the metadata writer", async () => {
  const { call, setActor, setCompacted } = setupHistory({ withProject: true });
  const { id } = await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "first",
    tags: ["fact"],
  });
  await call("memory.add", { id, text: "second", expectRevision: 1 });
  const { to } = await call("memory.move", {
    id,
    to: "project",
    expectRevision: 2,
  });
  setActor({ kind: "agent", id: "metadata-writer" });
  await call("memory.add", {
    validTo: "2099-01-01T00:00:00.000Z",
    id: to,
    expectRevision: 1,
  });
  setCompacted(true);
  const result = await call("memory.blame", { scope: "alpha" });
  expect(result).toMatchObject({
    entries: [{ id: to, unavailable: true, compacted: true }],
  });
  expect(JSON.stringify(result)).not.toContain("metadata-writer");
  expect(
    blockSchema("memory", "blame.output.json")(structuredClone(result)),
  ).toEqual([]);
});

test("blame excludes proposed and rejected rules", async () => {
  const { call, device } = setupHistory();
  for (const [index, status] of ["proposed", "rejected"].entries())
    device.state.put(
      "note/" + String(index + 1).padStart(9, "0"),
      {
        status,
        text: "draft",
        scope: "alpha",
        tags: ["rule"],
        links: [],
        previous: [],
      },
      { expectRevision: 0 },
    );
  expect(await call("memory.blame", { scope: "alpha" })).toMatchObject({
    entries: [],
  });
});

test("blame keeps the text author across identical resubmissions with new tags", async () => {
  const { call, setActor, setTime, setCompacted } = setupHistory();
  const text = "keep this wording";
  const { id } = await call("memory.add", {
    level: "device",
    scope: "alpha",
    text,
    tags: ["fact"],
  });
  setActor({ kind: "agent", id: "tagger" });
  for (const rev of [1, 2]) {
    setTime(day(rev + 1));
    await call("memory.add", {
      id,
      text,
      tags: ["fact", "tag" + rev],
      expectRevision: rev,
    });
  }
  expect(await call("memory.blame", { scope: "alpha" })).toMatchObject({
    entries: [{ id, revision: 1, actor: { id: "agent-one" }, at: day(1) }],
  });
  setCompacted(true);
  const result = await call("memory.blame", { scope: "alpha" });
  expect(result).toMatchObject({ entries: [{ id, unavailable: true }] });
  expect(JSON.stringify(result)).not.toContain("tagger");
});

test("one memory blame call looks at a bounded number of notes and next reaches the rest", async () => {
  const { device, call } = setupHistory();
  const put = (n: number, scope: string) =>
    device.state.put(
      `note/${String(n).padStart(9, "0")}`,
      {
        text: `note ${n}`,
        scope,
        tags: ["fact"],
        links: [],
        previous: [],
      },
      { expectRevision: 0 },
    );
  put(1, "alpha");
  for (let n = 2; n <= 2001; n += 1) put(n, "beta");
  const pages: { entries: { id: string }[]; next?: string }[] = [];
  let after: string | undefined;
  do {
    const page = (await call("memory.blame", {
      scope: "alpha",
      limit: 1,
      ...(after === undefined ? {} : { after }),
    })) as (typeof pages)[number];
    pages.push(page);
    after = page.next;
  } while (after !== undefined && pages.length < 5);
  expect(pages.map((page) => page.next)).toEqual(["d:1002", "d:2", undefined]);
  expect(pages.map((page) => page.entries.map((entry) => entry.id))).toEqual([
    [],
    [],
    ["device/note-1"],
  ]);
});
