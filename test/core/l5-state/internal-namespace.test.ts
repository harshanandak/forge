import { expect, setDefaultTimeout, test } from "bun:test";
import { deepStrictEqual as equal } from "node:assert/strict";
import { StateOwner } from "../../../src/core/state/index.ts";
import type { NamespaceFamilyPolicies } from "../../../src/core/state/families.ts";
import { validateStateEvent } from "../../../src/generated/validators.ts";
import { actor, fixture } from "./retention.fixture.ts";

setDefaultTimeout(30_000);

const builtin = "~builtin/forge-report-v1";
const digest = "0123456789abcdef".repeat(4);
const copy = `~copy/report/${digest}`;
const create = { expectRevision: 0 };

async function withOwner(
  use: (owner: StateOwner) => void,
  families: NamespaceFamilyPolicies = [],
) {
  const { db, close } = await fixture();
  try {
    const owner = new StateOwner(db, { now: () => 1000 }, families);
    owner.initialize();
    use(owner);
  } finally {
    await close();
  }
}

test.each([
  builtin,
  copy,
  `~builtin/${"a".repeat(64)}`,
  `~copy/${"a".repeat(61)}/${digest}`,
  `forge.local/${"a".repeat(120)}`,
  "forge.local/forge-memory",
])("scoped writes, reads and deletion in %s", (namespace) =>
  withOwner((owner) => {
    const client = owner.client(namespace, actor);
    const other = owner.client("forge/other", actor);
    const competitor = other.put("row", "competing", create);
    const below = client.put("before", "below bound", create);
    const first = client.put("row", "first", create);
    expect(first.namespace).toBe(namespace);
    expect(() => client.put("row", "stale", create)).toThrow(
      "Expected revision 0",
    );
    const second = client.put("row", "second", { expectRevision: 1 });
    expect(client.get("row")).toEqual(second);
    expect(client.list()).toEqual([below, second]);
    expect(client.listRange({ from: "row", limit: 2 })).toEqual([second]);
    const events = client.events("row");
    const change = (name: string, revision: number) => ({
      namespace,
      revision,
      type: `${namespace}:record.${name}@1`,
    });
    expect(events).toMatchObject([change("updated", 1), change("updated", 2)]);
    equal(client.history({ key: "row", limit: 3 }), events.toReversed());
    const deleted = client.delete("row", { expectRevision: second.revision });
    expect(client.get("row")).toBeUndefined();
    expect(other.get("row")).toEqual(competitor);
    expect(deleted).toMatchObject(change("deleted", 3));
    expect(client.events("row")).toEqual([...events, deleted]);
    const prefix = `${namespace}:record.updated@`;
    const max = prefix.padEnd(200, "1");
    expect(validateStateEvent({ ...events[0], type: max }).ok).toBe(true);
    for (const type of [`${prefix}01`, `${prefix}1\n`, `${max}1`])
      expect(validateStateEvent({ ...events[0], type }).ok).toBe(false);
  }),
);

const policies: NamespaceFamilyPolicies = [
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
];
test("a copy namespace keeps batch, allocation, fences and family admission", () =>
  withOwner((owner) => {
    const holder = { actor, session: { id: "namespace-test" } };
    const first = owner.acquire(copy, "subject", holder, 60_000, "first");
    owner.release(copy, first);
    const fence = owner.acquire(copy, "subject", holder, 60_000, "second");
    const entries = [{ key: "item:1", value: "batch", ...create }];
    expect(() => owner.putMany(copy, entries, actor, { fence: first })).toThrow(
      "LEASE_STALE",
    );
    expect(owner.list(copy)).toEqual([]);
    const batch = owner.putMany(copy, entries, actor, { fence });
    expect(owner.get(copy, "item:1")).toEqual(batch[0]);
    const allocate = (value: unknown) =>
      owner.putNext(copy, "item:", () => ({ value }), actor, { fence });
    expect(() => allocate(false)).toThrow("ITEM_VALUE");
    expect(allocate("next").key).toBe("item:2");
    equal(owner.get(copy, "allocation:item:")?.value, {
      prefix: "item:",
      number: 2,
    });
    expect(() =>
      owner.put(copy, "other", "no", actor, { ...create, fence }),
    ).toThrow("STATE_FAMILY_UNDECLARED");
    expect(owner.get(copy, "other")).toBeUndefined();
    expect(owner.lease(copy, "subject")).toEqual(fence);
  }, policies));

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
])("owner refuses malformed namespace %j", (namespace) =>
  withOwner((owner) => {
    expect(() => owner.put(namespace, "row", true, actor, create)).toThrow(
      "Invalid namespace",
    );
  }),
);
