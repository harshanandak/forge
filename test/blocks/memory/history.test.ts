import { expect, setDefaultTimeout, test } from "bun:test";
import { ForgeFailure } from "../../../src/contract/author.ts";
import type {
  Actor,
  StateEvent,
  StateRecord,
} from "../../../src/generated/types.ts";
import type { ExtendedStateClient } from "../../../src/ports/state.ts";
import type {
  ProjectStoreOptions,
  StoreLevels,
} from "../../../src/assembly/levels.ts";
import {
  accepted,
  blockSchema,
  decisionItems,
  loadEntry,
  memoryState,
  ownerApproval,
} from "./lib.ts";

setDefaultTimeout(30_000);

const CHECKPOINT_REQUIRED =
  "CHECKPOINT_REQUIRED: load the checkpoint before requesting retired history";

const projectId = "0123456789abcdef";
const day = (n: number) =>
  `2026-12-${String(n).padStart(2, "0")}T12:00:00.000Z`;

interface StoreHarness {
  readonly state: ExtendedStateClient &
    StoreLevels & {
      counts: {
        put: number;
        putMany: number;
        puttedRecords: number;
        history: number;
        events: number;
      };
    };
  readonly events: StateEvent[];
  setCompacted(value: boolean): void;
  setActor(actor: Actor): void;
  setTime(iso: string): void;
}

function makeStore(
  options: {
    readonly defaultScope?: string;
    readonly inProject?: boolean;
    readonly levels?: Partial<StoreLevels>;
  } = {},
): StoreHarness {
  let now = day(1);
  let actor: Actor = { kind: "agent", id: "agent-one" };
  let compacted = false;
  const events: StateEvent[] = [];
  const state = memoryState(undefined, {
    ...(options.defaultScope === undefined
      ? {}
      : { defaultScope: options.defaultScope }),
    ...(options.inProject === undefined
      ? {}
      : { inProject: options.inProject }),
    ...options.levels,
  });
  const stamp = (record: StateRecord) => {
    Object.assign(record, { updatedAt: now, updatedBy: actor });
    events.push({
      type: "forge/memory:record.updated@1",
      namespace: "forge/memory",
      key: record.key,
      revision: record.revision,
      at: now,
      actor,
      data: structuredClone(record.value),
    });
    return record;
  };
  const origPut = state.put.bind(state);
  const origPutMany = state.putMany.bind(state);
  state.put = (...args) => stamp(origPut(...args));
  state.putMany = (...args) => origPutMany(...args).map(stamp);
  state.events = (key?: string) => {
    state.counts.events += 1;
    if (compacted)
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message: CHECKPOINT_REQUIRED,
        retry: "never",
      });
    return key === undefined
      ? [...events]
      : events.filter((event) => event.key === key);
  };
  state.history = (opts) => {
    state.counts.history += 1;
    if (compacted)
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message: CHECKPOINT_REQUIRED,
        retry: "never",
      });
    return events
      .filter(
        (event) =>
          event.key === opts.key && event.revision < (opts.before ?? Infinity),
      )
      .reverse()
      .slice(0, opts.limit);
  };
  return {
    state,
    events,
    setCompacted: (value) => {
      compacted = value;
    },
    setActor: (next) => {
      actor = next;
    },
    setTime: (iso) => {
      now = iso;
    },
  };
}

function setup(
  options: {
    readonly defaultScope?: string;
    readonly withProject?: boolean;
  } = {},
) {
  let clock = day(1);
  const project = options.withProject
    ? makeStore({
        defaultScope: options.defaultScope ?? "alpha",
        inProject: true,
      })
    : undefined;
  const levels: Partial<StoreLevels> = options.withProject
    ? {
        inProject: true,
        defaultScope: options.defaultScope ?? "alpha",
        project: (_opts?: ProjectStoreOptions) =>
          Promise.resolve({
            identity: { id: projectId, name: "alpha" },
            projectId,
            state: project!.state,
          }),
      }
    : {
        inProject: false,
        defaultScope: options.defaultScope ?? "alpha",
      };
  const device = makeStore({ levels });
  const setTime = (iso: string) => {
    clock = iso;
    device.setTime(iso);
    project?.setTime(iso);
  };
  const setActor = (actor: Actor) => {
    device.setActor(actor);
    project?.setActor(actor);
  };
  const setCompacted = (value: boolean) => {
    device.setCompacted(value);
    project?.setCompacted(value);
  };
  const entry = loadEntry("memory", undefined, {
    Date: class extends Date {
      constructor() {
        super(clock);
      }
    },
  });
  const services = { state: device.state, levels: device.state };
  const call = async (op: string, input: unknown = {}, config = {}) =>
    (await entry[op]!({ input, config, services })) as Record<string, unknown>;
  const writes = () =>
    device.state.counts.put +
    device.state.counts.putMany +
    (project ? project.state.counts.put + project.state.counts.putMany : 0);
  return { device, project, call, setTime, setActor, setCompacted, writes };
}

test("memory reflog pages newest first without gaps or repeats and classifies all six change kinds", async () => {
  const { call, setTime, setActor, writes } = setup({
    defaultScope: "alpha",
    withProject: true,
  });
  const validateOut = blockSchema("memory", "reflog.output.json", [
    "defs.json",
  ]);
  setTime("2026-12-01T10:00:00.000Z");
  setActor({ kind: "agent", id: "writer-a" });
  const first = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "initial alpha fact",
    tags: ["fact"],
  })) as { id: string };
  setTime("2026-12-01T10:01:00.000Z");
  setActor({ kind: "human", id: "owner-1" });
  await call("memory.add", {
    id: first.id,
    text: "revised alpha fact",
    expectRevision: 1,
  });
  setTime("2026-12-01T10:02:00.000Z");
  setActor({ kind: "agent", id: "writer-b" });
  const second = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "replacement alpha fact",
    tags: ["fact"],
    replaces: [first.id],
    reason: "supersedes first note",
  })) as { id: string };
  setTime("2026-12-01T10:03:00.000Z");
  await call("memory.move", {
    id: second.id,
    to: "project",
    expectRevision: 1,
  });
  setTime("2026-12-01T10:04:00.000Z");
  const third = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "ephemeral secret value",
    tags: ["fact"],
  })) as { id: string };
  setTime("2026-12-01T10:04:00.000Z");
  await call("memory.forget", {
    id: third.id,
    expectRevision: 1,
    approval: { by: "agent", reason: "no longer needed" },
  });
  setTime("2026-12-01T10:05:00.000Z");
  await call("memory.forget", {
    id: third.id,
    expectRevision: 2,
    undo: true,
    approval: { by: "agent", reason: "bring it back" },
  });

  const beforeWrites = writes();
  const collected: {
    id: string;
    revision: number;
    at: string;
    actor: Actor;
    kind: string;
  }[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = (await call("memory.reflog", {
      limit: 2,
      ...(cursor === undefined ? {} : { cursor }),
    })) as {
      entries: typeof collected;
      truncated: boolean;
      next?: string;
    };
    expect(validateOut(page)).toEqual([]);
    expect(page.entries.length).toBeLessThanOrEqual(2);
    collected.push(...page.entries);
    pages += 1;
    if (!page.truncated) {
      expect(page.next).toBeUndefined();
      break;
    }
    expect(page.next).toBeDefined();
    cursor = page.next;
  }
  expect(writes()).toBe(beforeWrites);
  expect(pages).toBeGreaterThan(2);
  const keys = collected.map((row) => `${row.id}@${row.revision}`);
  expect(new Set(keys).size).toBe(keys.length);
  for (let i = 1; i < collected.length; i += 1)
    expect(Date.parse(collected[i - 1]!.at)).toBeGreaterThanOrEqual(
      Date.parse(collected[i]!.at),
    );
  const kinds = new Set(collected.map((row) => row.kind));
  expect([...kinds].sort()).toEqual([
    "added",
    "forgotten",
    "moved",
    "replaced",
    "restored",
    "revised",
  ]);
  const full = (await call("memory.reflog", { limit: 50 })) as {
    entries: typeof collected;
  };
  expect(collected).toEqual(full.entries);
});

test("memory reflog rejects a cursor with STALE_SNAPSHOT when history changes between pages", async () => {
  const { call, setTime } = setup({ defaultScope: "alpha" });
  for (let i = 1; i <= 3; i += 1) {
    setTime(day(i));
    await call("memory.add", {
      level: "device",
      scope: "alpha",
      text: `note number ${i} unique wording ${i * 17}`,
      tags: ["fact"],
    });
  }
  const first = (await call("memory.reflog", { limit: 2 })) as {
    truncated: boolean;
    next?: string;
  };
  expect(first.truncated).toBe(true);
  setTime(day(4));
  await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "concurrent writer changed the snapshot",
    tags: ["fact"],
  });
  let caught: unknown;
  try {
    await call("memory.reflog", { limit: 2, cursor: first.next });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeFailure);
  expect((caught as ForgeFailure).error.code).toBe("STALE_SNAPSHOT");
});

test("memory reflog rejects a malformed cursor", async () => {
  const { call } = setup({ defaultScope: "alpha" });
  let caught: unknown;
  try {
    await call("memory.reflog", { cursor: "not-a-cursor" });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeFailure);
  expect((caught as ForgeFailure).error.code).toBe("INPUT_INVALID");
});

test("memory reflog reports compacted history explicitly and rejects pre-compaction cursors", async () => {
  const { call, setTime, setCompacted, writes } = setup({
    defaultScope: "alpha",
  });
  for (let i = 1; i <= 3; i += 1) {
    setTime(day(i));
    await call("memory.add", {
      level: "device",
      scope: "alpha",
      text: `before compaction item ${i} distinct`,
      tags: ["fact"],
    });
  }
  const page1 = (await call("memory.reflog", { limit: 1 })) as {
    next: string;
  };
  setCompacted(true);
  const beforeWrites = writes();
  const compacted = (await call("memory.reflog", { limit: 10 })) as {
    entries: unknown[];
    truncated: boolean;
    compacted?: boolean;
    compactedSources?: string[];
  };
  expect(compacted.compacted).toBe(true);
  expect(compacted.compactedSources).toEqual(["device"]);
  expect(compacted.entries).toEqual([]);
  expect(compacted.truncated).toBe(false);
  expect(writes()).toBe(beforeWrites);
  let caught: unknown;
  try {
    await call("memory.reflog", { limit: 1, cursor: page1.next });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ForgeFailure);
  expect((caught as ForgeFailure).error.code).toBe("STALE_SNAPSHOT");
});

test("memory reflog hides another scope's notes and forgotten note text with zero writes", async () => {
  const { call, setTime, writes } = setup({ defaultScope: "alpha" });
  setTime(day(1));
  await call("memory.add", {
    level: "device",
    scope: "general",
    text: "general visible text",
    tags: ["fact"],
  });
  setTime(day(2));
  const alpha = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "alpha visible text",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(3));
  const beta = (await call("memory.add", {
    level: "device",
    scope: "beta",
    text: "beta hidden secret phrase",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(4));
  await call("memory.forget", {
    id: beta.id,
    expectRevision: 1,
    approval: { by: "agent", reason: "remove beta" },
  });
  setTime(day(5));
  await call("memory.forget", {
    id: alpha.id,
    expectRevision: 1,
    approval: { by: "agent", reason: "remove alpha" },
  });
  const beforeWrites = writes();
  const visible = await call("memory.reflog", { limit: 50 });
  const text = JSON.stringify(visible);
  expect(text).not.toContain(beta.id);
  expect(text).not.toContain("beta hidden secret phrase");
  expect(text).not.toContain("alpha visible text");
  expect(text).toContain(alpha.id);
  expect(writes()).toBe(beforeWrites);
  const onlyAlpha = (await call("memory.reflog", {
    scope: "alpha",
    limit: 50,
  })) as { entries: { scope?: string; id: string }[] };
  expect(onlyAlpha.entries.every((row) => row.scope === "alpha")).toBe(true);
  expect(onlyAlpha.entries.some((row) => row.id === beta.id)).toBe(false);
});

test("memory diff defaults to the last two revisions and returns fenced field and line diffs", async () => {
  const { call, setTime, setActor, writes } = setup({ defaultScope: "alpha" });
  const validateOut = blockSchema("memory", "diff.output.json", ["defs.json"]);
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
      text: {
        before: { kind: string; text: string };
        after: { kind: string; text: string };
        lines: { kind: string; text: { kind: string; text: string } }[];
      };
      scope: { before: string | null; after: string | null };
    };
  };
  expect(validateOut(latest)).toEqual([]);
  expect(latest.status).toBe("found");
  expect(latest.compacted).toBe(false);
  expect(latest.changed).toBe(true);
  expect(latest.fromVersion.revision).toBe(2);
  expect(latest.fromVersion.actor).toEqual({ kind: "human", id: "editor-1" });
  expect(latest.toVersion.revision).toBe(3);
  expect(latest.toVersion.actor).toEqual({ kind: "agent", id: "author-2" });
  expect(latest.fields.text.before.kind).toBe("untrusted");
  expect(latest.fields.text.after.text).toBe("line one\nline three");
  expect(latest.fields.scope).toEqual({ before: "alpha", after: "beta" });
  expect(
    latest.fields.text.lines.some(
      (line) => line.kind === "removed" && line.text.text === "line two edited",
    ),
  ).toBe(true);
  expect(
    latest.fields.text.lines.some(
      (line) => line.kind === "added" && line.text.text === "line three",
    ),
  ).toBe(true);
  const full = (await call("memory.diff", {
    id: added.id,
    from: 1,
    to: 3,
  })) as typeof latest;
  expect(validateOut(full)).toEqual([]);
  expect(full.fromVersion.revision).toBe(1);
  expect(full.toVersion.revision).toBe(3);
  expect(full.fields.text.before.text).toBe("line one\nline two");
  expect(writes()).toBe(beforeWrites);
});

test("memory diff hides forgotten note text and follows moved notes like memory show", async () => {
  const { device, call, setTime, writes } = setup({
    defaultScope: "alpha",
    withProject: true,
  });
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
    approval: { by: "agent", reason: "secret removed" },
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
  const acrossTombstone = (await call("memory.diff", {
    id: secret.id,
    from: 2,
    to: 3,
  })) as {
    status: string;
    fromVersion: { wasForgotten?: boolean };
  };
  expect(acrossTombstone.status).toBe("found");
  expect(acrossTombstone.fromVersion.wasForgotten).toBe(true);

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
  expect(followed.status).toBe("found");
  expect(followed.id).toBe(moved.to);
  expect(followed.movedFrom).toBe(moving.id);

  const outside = setup({ defaultScope: "alpha", withProject: false });
  const movedPointerResult = await (async () => {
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
    return (await outside.call("memory.diff", { id: "device/note-1" })) as {
      status: string;
      to?: string;
      next?: string;
    };
  })();
  expect(movedPointerResult.status).toBe("moved");
  expect(movedPointerResult.to).toBe(moved.to);
});

test("memory diff reports compacted history explicitly and falls back to retained record versions", async () => {
  const { call, setTime, setCompacted, writes } = setup({
    defaultScope: "alpha",
  });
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
    metadataUnavailable?: boolean;
    fromVersion: {
      revision: number;
      source: string;
      actorUnavailable?: boolean;
      actor?: Actor;
    };
    toVersion: { revision: number; source: string };
    fields: { text: { before: { text: string }; after: { text: string } } };
  };
  expect(fallback.status).toBe("found");
  expect(fallback.compacted).toBe(true);
  expect(fallback.metadataUnavailable).toBe(true);
  expect(fallback.fromVersion.revision).toBe(6);
  expect(fallback.fromVersion.source).toBe("record");
  expect(fallback.fromVersion.actorUnavailable).toBe(true);
  expect(fallback.fromVersion.actor).toBeUndefined();
  expect(fallback.toVersion.revision).toBe(7);
  expect(fallback.fields.text.before.text).toBe("v6 text");
  expect(fallback.fields.text.after.text).toBe("v7 text");
  const missing = (await call("memory.diff", {
    id: note.id,
    from: 1,
    to: 7,
  })) as {
    status: string;
    compacted: boolean;
    missing: number[];
  };
  expect(missing.status).toBe("version_unavailable");
  expect(missing.compacted).toBe(true);
  expect(missing.missing).toEqual([1]);
  expect(writes()).toBe(beforeWrites);
});

test("memory blame attributes current text past metadata writes and hides other scopes", async () => {
  const { call, setTime, setActor, writes } = setup({ defaultScope: "alpha" });
  const validateOut = blockSchema("memory", "blame.output.json", ["defs.json"]);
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
  await call("memory.propose-forget", { id: note.id, expectRevision: 2 });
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
      recordRevision: number;
      actor?: Actor;
      at?: string;
    }[];
    truncated: boolean;
  };
  expect(validateOut(blamed)).toEqual([]);
  expect(blamed.scope).toBe("alpha");
  expect(blamed.truncated).toBe(false);
  expect(blamed.entries.length).toBe(1);
  expect(blamed.entries[0]!).toMatchObject({
    id: note.id,
    scope: "alpha",
    revision: 2,
    recordRevision: 3,
    actor: { kind: "human", id: "owner-editor" },
    at: day(2),
  });
  expect(writes()).toBe(beforeWrites);
});

test("memory blame tracks moved notes by destination history without misattributing source textRevision", async () => {
  const { call, setTime, setActor } = setup({
    defaultScope: "alpha",
    withProject: true,
  });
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
      revision: number;
      recordRevision: number;
      actor?: Actor;
      movedFrom?: string;
      originTextRevision?: number;
    }[];
  };
  expect(blamed.entries).toHaveLength(1);
  expect(blamed.entries[0]!).toMatchObject({
    id: moved.to,
    revision: 1,
    recordRevision: 1,
    actor: { kind: "human", id: "mover" },
    movedFrom: src.id,
    originTextRevision: 3,
  });
});

test("memory blame reports compacted history explicitly without inventing missing actors", async () => {
  const { call, setTime, setActor, setCompacted } = setup({
    defaultScope: "alpha",
  });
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
  await call("memory.propose-forget", { id: meta.id, expectRevision: 1 });
  setCompacted(true);
  const blamed = (await call("memory.blame", { scope: "alpha" })) as {
    compacted?: boolean;
    entries: {
      id: string;
      revision: number;
      actor?: Actor;
      actorUnavailable?: boolean;
      compacted?: boolean;
    }[];
  };
  expect(blamed.compacted).toBe(true);
  const plainRow = blamed.entries.find((row) => row.id === plain.id)!;
  const metaRow = blamed.entries.find((row) => row.id === meta.id)!;
  expect(plainRow.compacted).toBe(true);
  expect(plainRow.actor).toEqual({ kind: "agent", id: "author-one" });
  expect(metaRow.compacted).toBe(true);
  expect(metaRow.revision).toBe(1);
  expect(metaRow.actorUnavailable).toBe(true);
  expect(metaRow.actor).toBeUndefined();
});

test("memory blame pages without gaps or repeats across device and project stores", async () => {
  const { call, setTime } = setup({
    defaultScope: "alpha",
    withProject: true,
  });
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

test("memory history input schemas enforce contracts and reject unknown fields", () => {
  const reflogIn = blockSchema("memory", "reflog.input.json", ["defs.json"]);
  const diffIn = blockSchema("memory", "diff.input.json", ["defs.json"]);
  const blameIn = blockSchema("memory", "blame.input.json", ["defs.json"]);
  expect(reflogIn({})).toEqual([]);
  expect(reflogIn({ unknown: true })).not.toEqual([]);
  expect(reflogIn({ cursor: "bad" })).not.toEqual([]);
  expect(diffIn({ id: "device/note-1" })).toEqual([]);
  expect(diffIn({})).not.toEqual([]);
  expect(diffIn({ id: "device/note-1", from: 0 })).not.toEqual([]);
  expect(blameIn({ scope: "alpha" })).toEqual([]);
  expect(blameIn({})).not.toEqual([]);
  expect(blameIn({ scope: "alpha", extra: 1 })).not.toEqual([]);
});

test("memory reflog and blame use accepted owner rules when classifying", async () => {
  const { call, setTime } = setup({ defaultScope: "alpha" });
  setTime(day(1));
  const rule = await accepted(call, {
    level: "device",
    scope: "alpha",
    text: "keep memory history read only",
    tags: ["rule"],
  });
  setTime(day(2));
  await call("memory.add", {
    id: rule.id,
    text: "keep memory history strictly read only",
    expectRevision: 2,
  });
  await call("memory.accept", {
    items: await decisionItems(call, [rule.id]),
    approval: ownerApproval,
  });
  const reflog = (await call("memory.reflog", { scope: "alpha" })) as {
    entries: { id: string; revision: number; kind: string }[];
  };
  expect(
    reflog.entries.some((row) => row.id === rule.id && row.revision === 1),
  ).toBe(true);
});
