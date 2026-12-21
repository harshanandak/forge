import { ForgeFailure } from "../../contract/failure.ts";
import type { SqlDatabase, SqlRow, SqlValue } from "../../ports/store.ts";

export const STORE_GENERATION_MIGRATION_ID = "013_store_generation";
export const STORE_GENERATION_TABLE = "state_store_generation";
export const STORE_GENERATION_MAX = 9223372036854775807n;

export interface StoreGeneration {
  readonly identity: string;
  readonly generation: bigint;
}

function invalid(message: string): never {
  throw new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });
}

function integer(value: SqlValue | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value))
    return BigInt(value);
  return invalid("Store generation metadata requires repair");
}

export function parseStoreGeneration(row: SqlRow | undefined): StoreGeneration {
  if (
    !row ||
    typeof row.identity !== "string" ||
    !/^[0-9a-f]{32}$/.test(row.identity)
  )
    invalid("Store generation metadata requires repair");
  const generation = integer(row.generation);
  if (generation < 1n || generation > STORE_GENERATION_MAX)
    invalid("Store generation metadata requires repair");
  return { identity: row.identity, generation };
}

export function readStoreGeneration(db: SqlDatabase): StoreGeneration {
  return parseStoreGeneration(
    db.get("SELECT identity,generation FROM state_store_generation WHERE id=1"),
  );
}

export function nextStoreGeneration(generation: bigint): bigint {
  if (generation >= STORE_GENERATION_MAX)
    invalid("Store generation is exhausted");
  return generation + 1n;
}

export function writeStoreGeneration(
  db: SqlDatabase,
  value: StoreGeneration,
): void {
  if (
    !/^[0-9a-f]{32}$/.test(value.identity) ||
    value.generation < 1n ||
    value.generation > STORE_GENERATION_MAX ||
    db.run(
      "UPDATE state_store_generation SET identity=?,generation=? WHERE id=1",
      [value.identity, value.generation],
    ).changes !== 1
  )
    invalid("Store generation metadata requires repair");
}
