import { Database } from "bun:sqlite";
import type { Statement } from "../src/ingest.ts";

type Value = string | number | null;

export class LocalD1 {
  readonly sqlite = new Database(":memory:", { strict: true });
  readonly bindings: Value[][] = [];
  calls = 0;

  constructor(migrations: ReadonlyArray<string>) {
    this.sqlite.exec("PRAGMA foreign_keys = ON");
    for (const migration of migrations) this.sqlite.exec(migration);
  }

  prepare(sql: string) {
    return {
      bind: (...values: Value[]) => {
        this.bindings.push(values);
        return {
          bind: () => {
            throw new Error("already bound");
          },
          execute: () => this.sqlite.query(sql).all(...values),
        };
      },
    };
  }

  batch<T>(statements: Statement[]): Promise<{ results: T[] }[]> {
    this.calls++;
    const results = this.sqlite.transaction(() =>
      statements.map((statement) => ({
        results: (statement as Statement & { execute(): T[] }).execute(),
      })),
    )();
    return Promise.resolve(results);
  }
}

export const ingestMigration = await Bun.file(
  new URL("../migrations/0001.sql", import.meta.url),
).text();
