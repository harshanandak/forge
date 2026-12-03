import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { readFileSync, truncateSync } from "node:fs";
import { done } from "../blocks/memory/lib.ts";
import { LocalState, STORE, using } from "./existing-store.fixture.ts";

test("an existing store truncated after the size check is refused and remains empty", async () => {
  await using({}, async (r) => {
    done(await r.call("issue.create", { title: "seed", kind: "task" }));
    await r.assembly.close();
    const path = STORE(r.s);
    const state = new LocalState(path);
    const exec = Reflect.get(Database.prototype, "exec");
    const hook = spyOn(Database.prototype, "exec").mockImplementation(function (
      this: Database,
      sql,
    ) {
      if (sql === "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;")
        truncateSync(path, 0);
      return exec.call(this, sql);
    });
    try {
      const result = await state.open(true).catch((error: unknown) => error);
      expect(readFileSync(path)).toEqual(Buffer.alloc(0));
      expect(result).toBeInstanceOf(Error);
    } finally {
      hook.mockRestore();
      await state.close();
    }
  });
}, 30_000);

test.each(["schema", "ledger"])(
  "newer %s keeps the upgrade refusal when current tables are absent",
  async (future) => {
    await using({}, async (r) => {
      done(await r.call("issue.create", { title: "seed", kind: "task" }));
      await r.assembly.close();
      const path = STORE(r.s);
      const db = new Database(path);
      db.exec("DROP TABLE state_records");
      if (future === "schema") db.exec("PRAGMA user_version=999");
      else db.run("INSERT INTO state_migrations VALUES ('999_future')");
      db.close();
      const state = new LocalState(path);
      try {
        await expect(state.open(true)).rejects.toMatchObject({
          name: "NewerStoreError",
          foundVersion: future === "schema" ? "schema:999" : "999_future",
        });
      } finally {
        await state.close();
      }
    });
  },
  30_000,
);
