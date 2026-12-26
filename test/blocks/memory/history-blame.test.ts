import { expect, setDefaultTimeout, test } from "bun:test";
import type { Actor } from "../../../src/generated/types.ts";
import { blockSchema } from "./lib.ts";
import { day, setupHistory } from "./history-store.ts";

setDefaultTimeout(30_000);

test("memory blame attributes current text past metadata writes, hides other scopes and skips forgotten notes", async () => {
  const { call, setTime, setActor, writes } = setupHistory();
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
      actor?: Actor;
      at?: string;
    }[];
    truncated: boolean;
  };
  expect(validateOut(blamed)).toEqual([]);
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
  await call("memory.propose-forget", { id: meta.id, expectRevision: 1 });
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
  const blameIn = blockSchema("memory", "blame.input.json", ["defs.json"]);
  expect(blameIn({ scope: "alpha" })).toEqual([]);
  expect(blameIn({})).not.toEqual([]);
  expect(blameIn({ scope: "alpha", extra: 1 })).not.toEqual([]);
});
