import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import {
  migrate,
  stateMigrations,
} from "../../../src/core/state/migrations.ts";
import { STORE_GENERATION_MIGRATION_ID } from "../../../src/core/state/generation.ts";
import type { StoreGuardExit } from "../../../src/ports/store.ts";
import { instrument } from "./numbered-fixture.ts";

const namespace = "forge/test";
const actor = { kind: "agent" as const, id: "generation" };
const holder = { actor, session: { id: "generation-session" } };
const clock = { now: () => 1000 };

async function open(root = tmpdir(), path = ":memory:", readOnly = false) {
  const opened = await createSqliteStore(root).open({ path, readOnly });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const owner = new StateOwner(opened.handle.value, clock);
  return { owner, db: opened.handle.value, close: () => opened.handle.close() };
}

function snapshot(owner: StateOwner) {
  return owner.readSnapshot(() => undefined);
}

function generation(owner: StateOwner): bigint {
  return snapshot(owner).generation;
}

test("migration initializes a store identity and generation one", async () => {
  const { owner, close } = await open();
  try {
    owner.initialize();
    const initial = snapshot(owner);
    expect(initial.identity).toMatch(/^[0-9a-f]{32}$/);
    expect(initial.generation).toBe(1n);
    expect(snapshot(owner).identity).toBe(initial.identity);
  } finally {
    await close();
  }
}, 30_000);

test("generation migration upgrades an existing store and later migrations advance once", async () => {
  const { owner, db, close } = await open();
  try {
    migrate(
      db,
      stateMigrations.filter(
        (migration) => migration.id !== STORE_GENERATION_MIGRATION_ID,
      ),
    );
    owner.put(namespace, "pre-upgrade", true, actor, { expectRevision: 0 });
    owner.initialize();
    expect(generation(owner)).toBe(1n);
    expect(owner.get(namespace, "pre-upgrade")?.value).toBe(true);
    const later = {
      id: "014_store_generation_test",
      statements: ["SELECT 1"],
    };
    migrate(db, [...stateMigrations, later]);
    expect(generation(owner)).toBe(2n);
    migrate(db, [...stateMigrations, later]);
    expect(generation(owner)).toBe(2n);
  } finally {
    await close();
  }
}, 30_000);

test("initialize refuses generation metadata divorced from its migration", async () => {
  const { owner, db, close } = await open();
  try {
    owner.initialize();
    db.exec("DROP TABLE state_store_generation");
    expect(() => owner.initialize()).toThrow(
      "Store generation metadata requires repair",
    );
  } finally {
    await close();
  }
}, 30_000);

test("committed writes numbered writes leases and removals advance exactly once", async () => {
  const { owner, close } = await open();
  try {
    owner.initialize();
    let expected = generation(owner);
    const advance = <T>(mutate: () => T): T => {
      const value = mutate();
      expected += 1n;
      expect(generation(owner)).toBe(expected);
      return value;
    };
    const inserted = advance(() =>
      owner.put(namespace, "row", 1, actor, { expectRevision: 0 }),
    );
    const updated = advance(() =>
      owner.put(namespace, "row", 2, actor, {
        expectRevision: inserted.revision,
      }),
    );
    advance(() =>
      owner.delete(namespace, "row", actor, {
        expectRevision: updated.revision,
      }),
    );
    advance(() =>
      owner.putNext(
        namespace,
        "numbered-",
        () => ({ value: { created: true } }),
        actor,
      ),
    );
    const lease = advance(() =>
      owner.acquire(namespace, "subject", holder, 1000, "claim"),
    );
    advance(() =>
      owner.renew(
        namespace,
        { subject: "subject", holder, generation: lease.generation },
        5000,
      ),
    );
    advance(() =>
      owner.release(namespace, {
        subject: "subject",
        holder,
        generation: lease.generation,
      }),
    );
    const batch = advance(() =>
      owner.putMany(
        namespace,
        [
          { key: "batch", value: true, expectRevision: 0 },
          { key: "numbered-1", value: false, expectRevision: 1 },
        ],
        actor,
      ),
    );
    advance(() =>
      owner.putMany(namespace, [], actor, {
        removals: batch.map((record) => ({
          key: record.key,
          expectRevision: record.revision,
        })),
      }),
    );
  } finally {
    await close();
  }
}, 30_000);

test("a private write without a record event still advances generation", async () => {
  const { db, close } = await open();
  try {
    const owner = new StateOwner(db, clock, [
      {
        namespace,
        families: {
          pending: { key: /^pending$/, admit: () => undefined },
        },
      },
    ]);
    owner.initialize();
    const before = generation(owner);
    const events = owner.events(namespace).length;
    owner.putMany(namespace, [], actor, {
      private: [{ key: "pending", epoch: 1, value: { hidden: true } }],
    });
    expect(generation(owner)).toBe(before + 1n);
    expect(owner.events(namespace)).toHaveLength(events);
    expect(owner.getPrivate(namespace, "pending")).toEqual({
      epoch: 1,
      value: { hidden: true },
    });
  } finally {
    await close();
  }
}, 30_000);

test("checkpoint compaction retirement and restored floors advance exactly once", async () => {
  const { owner, db, close } = await open();
  try {
    owner.initialize();
    let expected = generation(owner);
    const advance = <T>(mutate: () => T): T => {
      const value = mutate();
      expected += 1n;
      expect(generation(owner)).toBe(expected);
      return value;
    };
    advance(() =>
      owner.put(namespace, "checkpointed", true, actor, { expectRevision: 0 }),
    );
    expect(advance(() => owner.checkpoint(1))).toBe(1);
    expect(advance(() => owner.compact(1, 0, 0))).toBe(1);
    expect(
      advance(() =>
        owner.seedNumberFloor(
          "forge/seed",
          "n-",
          { highest: 3, earlier: 0, floorRevision: 0 },
          actor,
          Number(
            db.get("SELECT sequence FROM state_retention WHERE id=1")!.sequence,
          ),
        ),
      ),
    ).toBe(true);
    advance(() =>
      owner.put("forge/retire", "row", true, actor, { expectRevision: 0 }),
    );
    advance(() => owner.retireNamespace("forge/retire", actor));
  } finally {
    await close();
  }
}, 30_000);

test("reads and snapshot reads leave generation unchanged", async () => {
  const { owner, close } = await open();
  try {
    owner.initialize();
    const record = owner.put(namespace, "row", { visible: true }, actor, {
      expectRevision: 0,
    });
    const before = snapshot(owner);
    const read = owner.readSnapshot(() => owner.get(namespace, "row"));
    expect(read.value).toEqual(record);
    expect(read.identity).toBe(before.identity);
    expect(read.generation).toBe(before.generation);
    owner.get(namespace, "row");
    owner.getBounded([namespace, "row", 1024]);
    owner.list(namespace);
    owner.listRange(namespace, { limit: 10 });
    owner.count(namespace, "");
    owner.maxNumber(namespace, "numbered-");
    owner.history(namespace, { key: "row", limit: 10 });
    owner.events(namespace, "row");
    owner.lease(namespace, "subject");
    owner.namespaceRevision(namespace);
    owner.priorNumbered(namespace, "numbered-", actor, {
      id: "missing",
      input: {},
    });
    owner.backup();
    owner.export();
    expect(snapshot(owner)).toEqual(before);
  } finally {
    await close();
  }
}, 30_000);

test("a mutation throwing after a row write leaves generation unchanged", async () => {
  const opened = await open();
  try {
    const { db, hooks } = instrument(opened.db);
    const owner = new StateOwner(db, clock);
    owner.initialize();
    const before = generation(owner);
    hooks.fail = ({ sql }) => sql.startsWith("INSERT INTO state_events");
    expect(() =>
      owner.put(namespace, "rolled-back", true, actor, { expectRevision: 0 }),
    ).toThrow("injected write failure");
    expect(generation(owner)).toBe(before);
    expect(owner.get(namespace, "rolled-back")).toBeUndefined();
    expect(owner.events(namespace)).toEqual([]);
  } finally {
    await opened.close();
  }
}, 30_000);

test("a failure after the generation write rolls both back", async () => {
  let refuseCommit = false;
  const guard = (): StoreGuardExit =>
    Object.assign(() => undefined, {
      verify: () => {
        if (refuseCommit) throw new Error("authority expired at commit");
      },
    });
  const opened = await createSqliteStore(tmpdir()).open({
    path: ":memory:",
    readOnly: false,
    guard,
  });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  try {
    const owner = new StateOwner(opened.handle.value, clock);
    owner.initialize();
    const before = generation(owner);
    refuseCommit = true;
    expect(() =>
      owner.put(namespace, "refused", true, actor, { expectRevision: 0 }),
    ).toThrow("authority expired at commit");
    refuseCommit = false;
    expect(generation(owner)).toBe(before);
    expect(owner.get(namespace, "refused")).toBeUndefined();
  } finally {
    await opened.handle.close();
  }
}, 30_000);

test("snapshot reads refuse writes nesting and asynchronous reads then stay usable", async () => {
  const { owner, close } = await open();
  try {
    owner.initialize();
    owner.put(namespace, "row", true, actor, { expectRevision: 0 });
    const before = snapshot(owner);
    expect(() =>
      owner.readSnapshot(() =>
        owner.put(namespace, "inside", true, actor, { expectRevision: 0 }),
      ),
    ).toThrow("Writes cannot share a read snapshot");
    expect(() =>
      owner.readSnapshot(() => owner.readSnapshot(() => undefined)),
    ).toThrow("Nested snapshots are refused");
    expect(() => owner.readSnapshot(() => Promise.resolve(1))).toThrow(
      "Snapshot read must be synchronous",
    );
    expect(snapshot(owner)).toEqual(before);
    expect(owner.get(namespace, "inside")).toBeUndefined();
    owner.put(namespace, "after", true, actor, { expectRevision: 0 });
    expect(generation(owner)).toBe(before.generation + 1n);
  } finally {
    await close();
  }
}, 30_000);

test("a snapshot pairs generation and data while another connection cannot commit", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-generation-snapshot-"));
  const path = join(root, "state.sqlite");
  const firstOpened = await open(root, path);
  try {
    const first = firstOpened.owner;
    first.initialize();
    first.put(namespace, "row", "old", actor, { expectRevision: 0 });
    const secondOpened = await open(root, path);
    try {
      const second = secondOpened.owner;
      const before = snapshot(first);
      const isolated = first.readSnapshot(() => {
        const openedValue = first.get(namespace, "row")?.value;
        expect(() =>
          second.withoutBusyWait(() =>
            second.put(namespace, "row", "new", actor, { expectRevision: 1 }),
          ),
        ).toThrow(/database is locked/);
        return {
          openedValue,
          closingValue: first.get(namespace, "row")?.value,
        };
      });
      expect(isolated.identity).toBe(before.identity);
      expect(isolated.generation).toBe(before.generation);
      expect(isolated.value).toEqual({
        openedValue: "old",
        closingValue: "old",
      });
      expect(snapshot(first)).toEqual(before);
      second.put(namespace, "row", "new", actor, { expectRevision: 1 });
      const after = first.readSnapshot(
        () => first.get(namespace, "row")?.value,
      );
      expect(after.generation).toBe(before.generation + 1n);
      expect(after.value).toBe("new");
    } finally {
      await secondOpened.close();
    }
  } finally {
    await firstOpened.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

for (const file of [false, true]) {
  test(`restore advances generation beyond the target while preserving its identity (${file ? "file" : "memory"})`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-generation-restore-"));
    const source = await open(root);
    const target = await open(
      root,
      file ? join(root, "state.sqlite") : ":memory:",
    );
    try {
      source.owner.initialize();
      target.owner.initialize();
      source.owner.put(namespace, "restored", { image: true }, actor, {
        expectRevision: 0,
      });
      const image = source.owner.export();
      const before = snapshot(target.owner);
      target.owner.restore(image);
      const after = snapshot(target.owner);
      expect(after.identity).toBe(before.identity);
      expect(after.generation).toBeGreaterThan(before.generation);
      expect(target.owner.get(namespace, "restored")?.value).toEqual({
        image: true,
      });
      target.owner.put(namespace, "after-restore", true, actor, {
        expectRevision: 0,
      });
      expect(generation(target.owner)).toBe(after.generation + 1n);
      expect(snapshot(source.owner).identity).not.toBe(after.identity);
    } finally {
      await source.close();
      await target.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
}

test("restore accepts a pre-generation image and advances the target generation", async () => {
  const source = await open();
  const target = await open();
  try {
    migrate(
      source.db,
      stateMigrations.filter(
        (migration) => migration.id !== STORE_GENERATION_MIGRATION_ID,
      ),
    );
    source.owner.put(namespace, "legacy", true, actor, { expectRevision: 0 });
    const image = source.owner.export();
    target.owner.initialize();
    const before = snapshot(target.owner);
    target.owner.restore(image);
    const after = target.owner.readSnapshot(
      () => target.owner.get(namespace, "legacy")?.value,
    );
    expect(after.identity).toBe(before.identity);
    expect(after.generation).toBe(before.generation + 1n);
    expect(after.value).toBe(true);
  } finally {
    await source.close();
    await target.close();
  }
}, 30_000);
