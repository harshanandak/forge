import { expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { checkpointCommitment } from "../../../src/core/state/checkpoint.ts";
import {
  RestoreConsistencyFailure,
  type StateOwner,
} from "../../../src/core/state/index.ts";
import { actor, fixture, ns as unrelated } from "./retention.fixture.ts";

setDefaultTimeout(30_000);

const ns = "~builtin/forge-report-sharing-v1";
const tombstoneType = `${ns}:record.retired@1`;

function retire(owner: StateOwner) {
  owner.retireNamespace(ns, actor);
}

async function store() {
  const result = await fixture();
  result.owner.initialize();
  return result;
}

test("retirement erases historical values, keeps unrelated events, and restores", async () => {
  const { owner, db, close } = await store();
  const target = await store();
  try {
    const marker = randomUUID();
    for (let revision = 0; revision < 5; revision++) {
      owner.put(ns, "deleted", { marker }, actor, { expectRevision: revision });
      owner.put(ns, "live", { marker }, actor, { expectRevision: revision });
      owner.put(unrelated, "key", { retired: true }, actor, {
        expectRevision: revision,
      });
    }
    owner.delete(ns, "deleted", actor, { expectRevision: 5 });
    const unrelatedEvents = () =>
      db.all("SELECT * FROM state_events WHERE namespace=? ORDER BY sequence", [
        unrelated,
      ]);
    const persistedMarker = () =>
      db.get(
        "SELECT 1 FROM state_events WHERE instr(body,?) UNION ALL SELECT 1 FROM state_records WHERE instr(body,?) LIMIT 1",
        [marker, marker],
      );
    const before = unrelatedEvents();
    expect(owner.get(ns, "deleted")).toBeUndefined();
    expect(
      Number(
        db.get("SELECT count(*) AS n FROM state_events WHERE instr(body,?)", [
          marker,
        ])?.n,
      ),
    ).toBe(10);

    retire(owner);

    expect(persistedMarker()).toBeUndefined();
    expect(owner.get(ns, "live")).toBeUndefined();
    const events = owner.events(ns);
    expect(
      events
        .filter((event) => event.type === tombstoneType)
        .map((event) => event.data),
    ).toEqual(Array.from({ length: 10 }, () => ({ retired: true })));
    expect(events.at(-1)?.type).toBe(`${ns}:record.deleted@1`);
    expect(unrelatedEvents()).toEqual(before);
    const snapshot = owner.export();
    retire(owner);
    expect(owner.export()).toEqual(snapshot);
    expect(() =>
      owner.put(ns, "live", true, actor, { expectRevision: 0 }),
    ).toThrow(/retired/i);
    target.owner.restore(snapshot);
    expect(target.owner.events(ns)).toEqual(events);
    expect(target.owner.get(unrelated, "key")?.value).toEqual({
      retired: true,
    });
  } finally {
    await target.close();
    await close();
  }
});

test.each([
  ["tombstone outside the ledger", "DELETE FROM state_retired", "state_events"],
  [
    "ledger row without events",
    "INSERT INTO state_retired VALUES ('forge/absent',1,'1970-01-01T00:00:01.000Z')",
    "state_retired",
  ],
  [
    "live record under the ledger",
    `UPDATE state_records SET namespace='${ns}',body=json_set(body,'$.namespace','${ns}') WHERE namespace='${unrelated}';
     UPDATE state_events SET namespace='${ns}',body=json_set(body,'$.namespace','${ns}','$.type','${ns}:record.updated@1') WHERE namespace='${unrelated}';
     UPDATE state_allocation_keys SET namespace='${ns}' WHERE namespace='${unrelated}'`,
    "state_records",
  ],
])("restore rejects a %s", async (_name, sql, table) => {
  const source = await store();
  const target = await store();
  try {
    source.owner.put(ns, "retired", true, actor, { expectRevision: 0 });
    source.owner.put(unrelated, "unrelated", true, actor, {
      expectRevision: 0,
    });
    retire(source.owner);
    source.db.exec(sql);
    const before = target.owner.export();
    expect(() => target.owner.restore(source.owner.export())).toThrow(
      RestoreConsistencyFailure,
    );
    expect(() => target.owner.restore(source.owner.export())).toThrow(
      new RegExp(`Inconsistent imported ${table}`),
    );
    expect(target.owner.export()).toEqual(before);
  } finally {
    await target.close();
    await source.close();
  }
});

test("compaction preserves the retirement ledger and its restore evidence", async () => {
  const source = await store();
  const target = await store();
  const rejected = await store();
  try {
    source.owner.put(ns, "key", true, actor, { expectRevision: 0 });
    retire(source.owner);
    expect(source.owner.compact(8, 0, 0)).toBe(2);
    expect(source.db.get("SELECT 1 FROM state_events")).toBeUndefined();
    target.owner.restore(source.owner.export());
    expect(() =>
      target.owner.put(ns, "key", true, actor, { expectRevision: 0 }),
    ).toThrow(/retired/i);
    source.db.run("DELETE FROM state_retired");
    expect(() => rejected.owner.restore(source.owner.export())).toThrow(
      /checkpoint commitment/i,
    );
  } finally {
    await rejected.close();
    await target.close();
    await source.close();
  }
});

test("partial compaction binds a retirement before the final deletion is covered", async () => {
  const source = await store();
  const valid = await store();
  const rejected = await store();
  try {
    source.owner.put(ns, "key", "previous payload", actor, {
      expectRevision: 0,
    });
    retire(source.owner);
    expect(source.owner.compact(1, 0, 0)).toBe(1);
    expect(
      Number(source.db.get("SELECT sequence FROM state_events")?.sequence),
    ).toBe(2);
    valid.owner.restore(source.owner.export());
    expect(() =>
      valid.owner.put(ns, "key", true, actor, { expectRevision: 0 }),
    ).toThrow(/retired/i);

    source.db.run("DELETE FROM state_retired WHERE namespace=?", [ns]);
    const before = rejected.owner.export();
    expect(() => rejected.owner.restore(source.owner.export())).toThrow(
      /checkpoint commitment/i,
    );
    expect(rejected.owner.export()).toEqual(before);
  } finally {
    await rejected.close();
    await valid.close();
    await source.close();
  }
});

test.each([
  [false, false],
  [true, false],
  [true, true],
])(
  "restore rejects a forged ledger over an unpurged checkpoint (recomputed: %s, receipt: %s)",
  async (recomputed, receipt) => {
    const source = await store();
    const rejected = await store();
    try {
      const marker = randomUUID();
      source.owner.put(ns, "key", { marker }, actor, {
        expectRevision: 0,
        ...(receipt ? { requestId: "request" } : {}),
      });
      expect(source.owner.compact(1, 0, 0)).toBe(1);
      source.owner.delete(ns, "key", actor, { expectRevision: 1 });
      expect(
        source.db.get(
          "SELECT body FROM state_checkpoint_live WHERE namespace=?",
          [ns],
        )?.body,
      ).toContain(marker);
      source.db.run("INSERT INTO state_retired VALUES (?,?,?)", [
        ns,
        2,
        new Date(1000).toISOString(),
      ]);
      if (recomputed)
        source.db.run("UPDATE state_checkpoint_header SET commitment=?", [
          checkpointCommitment(source.db),
        ]);

      const before = rejected.owner.export();
      expect(() => rejected.owner.restore(source.owner.export())).toThrow(
        recomputed ? /state_retired/ : /checkpoint commitment/i,
      );
      expect(rejected.owner.export()).toEqual(before);
    } finally {
      await rejected.close();
      await source.close();
    }
  },
);

test("restore rejects a forged retirement over a checkpoint string that looks like a tombstone", async () => {
  const source = await store();
  const target = await store();
  try {
    source.owner.put(ns, "key", '{"retired":true}', actor, {
      expectRevision: 0,
    });
    expect(source.owner.compact(1, 0, 0)).toBe(1);
    source.owner.delete(ns, "key", actor, { expectRevision: 1 });
    source.db.run("INSERT INTO state_retired VALUES (?,?,?)", [
      ns,
      2,
      new Date(1000).toISOString(),
    ]);
    source.db.run("UPDATE state_checkpoint_header SET commitment=?", [
      checkpointCommitment(source.db),
    ]);
    const image = source.owner.export();
    const before = target.owner.export();
    expect(() => target.owner.restore(image)).toThrow(/state_retired/);
    expect(target.owner.export()).toEqual(before);
  } finally {
    await target.close();
    await source.close();
  }
});

test("retirement refreshes an existing unrelated checkpoint commitment", async () => {
  const source = await store();
  const target = await store();
  try {
    source.owner.put(unrelated, "key", true, actor, { expectRevision: 0 });
    expect(source.owner.compact(1, 0, 0)).toBe(1);
    source.owner.put(ns, "key", true, actor, { expectRevision: 0 });
    retire(source.owner);
    target.owner.restore(source.owner.export());
    expect(target.owner.get(unrelated, "key")?.value).toBe(true);
    expect(() =>
      target.owner.put(ns, "key", true, actor, { expectRevision: 0 }),
    ).toThrow(/retired/i);
  } finally {
    await target.close();
    await source.close();
  }
});

test.each([1, 256])(
  "retirement refuses a missing archived ledger row after compaction batch %s",
  async (batch) => {
    const { owner, db, close } = await store();
    try {
      owner.put(ns, "first", true, actor, { expectRevision: 0 });
      retire(owner);
      expect(owner.compact(batch, 0, 0)).toBe(Math.min(batch, 2));
      owner.put(unrelated, "second", true, actor, { expectRevision: 0 });
      db.run("DELETE FROM state_retired WHERE namespace=?", [ns]);
      const before = owner.export();

      expect(() => owner.retireNamespace(unrelated, actor)).toThrow(
        /checkpoint commitment/i,
      );
      expect(owner.export()).toEqual(before);
    } finally {
      await close();
    }
  },
);

test("restore rejects payloads on a covered retirement deletion event", async () => {
  const source = await store();
  const target = await store();
  try {
    source.owner.put(ns, "key", true, actor, { expectRevision: 0 });
    retire(source.owner);
    expect(source.owner.checkpoint()).toBe(2);
    expect(source.owner.compact(1, 0, 0)).toBe(1);
    expect(
      Number(source.db.get("SELECT sequence FROM state_events")?.sequence),
    ).toBe(2);
    source.db.run(
      "UPDATE state_events SET body=json_set(body,'$.data',?) WHERE namespace=? AND json_extract(body,'$.type')=?",
      ["retained payload", ns, `${ns}:record.deleted@1`],
    );
    const before = target.owner.export();

    expect(() => target.owner.restore(source.owner.export())).toThrow(
      RestoreConsistencyFailure,
    );
    expect(target.owner.export()).toEqual(before);
  } finally {
    await target.close();
    await source.close();
  }
});

test.each(["receipt", "lease", "checkpoint"])(
  "retirement refuses %s coverage without changing the store",
  async (guard) => {
    const { owner, close } = await store();
    try {
      owner.put(ns, "key", true, actor, {
        expectRevision: 0,
        ...(guard === "receipt" ? { requestId: "request" } : {}),
      });
      if (guard === "lease") {
        const holder = { actor, session: { id: "retire-test" } };
        const lease = owner.acquire(ns, "subject", holder, 100, "claim");
        owner.release(ns, {
          subject: "subject",
          holder,
          generation: lease.generation,
        });
      }
      if (guard === "checkpoint") owner.checkpoint();
      const before = owner.export();
      expect(() => retire(owner)).toThrow(new RegExp(guard));
      expect(owner.export()).toEqual(before);
    } finally {
      await close();
    }
  },
);
