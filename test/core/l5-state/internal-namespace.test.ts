import { expect, setDefaultTimeout, test } from "bun:test";
import { StateOwner } from "../../../src/core/state/index.ts";
import { actor, fixture } from "./retention.fixture.ts";

setDefaultTimeout(30_000);

const builtin = "~builtin/forge-report-v1";
const digest = "0123456789abcdef".repeat(4);
const copy = `~copy/report/${digest}`;
const create = { expectRevision: 0 };

test.each([
  builtin,
  copy,
  `~builtin/${"a".repeat(64)}`,
  `~copy/${"a".repeat(61)}/${digest}`,
  `forge.local/${"a".repeat(120)}`,
  "forge.local/forge-memory",
])("owner writes and reads the exact namespace %s", async (namespace) => {
  const { owner, close } = await fixture();
  try {
    owner.initialize();
    const first = owner.put(namespace, "row", "first", actor, create);
    expect(first.namespace).toBe(namespace);
    expect(() => owner.put(namespace, "row", "stale", actor, create)).toThrow(
      "Expected revision 0",
    );
    const second = owner.put(namespace, "row", "second", actor, {
      expectRevision: first.revision,
    });
    const client = owner.client(namespace, actor);
    expect(client.get("row")).toEqual(second);
    expect(client.list()).toEqual([second]);
    expect(client.listRange({ from: "row", limit: 1 })).toEqual([second]);
    const events = client.events("row");
    expect(
      events.map(({ namespace, revision, type }) => ({
        namespace,
        revision,
        type,
      })),
    ).toEqual(
      [1, 2].map((revision) => ({
        namespace,
        revision,
        type: `${namespace}:record.updated@1`,
      })),
    );
    expect(client.history({ key: "row", limit: 2 })).toEqual(
      events.toReversed(),
    );
  } finally {
    await close();
  }
});

test("a copy namespace keeps batch, allocation, fences and family admission", async () => {
  const { db, close } = await fixture();
  try {
    const owner = new StateOwner(db, { now: () => 1000 }, [
      {
        namespace: copy,
        families: {
          entry: {
            key: /^item:[1-9][0-9]*$/,
            admit: (_key, value) =>
              typeof value === "string" ? undefined : "ITEM_VALUE",
          },
          allocation: { key: /^allocation:item:$/, admit: () => undefined },
        },
      },
    ]);
    owner.initialize();
    const holder = { actor, session: { id: "namespace-test" } };
    const first = owner.acquire(copy, "subject", holder, 60_000, "first");
    owner.release(copy, first);
    const fence = owner.acquire(copy, "subject", holder, 60_000, "second");
    const entries = [{ key: "item:1", value: "batch", ...create }];
    expect(() =>
      owner.putMany(copy, entries, actor, { fence: first }),
    ).toThrow();
    expect(owner.list(copy)).toEqual([]);
    const batch = owner.putMany(copy, entries, actor, { fence });
    expect(owner.get(copy, "item:1")).toEqual(batch[0]);
    const allocate = (value: unknown) =>
      owner.putNext(copy, "item:", () => ({ value }), actor, { fence });
    expect(() => allocate(false)).toThrow("ITEM_VALUE");
    expect(allocate("next").key).toBe("item:2");
    expect(owner.get(copy, "allocation:item:")?.value).toEqual({
      prefix: "item:",
      number: 2,
    });
    expect(() =>
      owner.put(copy, "other", "no", actor, { ...create, fence }),
    ).toThrow("STATE_FAMILY_UNDECLARED");
    expect(owner.get(copy, "other")).toBeUndefined();
    expect(owner.lease(copy, "subject")).toEqual(fence);
  } finally {
    await close();
  }
});

test.each([
  "~builtin/a--b",
  "~builtin/a/b",
  `~builtin/${"a".repeat(65)}`,
  `~copy/report/${digest.slice(1)}`,
  `~copy/report/${digest.toUpperCase()}`,
  `~copy/${"a".repeat(62)}/${digest}`,
  `${copy}\n`,
  "forge..local/example",
  `forge.local/${"a".repeat(121)}`,
])("owner refuses malformed namespace %j", async (namespace) => {
  const { owner, close } = await fixture();
  try {
    owner.initialize();
    expect(() => owner.put(namespace, "row", true, actor, create)).toThrow(
      "Invalid namespace",
    );
  } finally {
    await close();
  }
});
