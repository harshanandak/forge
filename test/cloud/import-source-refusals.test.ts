import { expect, setDefaultTimeout, test } from "bun:test";
import { migrate } from "../../src/core/state/migrations.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  migrationPrefix,
  verifySourceSchema,
} from "../../tools/import-source.ts";
import * as f from "./local-import.fixture.ts";

setDefaultTimeout(30_000);

function verify(source: SqlDatabase) {
  const migrations = migrationPrefix(source);
  const schema = f.database();
  migrate(schema, migrations);
  verifySourceSchema(source, schema);
}

test("source schema verification accepts an unmutated backup", () => {
  const source = f.source(6);
  expect(() => verify(source.db)).not.toThrow();
});

test.each([
  [
    "unknown migration",
    "UPDATE state_migrations SET id='004_unknown' WHERE id='004_state_checkpoint'",
  ],
  ["newer migration", "INSERT INTO state_migrations VALUES ('010_future')"],
  ["newer schema", "PRAGMA user_version=1"],
  [
    "an extra trigger",
    "CREATE TRIGGER sqliteXextra AFTER INSERT ON state_migrations BEGIN SELECT 1; END",
  ],
  [
    "reordered ledger",
    "UPDATE state_migrations SET rowid=100 WHERE id='001_state_010'",
  ],
])("source schema verification refuses a backup with %s", (_name, sql) => {
  const source = f.source(6, false, false, (db) => db.exec(sql));
  let refused: unknown;
  try {
    verify(source.db);
  } catch (error) {
    refused = error;
  }
  expect(refused).toMatchObject({ error: { code: "INPUT_INVALID" } });
});
