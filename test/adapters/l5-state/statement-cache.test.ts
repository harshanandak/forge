import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteStore,
  StoreRestoringError,
} from "../../../src/adapters/store-sqlite/index.ts";
import { StateOwner } from "../../../src/core/state/index.ts";

test("statement cache reuses statements, clears on DDL/errors/restore, and closes cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-stmt-cache-"));
  const path = join(dir, "state.sqlite");
  const opened = await createSqliteStore(dir).open({ path, readOnly: false });
  if (!opened.ok) throw new Error(opened.unavailable.reason);
  const db = opened.handle.value;
  try {
    const owner = new StateOwner(db, { now: () => 1_800_000_000_000 });
    owner.initialize();
    const actor = { kind: "agent" as const, id: "tester" };
    owner.putMany(
      "forge/work",
      Array.from({ length: 100 }, (_, i) => ({
        key: `issue:work-${i + 1}`,
        expectRevision: 0,
        value: { id: `work-${i + 1}`, title: `T${i + 1}`, status: "open" },
      })),
      actor,
    );
    const snap = db.readSnapshot!(() => {
      const found: string[] = [];
      for (let i = 1; i <= 100; i++) {
        const rec = owner.get("forge/work", `issue:work-${i}`);
        if (rec) found.push(rec.key);
      }
      return found;
    });
    expect(snap.value).toHaveLength(100);
    for (let i = 1; i <= 80; i++) {
      expect(db.get(`SELECT ${i} AS n`)?.n).toBe(BigInt(i));
    }
    expect(() =>
      db.run("INSERT INTO state_records (namespace, key) VALUES (?, ?)", [
        "forge/work",
        "issue:work-1",
      ]),
    ).toThrow();
    expect(owner.get("forge/work", "issue:work-1")?.key).toBe("issue:work-1");
    db.exec("CREATE TABLE IF NOT EXISTS cache_test (id INTEGER PRIMARY KEY)");
    db.run("INSERT INTO cache_test (id) VALUES (?)", [1]);
    expect(db.get("SELECT id FROM cache_test WHERE id=?", [1])?.id).toBe(1n);
    db.exec("DROP TABLE cache_test");
    expect(() => db.get("SELECT id FROM cache_test WHERE id=?", [1])).toThrow();
  } finally {
    await opened.handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("open connection refuses reads, snapshots, and transactions when the store file is replaced, fenced, or removed", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "forge-stmt-replace-"));
  try {
    const setup = async (name: string) => {
      const path = join(dir, name);
      const opened = await createSqliteStore(dir).open({
        path,
        readOnly: false,
      });
      if (!opened.ok) throw new Error(opened.unavailable.reason);
      const owner = new StateOwner(opened.handle.value, {
        now: () => 1_800_000_000_000,
      });
      owner.initialize();
      owner.put(
        "forge/work",
        "issue:work-1",
        { id: "work-1", title: "Original", status: "open" },
        { kind: "agent", id: "tester" },
        { expectRevision: 0 },
      );
      return { path, db: opened.handle.value, handle: opened.handle };
    };

    const fenced = await setup("fenced.sqlite");
    try {
      expect(() =>
        fenced.db.readSnapshot!(() => {
          fenced.db.get("SELECT key FROM state_records WHERE key=?", [
            "issue:work-1",
          ]);
          writeFileSync(`${fenced.path}.restore-lock`, "fence");
          return fenced.db.get("SELECT key FROM state_records WHERE key=?", [
            "issue:work-1",
          ]);
        }),
      ).toThrow(StoreRestoringError);
    } finally {
      await fenced.handle.close();
    }

    const replaced = await setup("replaced.sqlite");
    try {
      const copy = join(dir, "replacement.sqlite");
      copyFileSync(replaced.path, copy);
      expect(() =>
        replaced.db.readSnapshot!(() => {
          replaced.db.get("SELECT key FROM state_records WHERE key=?", [
            "issue:work-1",
          ]);
          renameSync(copy, replaced.path);
          return replaced.db.get("SELECT key FROM state_records WHERE key=?", [
            "issue:work-1",
          ]);
        }),
      ).toThrow("Store identity changed; reopen required");
      expect(() =>
        replaced.db.get("SELECT key FROM state_records WHERE key=?", [
          "issue:work-1",
        ]),
      ).toThrow("Store identity changed; reopen required");
    } finally {
      await replaced.handle.close();
    }

    const removed = await setup("removed.sqlite");
    try {
      expect(() =>
        removed.db.transaction(() => {
          removed.db.run("DELETE FROM state_records WHERE key=?", [
            "issue:work-1",
          ]);
          rmSync(removed.path);
        }),
      ).toThrow();
      expect(() =>
        removed.db.get("SELECT key FROM state_records WHERE key=?", [
          "issue:work-1",
        ]),
      ).toThrow();
    } finally {
      await removed.handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
