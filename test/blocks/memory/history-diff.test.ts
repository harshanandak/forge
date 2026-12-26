import { expect, setDefaultTimeout, test } from "bun:test";
import type { Actor } from "../../../src/generated/types.ts";
import { blockSchema } from "./lib.ts";
import { day, setupHistory } from "./history-store.ts";

setDefaultTimeout(30_000);

test("memory diff defaults to last two revisions, supports explicit range, fences text and writes nothing", async () => {
  const { call, setTime, setActor, writes } = setupHistory();
  const validateOut = blockSchema("memory", "diff.output.json");
  setTime(day(1));
  setActor({ kind: "agent", id: "author-1" });
  const added = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "line one\nline two",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(2));
  setActor({ kind: "human", id: "editor-1" });
  await call("memory.add", {
    id: added.id,
    text: "line one\nline two edited",
    tags: ["fact", "updated"],
    expectRevision: 1,
  });
  setTime(day(3));
  setActor({ kind: "agent", id: "author-2" });
  await call("memory.add", {
    id: added.id,
    text: "line one\nline three",
    scope: "beta",
    expectRevision: 2,
  });
  const beforeWrites = writes();
  const latest = (await call("memory.diff", { id: added.id })) as {
    status: string;
    compacted: boolean;
    changed: boolean;
    fromVersion: { revision: number; actor: Actor; source: string };
    toVersion: { revision: number; actor: Actor; source: string };
    fields: {
      text: { before: { kind: string; text: string }; after: { text: string } };
      scope: { before: string | null; after: string | null };
    };
  };
  expect(validateOut(structuredClone(latest))).toEqual([]);
  expect(latest.status).toBe("found");
  expect(latest.compacted).toBe(false);
  expect(latest.changed).toBe(true);
  expect(latest.fromVersion).toMatchObject({
    revision: 2,
    actor: { kind: "human", id: "editor-1" },
    source: "event",
  });
  expect(latest.toVersion).toMatchObject({
    revision: 3,
    actor: { kind: "agent", id: "author-2" },
    source: "event",
  });
  expect(latest.fields.text.before.kind).toBe("untrusted");
  expect(latest.fields.text.before.text).toBe("line one\nline two edited");
  expect(latest.fields.text.after.text).toBe("line one\nline three");
  expect(latest.fields.scope).toEqual({ before: "alpha", after: "beta" });

  const full = (await call("memory.diff", {
    id: added.id,
    from: 1,
    to: 3,
  })) as typeof latest;
  expect(validateOut(structuredClone(full))).toEqual([]);
  expect(full.fromVersion.revision).toBe(1);
  expect(full.toVersion.revision).toBe(3);
  expect(full.fields.text.before.text).toBe("line one\nline two");
  expect(writes()).toBe(beforeWrites);
});

test("memory diff hides forgotten note text and follows moved notes like memory show", async () => {
  const { device, call, setTime, writes } = setupHistory({ withProject: true });
  setTime(day(1));
  const secret = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "TOP-SECRET-FORGOTTEN-MARKER",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(2));
  await call("memory.forget", {
    id: secret.id,
    expectRevision: 1,
    approval: { by: "agent", reason: "remove" },
  });
  const historyBefore = device.state.counts.history;
  const writesBefore = writes();
  const forgotten = (await call("memory.diff", { id: secret.id })) as {
    status: string;
  };
  expect(forgotten.status).toBe("forgotten");
  expect(JSON.stringify(forgotten)).not.toContain(
    "TOP-SECRET-FORGOTTEN-MARKER",
  );
  expect(device.state.counts.history).toBe(historyBefore);
  expect(writes()).toBe(writesBefore);

  setTime(day(3));
  await call("memory.forget", {
    id: secret.id,
    expectRevision: 2,
    undo: true,
    approval: { by: "agent", reason: "restore" },
  });
  const across = (await call("memory.diff", {
    id: secret.id,
    from: 2,
    to: 3,
  })) as { status: string; fromVersion: { wasForgotten?: boolean } };
  expect(across.status).toBe("found");
  expect(across.fromVersion.wasForgotten).toBe(true);

  setTime(day(4));
  const moving = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "moving note v1",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(5));
  const moved = (await call("memory.move", {
    id: moving.id,
    to: "project",
    expectRevision: 1,
  })) as { to: string };
  const followed = (await call("memory.diff", { id: moving.id })) as {
    status: string;
    id: string;
    movedFrom?: string;
  };
  expect(followed).toMatchObject({
    status: "found",
    id: moved.to,
    movedFrom: moving.id,
  });

  const outside = setupHistory({ withProject: false });
  outside.device.state.put(
    "note/000000001",
    {
      text: "",
      tags: [],
      links: [],
      previous: [],
      deleted: true,
      movedTo: moved.to,
    },
    { expectRevision: 0 },
  );
  const pointer = (await outside.call("memory.diff", {
    id: "device/note-1",
  })) as { status: string; to?: string };
  expect(pointer.status).toBe("moved");
  expect(pointer.to).toBe(moved.to);
});

test("memory diff reports compacted history explicitly and falls back to retained versions without inventing actors", async () => {
  const { call, setTime, setCompacted, writes } = setupHistory();
  setTime(day(1));
  const note = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "v1 text",
    tags: ["fact"],
  })) as { id: string };
  for (let rev = 2; rev <= 7; rev += 1) {
    setTime(day(rev));
    await call("memory.add", {
      id: note.id,
      text: `v${rev} text`,
      expectRevision: rev - 1,
    });
  }
  setCompacted(true);
  const beforeWrites = writes();
  const fallback = (await call("memory.diff", { id: note.id })) as {
    status: string;
    compacted: boolean;
    fromVersion: { revision: number; source: string; actor?: Actor };
    toVersion: { revision: number; source: string };
    fields: { text: { before: { text: string }; after: { text: string } } };
  };
  expect(fallback.status).toBe("found");
  expect(fallback.compacted).toBe(true);
  expect(fallback.fromVersion).toMatchObject({ revision: 6, source: "record" });
  expect(fallback.fromVersion.actor).toBeUndefined();
  expect(fallback.toVersion.revision).toBe(7);
  expect(fallback.fields.text.before.text).toBe("v6 text");
  expect(fallback.fields.text.after.text).toBe("v7 text");

  const missing = (await call("memory.diff", {
    id: note.id,
    from: 1,
    to: 7,
  })) as { status: string; compacted: boolean; missing: number[] };
  expect(missing).toMatchObject({
    status: "version_unavailable",
    compacted: true,
    missing: [1],
  });
  expect(writes()).toBe(beforeWrites);
});

test("memory diff input schema rejects missing id and invalid revisions", () => {
  const diffIn = blockSchema("memory", "diff.input.json");
  expect(diffIn({ id: "device/note-1" })).toEqual([]);
  expect(diffIn({})).not.toEqual([]);
  expect(diffIn({ id: "device/note-1", from: 0 })).not.toEqual([]);
});

test("diff keeps device text revisions across a move", async () => {
  const { call } = setupHistory({ withProject: true });
  const { id } = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "first",
    tags: ["fact"],
  })) as { id: string };
  await call("memory.add", { id, text: "second", expectRevision: 1 });
  await call("memory.move", { id, to: "project", expectRevision: 2 });
  for (const range of [{}, { from: 1, to: 2 }])
    expect(await call("memory.diff", { id, ...range })).toMatchObject({
      changed: true,
      fields: {
        text: { before: { text: "first" }, after: { text: "second" } },
      },
    });
});

test("diff of a moved note never credits the mover for an unchanged earlier text", async () => {
  const { call, setActor } = setupHistory({ withProject: true });
  setActor({ kind: "agent", id: "author" });
  const { id } = await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "same text",
    tags: ["fact"],
  });
  await call("memory.add", {
    id,
    text: "same text",
    tags: ["fact", "new"],
    expectRevision: 1,
  });
  setActor({ kind: "human", id: "mover" });
  await call("memory.move", { id, to: "project", expectRevision: 2 });
  const out = (await call("memory.diff", { id, from: 1, to: 2 })) as {
    fromVersion: { source: string; actor?: Actor };
  };
  expect(out.fromVersion.source).toBe("record");
  expect(out.fromVersion.actor).toBeUndefined();
});

async function pendingEdit() {
  const store = setupHistory();
  const { call } = store;
  const id = "device/note-1";
  store.device.state.put(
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
  await call("memory.add", { id, text: "pending", expectRevision: 1 });
  return { ...store, id };
}

test("diff fences pending edits as unreviewed", async () => {
  const { call, id } = await pendingEdit();
  expect(await call("memory.diff", { id })).toMatchObject({
    changed: true,
    fields: {
      proposal: {
        before: null,
        after: {
          trust: "unreviewed",
          text: { kind: "untrusted", text: "pending" },
        },
      },
    },
  });
});

test("diff keeps the current record revision after compaction and flags missing metadata", async () => {
  const { call, id, setCompacted } = await pendingEdit();
  setCompacted(true);
  const out = await call("memory.diff", { id, from: 1, to: 2 });
  expect(out).toMatchObject({
    status: "found",
    metadataUnavailable: true,
    fromVersion: { revision: 1 },
    toVersion: { revision: 2 },
  });
  expect(
    blockSchema("memory", "diff.output.json")(structuredClone(out)),
  ).toEqual([]);
});

test("diff uses destination revisions after editing a moved note", async () => {
  const { call } = setupHistory({ withProject: true });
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
  await call("memory.add", { id: to, text: "third", expectRevision: 1 });
  for (const range of [{}, { from: 1, to: 2 }])
    expect(await call("memory.diff", { id: to, ...range })).toMatchObject({
      fields: {
        text: { before: { text: "second" }, after: { text: "third" } },
      },
    });
  for (const ref of [id, to])
    expect(await call("memory.diff", { id: ref })).toMatchObject({
      fromVersion: { revision: 1, source: "event" },
      toVersion: { revision: 2, source: "event" },
      fields: {
        text: { before: { text: "second" }, after: { text: "third" } },
      },
    });
});

test("diff never shows a moved note's source text under its new revision numbers after compaction", async () => {
  const { call, setCompacted } = setupHistory({ withProject: true });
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
  await call("memory.add", { id: to, text: "third", expectRevision: 1 });
  setCompacted(true);
  expect(await call("memory.diff", { id: to, from: 1, to: 2 })).toMatchObject({
    status: "version_unavailable",
    missing: [1],
    compacted: true,
  });
  for (const range of [{}, { from: 2, to: 3 }])
    expect(await call("memory.diff", { id: to, ...range })).toMatchObject({
      status: "found",
      fields: {
        text: { before: { text: "second" }, after: { text: "third" } },
      },
    });
});

test("diff of a moved note never mixes old and new revision numbers", async () => {
  const { call, setCompacted } = setupHistory({ withProject: true });
  const { id } = await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "first",
    tags: ["fact"],
  });
  await call("memory.add", { id, text: "second", expectRevision: 1 });
  await call("memory.add", { id, text: "third", expectRevision: 2 });
  const { to } = await call("memory.move", {
    id,
    to: "project",
    expectRevision: 3,
  });
  await call("memory.add", { id: to, text: "fourth", expectRevision: 1 });
  const texts = async (range: { from?: number; to?: number }) => {
    const out = (await call("memory.diff", { id: to, ...range })) as {
      fields?: { text?: { before: { text: string }; after: { text: string } } };
    };
    return [out.fields?.text?.before.text, out.fields?.text?.after.text];
  };
  expect(await texts({ from: 2, to: 3 })).toEqual(["second", "third"]);
  expect(await texts({ from: 1, to: 2 })).toEqual(["third", "fourth"]);
  setCompacted(true);
  expect(await texts({ from: 2, to: 3 })).toEqual(["second", "third"]);
  expect(await call("memory.diff", { id: to, from: 1, to: 2 })).toMatchObject({
    status: "version_unavailable",
    missing: [1],
  });
});

test("diff counts a moved note's tag-only edits as its new revisions", async () => {
  const { call, setCompacted } = setupHistory({ withProject: true });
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
  for (const [expectRevision, tag] of [
    [1, "one"],
    [2, "two"],
  ] as const)
    await call("memory.add", {
      id: to,
      text: "second",
      tags: ["fact", tag],
      expectRevision,
    });
  setCompacted(true);
  expect(await call("memory.diff", { id: to, from: 1, to: 3 })).toMatchObject({
    status: "version_unavailable",
    missing: [1],
  });
});

test("diff shows an edit that only changes the expiry date", async () => {
  const { call } = setupHistory();
  const added = (await call("memory.add", {
    level: "device",
    text: "staging is down",
  })) as { id: string };
  await call("memory.add", {
    id: added.id,
    text: "staging is down",
    validTo: "2099-01-01T00:00:00.000Z",
    expectRevision: 1,
  });
  expect(await call("memory.diff", { id: added.id })).toMatchObject({
    changed: true,
    fields: {
      validTo: { before: null, after: "2099-01-01T00:00:00.000Z" },
    },
  });
});
