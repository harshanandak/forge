import { expect, setDefaultTimeout, test } from "bun:test";
import { StateOwner } from "../../../src/core/state/index.ts";
import { RETIRED_NAMESPACE_MIGRATION_ID } from "../../../src/core/state/migrations.ts";
import type { SqlDatabase, SqlValue } from "../../../src/ports/store.ts";
import { actor, fixture, ns } from "./retention.fixture.ts";

setDefaultTimeout(5_000);

test("retirement_status_is_read_only_and_checks_ledger_coverage", async () => {
  const { db, owner, close } = await fixture();
  const forged = await fixture();
  const lookalike = await fixture();
  const unsupported = await fixture();
  const uninitialized = await fixture();
  try {
    owner.initialize();
    forged.owner.initialize();
    lookalike.owner.initialize();
    unsupported.owner.initialize();
    const read = (source: SqlDatabase) => {
      const queries: string[] = [];
      const writes: string[] = [];
      const rejectWrite = (operation: string): never => {
        writes.push(operation);
        throw new Error("Retirement status attempted a write");
      };
      const observed = new StateOwner(
        {
          get(sql: string, params?: readonly SqlValue[]) {
            queries.push(sql);
            return source.get(sql, params);
          },
          all(sql: string, params?: readonly SqlValue[]) {
            queries.push(sql);
            return source.all(sql, params);
          },
          exec: rejectWrite,
          run: rejectWrite,
          transaction: () => rejectWrite("transaction"),
        },
        { now: () => 9000 },
      );
      const before = source.get("SELECT total_changes() AS changes");
      const status = observed.namespaceRetirement(ns);
      expect(source.get("SELECT total_changes() AS changes")).toEqual(before);
      expect(writes).toEqual([]);
      for (const query of queries) {
        expect(query).toMatch(/^\s*SELECT\b/i);
        expect(query).not.toContain("*");
        const payloadColumns =
          query.match(/\b(?:\w+\.)?(?:body|fingerprint|result)\b/gi) ?? [];
        for (const column of payloadColumns) {
          expect(["checkpoint_record.body", "retired_event.body"]).toContain(
            column,
          );
          expect(query).toMatch(
            column === "retired_event.body"
              ? /\bFROM state_events AS retired_event\b/i
              : /\bFROM state_checkpoint_live AS checkpoint_record\b/i,
          );
        }
      }
      return status;
    };

    const empty = [read(db), read(db)];
    owner.put(ns, "key", true, actor, { expectRevision: 0 });
    const live = read(db);
    const at = new Date(1000).toISOString();

    db.run("INSERT INTO state_retired VALUES (?,?,?)", [ns, 1, at]);
    const forgedWithLiveRecord = read(db);
    db.run("DELETE FROM state_retired WHERE namespace=?", [ns]);
    db.run("DELETE FROM state_namespace_watermarks WHERE namespace=?", [ns]);
    const missingWatermark = read(db);
    db.run("INSERT INTO state_namespace_watermarks VALUES (?,?)", [ns, 1]);

    owner.retireNamespace(ns, actor);
    const retired = [read(db), read(db)];
    expect(owner.compact(1, 0, 0)).toBe(1);
    const partiallyCompacted = read(db);
    expect(owner.compact(8, 0, 0)).toBe(1);
    expect(db.get("SELECT 1 FROM state_events")).toBeUndefined();
    const compacted = [read(db), read(db)];

    db.run("UPDATE state_retired SET through_sequence=1 WHERE namespace=?", [
      ns,
    ]);
    const uncovered = read(db);
    db.run("UPDATE state_retired SET through_sequence=3 WHERE namespace=?", [
      ns,
    ]);
    const ahead = read(db);
    db.run(
      "UPDATE state_retired SET through_sequence=2,at=? WHERE namespace=?",
      ["invalid time", ns],
    );
    const badTime = read(db);

    const forgeCheckpointLedger = (
      source: Awaited<ReturnType<typeof fixture>>,
      value: string,
    ) => {
      source.owner.put(ns, "key", value, actor, { expectRevision: 0 });
      expect(source.owner.compact(1, 0, 0)).toBe(1);
      const compactedLive = read(source.db);
      source.owner.delete(ns, "key", actor, { expectRevision: 1 });
      source.db.run("INSERT INTO state_retired VALUES (?,?,?)", [ns, 2, at]);
      return { compactedLive, status: read(source.db) };
    };
    const { compactedLive, status: forgedWithCheckpointValue } =
      forgeCheckpointLedger(forged, "checkpoint payload");
    const { status: forgedWithCheckpointString } = forgeCheckpointLedger(
      lookalike,
      '{"retired":true}',
    );

    unsupported.owner.put("forge/other", "key", true, actor, {
      expectRevision: 0,
    });
    expect(unsupported.owner.compact(1, 0, 0)).toBe(1);
    unsupported.db.run("INSERT INTO state_namespace_watermarks VALUES (?,1)", [
      ns,
    ]);
    const forgedWatermark = read(unsupported.db);
    unsupported.db.run(
      "DELETE FROM state_namespace_watermarks WHERE namespace=?",
      [ns],
    );
    unsupported.db.run(
      "INSERT INTO state_checkpoint_reservations VALUES (?,?,?,?)",
      [ns, "entry-", 1, 1],
    );
    const orphanedReservation = read(unsupported.db);
    unsupported.db.run(
      "DELETE FROM state_checkpoint_reservations WHERE namespace=?",
      [ns],
    );
    unsupported.db.run("INSERT INTO state_checkpoint_floors VALUES (?,?,?,?)", [
      ns,
      "entry-",
      1,
      1,
    ]);
    const orphanedFloor = read(unsupported.db);

    const absentSchema = read(uninitialized.db);
    unsupported.db.run("DELETE FROM state_migrations WHERE id=?", [
      RETIRED_NAMESPACE_MIGRATION_ID,
    ]);
    const unrecordedMigration = read(unsupported.db);
    unsupported.db.run("INSERT INTO state_migrations VALUES (?)", [
      RETIRED_NAMESPACE_MIGRATION_ID,
    ]);
    unsupported.db.exec("DROP TABLE state_retired");
    const missingTable = read(unsupported.db);
    unsupported.db.exec(
      "CREATE TABLE state_retired(namespace TEXT PRIMARY KEY, through_sequence INTEGER, at TEXT)",
    );
    const unsupportedTable = read(unsupported.db);

    const retiredStatus = {
      status: "retired" as const,
      watermark: 2,
      throughSequence: 2,
      at,
    };
    expect({
      empty,
      live,
      compactedLive,
      retired,
      partiallyCompacted,
      compacted,
    }).toEqual({
      empty: [{ status: "absent" }, { status: "absent" }],
      live: { status: "live", watermark: 1 },
      compactedLive: { status: "live", watermark: 1 },
      retired: [retiredStatus, retiredStatus],
      partiallyCompacted: retiredStatus,
      compacted: [retiredStatus, retiredStatus],
    });
    expect(forgedWithLiveRecord).toMatchObject({
      status: "invalid",
      watermark: 1,
      throughSequence: 1,
      at,
    });
    expect(forgedWithCheckpointValue).toMatchObject({
      status: "invalid",
      watermark: 2,
      throughSequence: 2,
      at,
    });
    expect(forgedWithCheckpointString).toMatchObject({
      status: "invalid",
      watermark: 2,
      throughSequence: 2,
      at,
    });
    expect(uncovered).toMatchObject({
      status: "invalid",
      watermark: 2,
      throughSequence: 1,
      at,
    });
    expect(ahead).toMatchObject({
      status: "invalid",
      watermark: 2,
      throughSequence: 3,
      at,
    });
    for (const status of [
      missingWatermark,
      forgedWatermark,
      orphanedReservation,
      orphanedFloor,
      badTime,
      absentSchema,
      unrecordedMigration,
      missingTable,
      unsupportedTable,
    ])
      expect(status.status).toBe("invalid");
  } finally {
    await uninitialized.close();
    await unsupported.close();
    await lookalike.close();
    await forged.close();
    await close();
  }
});

async function retiredStore() {
  const store = await fixture();
  store.owner.initialize();
  store.owner.put(ns, "key", 1, actor, { expectRevision: 0 });
  store.owner.put(ns, "key", 2, actor, { expectRevision: 1 });
  store.owner.retireNamespace(ns, actor);
  return store;
}
const retiredCoverage = {
  watermark: 3,
  throughSequence: 3,
  at: new Date(1000).toISOString(),
};

test.each([
  [
    "newest event that is not a deletion",
    `json_set(body,'$.type','${ns}:record.retired@1') WHERE sequence=3`,
  ],
  [
    "older event of another type",
    `json_set(body,'$.type','${ns}:record.updated@1') WHERE sequence=1`,
  ],
  ["older event without a type", "json_remove(body,'$.type') WHERE sequence=1"],
  [
    "event with a request ID",
    "json_set(body,'$.requestId','request') WHERE sequence=1",
  ],
  [
    "deletion with data",
    "json_set(body,'$.data','retained payload') WHERE sequence=3",
  ],
  ["damaged event body", "'{' WHERE sequence=1"],
])("a retired namespace is invalid with a %s", async (_name, change) => {
  const { db, owner, close } = await retiredStore();
  try {
    expect(owner.namespaceRetirement(ns)).toEqual({
      status: "retired",
      ...retiredCoverage,
    });
    db.exec(`UPDATE state_events SET body=${change}`);
    expect(owner.namespaceRetirement(ns)).toEqual({
      status: "invalid",
      ...retiredCoverage,
    });
  } finally {
    await close();
  }
});

test("event rules apply only to retired namespaces and search their namespace index", async () => {
  const { db, owner, close } = await retiredStore();
  try {
    const live = "forge/live";
    owner.put(live, "key", 1, actor, {
      expectRevision: 0,
      requestId: "request",
    });
    owner.put(live, "key", 2, actor, { expectRevision: 1 });
    expect(owner.namespaceRetirement(live)).toEqual({
      status: "live",
      watermark: 5,
    });
    db.run("UPDATE state_events SET body='{' WHERE namespace=?", [live]);
    expect(owner.namespaceRetirement(live)).toEqual({
      status: "live",
      watermark: 5,
    });
    expect(owner.namespaceRetirement(ns).status).toBe("retired");

    const plans: string[] = [];
    const observed = new StateOwner(
      {
        get(sql: string, params?: readonly SqlValue[]) {
          for (const row of db.all(`EXPLAIN QUERY PLAN ${sql}`, params))
            plans.push(String(row.detail));
          return db.get(sql, params);
        },
        all: db.all.bind(db),
        exec: db.exec.bind(db),
        run: db.run.bind(db),
        transaction: db.transaction.bind(db),
      },
      { now: () => 9000 },
    );
    expect(observed.namespaceRetirement(ns).status).toBe("retired");
    const eventPlans = plans.filter((detail) =>
      detail.includes("retired_event"),
    );
    expect(eventPlans).toHaveLength(1);
    expect(eventPlans[0]).toMatch(
      /^SEARCH retired_event USING INDEX state_events_by_namespace \(namespace=\?\)/,
    );
  } finally {
    await close();
  }
});
