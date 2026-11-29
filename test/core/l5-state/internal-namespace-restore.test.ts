import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { decodeCheckpoint } from "../../../src/core/state/checkpoint.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { validateStateEvent } from "../../../src/generated/validators.ts";
import { actor, fixture } from "./retention.fixture.ts";

setDefaultTimeout(30_000);

const namespace = `~copy/report/${"a".repeat(64)}`;
const eventType = `${namespace}:record.updated@1`;
const clock = { now: () => 1000 };
const options = { expectRevision: 0, requestId: "seed" };

test.each(["forge.local/forge-memory", namespace])(
  "state events preserve the local event grammar for %s",
  (namespace) => {
    const at = new Date(0).toISOString();
    const event = { namespace, key: "row", revision: 1, at, actor };
    const prefix = `${namespace}:record.updated@`;
    const max = prefix.padEnd(200, "1");
    expect(validateStateEvent({ ...event, type: max }).ok).toBe(true);
    for (const type of [`${prefix}01`, `${prefix}1\n`, `${max}1`])
      expect(validateStateEvent({ ...event, type }).ok).toBe(false);
  },
);

test.each([false, true])(
  "restore preserves internal state with compaction=%s",
  async (compact) => {
    const source = await fixture();
    const directory = realpathSync(
      mkdtempSync(join(tmpdir(), "forge-namespace-")),
    );
    try {
      source.owner.initialize();
      const record = source.owner.put(namespace, "row", true, actor, options);
      expect(source.owner.events(namespace)[0]?.type).toBe(eventType);
      if (compact) expect(source.owner.compact(8, 0, 0)).toBe(1);
      const snapshot = source.owner.export();
      const store = createSqliteStore(directory);
      const target = await store.open({ path: "state.db", readOnly: false });
      if (!target.ok) throw new Error(target.unavailable.reason);
      try {
        const owner = new StateOwner(target.handle.value, clock);
        owner.initialize();
        owner.restore(snapshot);
        expect(owner.put(namespace, "row", true, actor, options)).toEqual(
          record,
        );
      } finally {
        await target.handle.close();
      }
      const reopened = await store.open({ path: "state.db", readOnly: true });
      if (!reopened.ok) throw new Error(reopened.unavailable.reason);
      try {
        const owner = new StateOwner(reopened.handle.value, clock);
        expect(owner.get(namespace, "row")).toEqual(record);
        if (compact)
          expect(() => owner.events(namespace)).toThrow("CHECKPOINT_REQUIRED");
        else expect(owner.events(namespace)).toEqual(snapshot.events);
      } finally {
        await reopened.handle.close();
      }
    } finally {
      await source.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("restore rejects an event whose type names a different valid namespace", async () => {
  const source = await fixture();
  const target = await fixture();
  try {
    source.owner.initialize();
    target.owner.initialize();
    source.owner.put(namespace, "row", true, actor, { expectRevision: 0 });
    source.db.run("UPDATE state_events SET body=json_set(body,'$.type',?)", [
      eventType.replace("/report/", "/copied/"),
    ]);
    expect(() => target.owner.restore(source.owner.export())).toThrow(
      /state_events/,
    );
    expect(target.owner.get(namespace, "row")).toBeUndefined();
  } finally {
    await source.close();
    await target.close();
  }
});

test("checkpoint codec admits bounded namespaces in tuples", () => {
  const checkpoint = {
    header: [2, "lineage", 2, 1, 1, 1],
    live: [],
    deleted: [[namespace, "row", 1, 2]],
    leases: [],
    receipts: [],
    floors: [],
    reservations: [],
    denied: [],
  } as const;
  expect(decodeCheckpoint(JSON.stringify(checkpoint))).toEqual(checkpoint);
  expect(() =>
    decodeCheckpoint(
      JSON.stringify({
        ...checkpoint,
        deleted: [[`${namespace}\n`, "row", 1, 2]],
      }),
    ),
  ).toThrow(/checkpoint/i);
});
