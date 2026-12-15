import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { TABLE_PROBE } from "./store.ts";
import { signHold, verifyHold, type Seal } from "./v3-seal.ts";

export const HOLD_TABLE = "cloud_v3_hold";

const CREATE = `CREATE TABLE ${HOLD_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), held INTEGER NOT NULL CHECK(held IN (0,1)), mac TEXT NOT NULL) WITHOUT ROWID`;
const READ = `SELECT held, mac FROM ${HOLD_TABLE} WHERE id=1`;
const WRITE = `INSERT INTO ${HOLD_TABLE} VALUES (1, ?, ?)`;
const UPDATE = `UPDATE ${HOLD_TABLE} SET held=?, mac=? WHERE id=1`;

const failure = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });
const unavailable = () =>
  failure("UNAVAILABLE", "Cloud v3 hold state is unavailable");

export type HoldAction = "hold" | "release";

export function holdActionOf(input: Record<string, unknown>): HoldAction {
  const action = input.action;
  if (
    Object.keys(input).length !== 1 ||
    (action !== "hold" && action !== "release")
  )
    throw failure("INPUT_INVALID", 'action must be "hold" or "release"');
  return action;
}

function rowHold(
  db: SqlDatabase,
  seal: Seal,
): { readonly held: boolean; readonly mac: string } | undefined {
  if (db.get(TABLE_PROBE, [HOLD_TABLE]) === undefined) return undefined;
  const row = db.get(READ);
  if (row === undefined) return undefined;
  const held = row.held === 1 ? true : row.held === 0 ? false : undefined;
  if (
    held === undefined ||
    typeof row.mac !== "string" ||
    !verifyHold(seal, held, row.mac)
  )
    throw unavailable();
  return { held, mac: row.mac };
}

export function isV3Held(db: SqlDatabase, seal: Seal): boolean {
  return rowHold(db, seal)?.held === true;
}

export function setV3Hold(db: SqlDatabase, seal: Seal, held: boolean): boolean {
  return db.transaction(() => {
    const present = db.get(TABLE_PROBE, [HOLD_TABLE]) !== undefined;
    if (!present && !held) return false;
    if (!present) db.exec(CREATE);
    const current = rowHold(db, seal);
    const value = held ? 1 : 0;
    const mac = signHold(seal, held);
    if (current === undefined) db.run(WRITE, [value, mac]);
    else if (current.held !== held || current.mac !== mac)
      db.run(UPDATE, [value, mac]);
    return held;
  });
}
