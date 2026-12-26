import { localContext } from "#built-assembly";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { readFileSync, truncateSync } from "node:fs";
import { stateMigrations } from "../../src/core/state/migrations.ts";
import { validateResultEnvelope } from "../../src/generated/validators.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { done } from "../blocks/memory/lib.ts";
import { human, LocalState, STORE, using } from "./existing-store.fixture.ts";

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

test("writing to a store with an unknown migration id returns STORE_NEWER without mutating records", async () => {
  await using({}, async (r) => {
    const { id } = done(
      await r.call("issue.create", { title: "seed", kind: "task" }),
    ) as { id: string };
    await r.assembly.close();
    const path = STORE(r.s);
    const newestKnown =
      stateMigrations
        .map((migration) => migration.id)
        .sort()
        .at(-1) ?? "none";
    const db = new Database(path);
    let recordsBefore: unknown[];
    let migrationsBefore: unknown[];
    try {
      recordsBefore = db
        .query(
          "SELECT namespace, key, revision, body FROM state_records ORDER BY namespace, key",
        )
        .all();
      db.run("INSERT INTO state_migrations VALUES (?)", ["999_future"]);
      migrationsBefore = db
        .query("SELECT id FROM state_migrations ORDER BY id")
        .all();
    } finally {
      db.close();
    }
    const assembly = await r.open();
    try {
      const options = {
        caller: "human" as const,
        context: localContext(assembly, human),
      };
      const write = await dispatch(
        assembly.catalog,
        "issue.comment",
        { id, body: "should fail" },
        options,
      );
      expect(write).toEqual({
        ok: false,
        op: "issue.comment",
        status: "FAIL",
        error: {
          code: "STORE_NEWER",
          message: `This project's data was written by a newer Forge (found 999_future, this Forge knows up to ${newestKnown}). Upgrade Forge, then run the command again.`,
          retry: "never",
          repair:
            "Run forge --help to list commands and find help for this operation.",
          disposition: { retry: "unsafe" },
        },
        warnings: [],
      });
      const shown = done(
        await dispatch(assembly.catalog, "issue.show", { id }, options),
      ) as { id: string; title: string };
      expect(shown).toMatchObject({ id, title: "seed" });
    } finally {
      await assembly.close();
    }
    const afterDb = new Database(path, { readonly: true });
    try {
      expect(
        afterDb
          .query(
            "SELECT namespace, key, revision, body FROM state_records ORDER BY namespace, key",
          )
          .all(),
      ).toEqual(recordsBefore);
      expect(
        afterDb.query("SELECT id FROM state_migrations ORDER BY id").all(),
      ).toEqual(migrationsBefore);
    } finally {
      afterDb.close();
    }
  });
}, 30_000);

test.each([
  [
    "schema number",
    (db: Database) => db.exec("PRAGMA user_version=999"),
    "found schema 999, this Forge reads schema 0",
  ],
  [
    "5000 character migration id",
    (db: Database) =>
      db.run("INSERT INTO state_migrations VALUES (?)", ["9".repeat(5000)]),
    `found ${"9".repeat(100)}…, this Forge knows up to 013_store_generation`,
  ],
] as const)(
  "a newer %s gives a comparable message in a valid envelope",
  async (_name, advance, versions) => {
    await using({}, async (r) => {
      const { id } = done(
        await r.call("issue.create", { title: "seed", kind: "task" }),
      ) as { id: string };
      await r.assembly.close();
      const db = new Database(STORE(r.s));
      try {
        advance(db);
      } finally {
        db.close();
      }
      const assembly = await r.open();
      try {
        const result = await dispatch(
          assembly.catalog,
          "issue.comment",
          { id, body: "should fail" },
          { caller: "human", context: localContext(assembly, human) },
        );
        expect(result).toEqual({
          ok: false,
          op: "issue.comment",
          status: "FAIL",
          error: {
            code: "STORE_NEWER",
            message: `This project's data was written by a newer Forge (${versions}). Upgrade Forge, then run the command again.`,
            retry: "never",
            repair:
              "Run forge --help to list commands and find help for this operation.",
            disposition: { retry: "unsafe" },
          },
          warnings: [],
        });
        expect(validateResultEnvelope(result).ok).toBe(true);
      } finally {
        await assembly.close();
      }
    });
  },
  30_000,
);
