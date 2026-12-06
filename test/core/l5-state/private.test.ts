import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteStore,
  loadBinding,
} from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";

const namespace = "~builtin/forge-test-private";
const actor = { kind: "agent" as const, id: "private-slots" };
const slot = "pending";
const clock = { now: () => 1000 };

async function open(root = tmpdir(), path = ":memory:") {
  const result = await createSqliteStore(root).open({
    path,
    readOnly: false,
    journal: "wal",
  });
  if (!result.ok) throw new Error(result.unavailable.reason);
  const db = result.handle.value;
  const owner = new StateOwner(db, clock, [
    {
      namespace,
      families: {
        policy: { key: /policy/, admit: () => undefined },
        pending: { key: /pending/, admit: () => undefined },
      },
    },
  ]);
  owner.initialize();
  return { db, owner, close: () => result.handle.close() };
}

const change = (value: unknown, revision = 1, key = slot) => ({
  private: [{ key, epoch: revision, value }],
  readSet: [{ key: "policy", expectRevision: revision }],
});

test("private overwrites never journal and stale reads refuse the whole batch", async () => {
  const { db, owner, close } = await open();
  try {
    owner.put(namespace, "policy", true, actor, { expectRevision: 0 });
    const eventCount = () => db.get("SELECT count(*) AS n FROM state_events");
    const before = eventCount();
    const marker = "private-slot-test-marker";
    for (let i = 0; i < 100; i++) {
      owner.putMany(namespace, [], actor, change({ marker, i }));
    }
    expect(eventCount()).toEqual(before);
    const latest = { epoch: 1, value: { marker, i: 99 } };
    expect(owner.getPrivate(namespace, slot)).toEqual(latest);
    const snapshot = owner.export();
    expect(JSON.stringify(snapshot.events)).not.toContain(marker);
    expect(Buffer.from(snapshot.image, "base64").includes(marker)).toBe(true);
    expect(Number(db.get("SELECT count(*) AS n FROM state_private")?.n)).toBe(
      1,
    );
    expect(
      Number(
        db.get("SELECT rows FROM state_usage WHERE table_name='state_private'")
          ?.rows,
      ),
    ).toBe(1);

    owner.put(namespace, "policy", false, actor, { expectRevision: 1 });
    const revisionCount = eventCount();
    expect(() =>
      owner.putMany(
        namespace,
        [{ key: "policy", expectRevision: 2, value: true }],
        actor,
        change(null),
      ),
    ).toThrow();
    expect(owner.get(namespace, "policy")?.value).toBe(false);
    expect(owner.getPrivate(namespace, slot)).toEqual(latest);
    expect(eventCount()).toEqual(revisionCount);

    const target = await open();
    try {
      target.owner.restore(snapshot);
      expect(target.owner.get(namespace, "policy")?.value).toBe(true);
      expect(target.owner.getPrivate(namespace, slot)).toBeUndefined();
      expect(
        Number(
          target.db.get(
            "SELECT rows FROM state_usage WHERE table_name='state_private'",
          )?.rows,
        ),
      ).toBe(0);
    } finally {
      await target.close();
    }
  } finally {
    await close();
  }
}, 30_000);

test("private slot failures roll back journaled records and events", async () => {
  const { db, owner, close } = await open();
  try {
    owner.put(namespace, "policy", true, actor, { expectRevision: 0 });
    db.exec(
      "CREATE TRIGGER reject_private BEFORE INSERT ON state_private BEGIN SELECT RAISE(ABORT,'injected private write failure'); END",
    );
    expect(() =>
      owner.putMany(
        namespace,
        [{ key: "policy", expectRevision: 1, value: false }],
        actor,
        change("private"),
      ),
    ).toThrow("injected private write failure");
    expect(owner.get(namespace, "policy")?.value).toBe(true);
    expect(owner.events(namespace)).toHaveLength(1);
    expect(owner.getPrivate(namespace, slot)).toBeUndefined();
  } finally {
    await close();
  }
}, 30_000);

test("private slots enforce namespace keys, byte limits and usage accounting", async () => {
  const { db, owner, close } = await open();
  try {
    owner.put(namespace, "policy", true, actor, { expectRevision: 0 });
    const limit = 256 * 1024;
    const atLimit = "a".repeat(limit - 2);
    owner.putMany(namespace, [], actor, change(atLimit));
    for (const write of [
      change("a".repeat(limit - 1)),
      change("\u00e9".repeat(limit / 2)),
      change("unknown", 1, "unlisted"),
    ]) {
      expect(() => owner.putMany(namespace, [], actor, write)).toThrow();
    }
    expect(owner.getPrivate(namespace, slot)).toEqual({
      epoch: 1,
      value: atLimit,
    });
    owner.initialize();
    db.run(
      "UPDATE state_usage SET bytes=bytes+1 WHERE table_name='state_private'",
    );
    expect(() => owner.initialize()).toThrow(
      "State retention metadata mismatch",
    );
  } finally {
    await close();
  }
}, 30_000);

test("purging a private slot erases its previous value from the SQLite file", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-purge-test-")));
  const path = join(root, "state.db");
  try {
    const { db, owner, close } = await open(root, path);
    try {
      const marker = "forge-file-bytes-purge-marker";
      const value = "x".repeat(1024) + marker + "x".repeat(1024);
      const present = () =>
        [path, `${path}-wal`].some(
          (file) =>
            existsSync(file) &&
            readFileSync(file).includes(Buffer.from(marker)),
        );
      owner.put(namespace, "policy", true, actor, { expectRevision: 0 });
      db.run("PRAGMA secure_delete=OFF");
      expect(Number(db.get("PRAGMA secure_delete")?.secure_delete)).toBe(0);
      owner.putMany(namespace, [], actor, change(value));
      expect(present()).toBe(true);
      db.run("PRAGMA secure_delete=OFF");
      owner.putMany(
        namespace,
        [{ key: "policy", expectRevision: 1, value: false }],
        actor,
        change(null),
      );
      expect(owner.get(namespace, "policy")?.value).toBe(false);
      expect(owner.getPrivate(namespace, slot)).toBeUndefined();
      expect(present()).toBe(false);
    } finally {
      await close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("a purge refuses to report success while a reader blocks the journal checkpoint, then the erase completes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-purge-block-")));
  const path = join(root, "state.db");
  try {
    const { db, owner, close } = await open(root, path);
    const reader = (await loadBinding())(path, false);
    try {
      const marker = "forge-blocked-purge-marker";
      const value = "x".repeat(1024) + marker + "x".repeat(1024);
      const present = () =>
        [path, `${path}-wal`].some(
          (file) =>
            existsSync(file) &&
            readFileSync(file).includes(Buffer.from(marker)),
        );
      owner.put(namespace, "policy", true, actor, { expectRevision: 0 });
      owner.putMany(namespace, [], actor, change(value));
      expect(present()).toBe(true);
      reader.exec("BEGIN");
      const snapshot = reader.prepare("SELECT count(*) FROM state_records");
      try {
        snapshot.get();
      } finally {
        snapshot.finalize?.();
      }
      db.run("PRAGMA busy_timeout=0");
      expect(() => owner.putMany(namespace, [], actor, change(null))).toThrow(
        "ERASE_INCOMPLETE",
      );
      expect(present()).toBe(true);
      reader.exec("COMMIT");
      expect(db.checkpoint?.()).toBe(true);
      expect(present()).toBe(false);
    } finally {
      reader.close();
      await close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
