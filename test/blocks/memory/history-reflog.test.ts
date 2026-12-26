import { expect, setDefaultTimeout, test } from "bun:test";
import { ForgeFailure } from "../../../src/contract/author.ts";
import type { Actor } from "../../../src/generated/types.ts";
import { blockSchema } from "./lib.ts";
import { day, setupHistory } from "./history-store.ts";

setDefaultTimeout(30_000);

test("memory reflog pages newest first without gaps or repeats and classifies all six kinds", async () => {
  const { call, setTime, setActor, writes } = setupHistory({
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
    text: "ephemeral value",
    tags: ["fact"],
  })) as { id: string };
  await call("memory.forget", {
    id: third.id,
    expectRevision: 1,
    approval: { by: "agent", reason: "done" },
  });
  setTime("2026-12-01T10:05:00.000Z");
  await call("memory.forget", {
    id: third.id,
    expectRevision: 2,
    undo: true,
    approval: { by: "agent", reason: "undo" },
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
  for (;;) {
    const page = (await call("memory.reflog", {
      limit: 2,
      ...(cursor === undefined ? {} : { cursor }),
    })) as { entries: typeof collected; truncated: boolean; next?: string };
    expect(validateOut(page)).toEqual([]);
    expect(page.entries.length).toBeLessThanOrEqual(2);
    collected.push(...page.entries);
    if (!page.truncated) {
      expect(page.next).toBeUndefined();
      break;
    }
    cursor = page.next;
  }
  expect(writes()).toBe(beforeWrites);
  const keys = collected.map((row) => `${row.id}@${row.revision}`);
  expect(new Set(keys).size).toBe(keys.length);
  for (let i = 1; i < collected.length; i += 1)
    expect(Date.parse(collected[i - 1]!.at)).toBeGreaterThanOrEqual(
      Date.parse(collected[i]!.at),
    );
  expect([...new Set(collected.map((row) => row.kind))].sort()).toEqual([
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

test("memory reflog fails with STALE_SNAPSHOT when history changes between pages and rejects bad cursors", async () => {
  const { call, setTime } = setupHistory();
  for (let i = 1; i <= 3; i += 1) {
    setTime(day(i));
    await call("memory.add", {
      level: "device",
      scope: "alpha",
      text: `note number ${i} distinct text ${i * 19}`,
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
    text: "concurrent change",
    tags: ["fact"],
  });
  let stale: unknown;
  try {
    await call("memory.reflog", { limit: 2, cursor: first.next });
  } catch (error) {
    stale = error;
  }
  expect(stale).toBeInstanceOf(ForgeFailure);
  expect((stale as ForgeFailure).error.code).toBe("STALE_SNAPSHOT");
  let bad: unknown;
  try {
    await call("memory.reflog", { cursor: "bad-cursor" });
  } catch (error) {
    bad = error;
  }
  expect(bad).toBeInstanceOf(ForgeFailure);
  expect((bad as ForgeFailure).error.code).toBe("INPUT_INVALID");
});

test("memory reflog reports compacted history explicitly and rejects pre-compaction cursors", async () => {
  const { call, setTime, setCompacted, writes } = setupHistory();
  for (let i = 1; i <= 3; i += 1) {
    setTime(day(i));
    await call("memory.add", {
      level: "device",
      scope: "alpha",
      text: `item before compaction ${i} unique`,
      tags: ["fact"],
    });
  }
  const page1 = (await call("memory.reflog", { limit: 1 })) as { next: string };
  setCompacted(true);
  const beforeWrites = writes();
  expect(await call("memory.reflog", { limit: 10 })).toEqual({
    entries: [],
    truncated: false,
    compacted: true,
  });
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

test("memory reflog hides another scope's notes including moved and forgotten tombstones and never exposes text", async () => {
  const { call, setTime, writes } = setupHistory({ withProject: true });
  setTime(day(1));
  await call("memory.add", {
    level: "device",
    scope: "general",
    text: "general visible",
    tags: ["fact"],
  });
  setTime(day(2));
  const alpha = (await call("memory.add", {
    level: "device",
    scope: "alpha",
    text: "alpha secret body",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(3));
  const beta = (await call("memory.add", {
    level: "device",
    scope: "beta",
    text: "beta hidden body",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(4));
  const betaMoved = (await call("memory.add", {
    level: "device",
    scope: "beta",
    text: "beta moved body",
    tags: ["fact"],
  })) as { id: string };
  setTime(day(5));
  await call("memory.move", {
    id: betaMoved.id,
    to: "project",
    expectRevision: 1,
  });
  await call("memory.forget", {
    id: beta.id,
    expectRevision: 1,
    approval: { by: "agent", reason: "remove beta" },
  });
  await call("memory.forget", {
    id: alpha.id,
    expectRevision: 1,
    approval: { by: "agent", reason: "remove alpha" },
  });
  const beforeWrites = writes();
  const visible = JSON.stringify(await call("memory.reflog", { limit: 50 }));
  expect(visible).not.toContain(beta.id);
  expect(visible).not.toContain(betaMoved.id);
  expect(visible).not.toContain("beta hidden body");
  expect(visible).not.toContain("alpha secret body");
  expect(visible).toContain(alpha.id);
  expect(writes()).toBe(beforeWrites);
});

test("memory reflog input schema rejects unknown fields and bad cursors", () => {
  const reflogIn = blockSchema("memory", "reflog.input.json", ["defs.json"]);
  expect(reflogIn({})).toEqual([]);
  expect(reflogIn({ unknown: true })).not.toEqual([]);
  expect(reflogIn({ cursor: "bad" })).not.toEqual([]);
});
