import { closeSync, openSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const { exec } = DatabaseSync.prototype;
DatabaseSync.prototype.exec = function (sql) {
  exec.call(this, sql);
  const copy = /^VACUUM INTO '(.*)'$/.exec(sql)?.[1].replaceAll("''", "'");
  if (copy === undefined) return;
  if (import.meta.url.endsWith("?ledger")) {
    const db = new DatabaseSync(copy);
    exec.call(db, "DELETE FROM state_migrations");
    db.close();
    return;
  }
  const file = openSync(copy, "r+");
  writeSync(file, Buffer.alloc(4096, 255), 0, 4096, 8192);
  closeSync(file);
};
