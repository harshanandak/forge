import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { isProjectName } from "./project-name.ts";
import { TABLE_PROBE } from "./store.ts";
import {
  signHold,
  signHoldMove,
  verifyHold,
  verifyHoldMove,
  type Seal,
} from "./v3-seal.ts";

export const HOLD_TABLE = "cloud_v3_hold";
const MOVE_TABLE = "cloud_v3_hold_move";

const CREATE = `CREATE TABLE ${HOLD_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), held INTEGER NOT NULL CHECK(held IN (0,1)), mac TEXT NOT NULL) WITHOUT ROWID`;
const READ = `SELECT held, mac FROM ${HOLD_TABLE} WHERE id=1`;
const WRITE = `INSERT INTO ${HOLD_TABLE} VALUES (1, ?, ?)`;
const UPDATE = `UPDATE ${HOLD_TABLE} SET held=?, mac=? WHERE id=1`;
const MOVE_CREATE = `CREATE TABLE ${MOVE_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, mac TEXT NOT NULL) WITHOUT ROWID`;
const MOVE_READ = `SELECT body, mac FROM ${MOVE_TABLE} WHERE id=1`;
const MOVE_WRITE = `INSERT INTO ${MOVE_TABLE} VALUES (1, ?, ?)`;
const MOVE_RESIGN = `UPDATE ${MOVE_TABLE} SET mac=? WHERE id=1`;
const MOVE_DROP = `DROP TABLE ${MOVE_TABLE}`;

const MOVE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ORIGIN_MAX = 512;

const failure = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });
const unavailable = () =>
  failure("UNAVAILABLE", "Cloud v3 hold state is unavailable");
const conflict = (message: string) => failure("INPUT_CONFLICT", message);
const CANCEL =
  "Send hold without a move: its refusal names the reserved move. Then send release with exactly that move to cancel it";

export type HoldAction = "hold" | "release";
export interface HoldMove {
  readonly id: string;
  readonly origin: string;
  readonly project: string;
}
export interface HoldState {
  readonly held: boolean;
  readonly move?: HoldMove;
}

function isOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length > ORIGIN_MAX) return false;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}

function moveOf(value: unknown): HoldMove {
  if (
    !isObject(value) ||
    Object.keys(value).length !== 3 ||
    typeof value.id !== "string" ||
    !MOVE_ID.test(value.id) ||
    !isOrigin(value.origin) ||
    !isProjectName(value.project)
  )
    throw failure(
      "INPUT_INVALID",
      "move must be exactly a UUID id, an HTTP or HTTPS origin and a project name",
    );
  return { id: value.id, origin: value.origin, project: value.project };
}

export function holdRequestOf(input: Record<string, unknown>): {
  readonly action: HoldAction;
  readonly move?: HoldMove;
} {
  const { action } = input;
  const moving = Object.hasOwn(input, "move");
  if (
    Object.keys(input).length !== (moving ? 2 : 1) ||
    (action !== "hold" && action !== "release")
  )
    throw failure("INPUT_INVALID", 'action must be "hold" or "release"');
  return moving ? { action, move: moveOf(input.move) } : { action };
}

function rowHold(
  db: SqlDatabase,
  seal: Seal,
): { readonly held: boolean; readonly mac: string } | undefined {
  if (db.get(TABLE_PROBE, [HOLD_TABLE]) === undefined) return undefined;
  const row = db.get(READ);
  const held = row?.held === 1 ? true : row?.held === 0 ? false : undefined;
  if (
    row === undefined ||
    held === undefined ||
    typeof row.mac !== "string" ||
    !verifyHold(seal, held, row.mac)
  )
    throw unavailable();
  return { held, mac: row.mac };
}

function rowMove(
  db: SqlDatabase,
  seal: Seal,
): { readonly body: string; readonly mac: string } | undefined {
  if (db.get(TABLE_PROBE, [MOVE_TABLE]) === undefined) return undefined;
  const row = db.get(MOVE_READ);
  if (
    typeof row?.body !== "string" ||
    typeof row.mac !== "string" ||
    !verifyHoldMove(seal, row.body, row.mac)
  )
    throw unavailable();
  return { body: row.body, mac: row.mac };
}

type HoldView =
  | { readonly state: "free" | "held" }
  | { readonly state: "reserved"; readonly move: HoldMove };

export function readV3Hold(db: SqlDatabase, seal: Seal): HoldView {
  return db.transaction<HoldView>(() => {
    const held = rowHold(db, seal)?.held === true;
    const reserved = rowMove(db, seal);
    if (!reserved) return { state: held ? "held" : "free" };
    try {
      return { state: "reserved", move: moveOf(JSON.parse(reserved.body)) };
    } catch {
      throw unavailable();
    }
  });
}

export function isV3Held(db: SqlDatabase, seal: Seal): boolean {
  const held = rowHold(db, seal)?.held === true;
  return rowMove(db, seal) !== undefined || held;
}

function writeHold(db: SqlDatabase, seal: Seal, held: boolean): void {
  const current = rowHold(db, seal);
  if (current === undefined && !held) return;
  const mac = signHold(seal, held);
  if (current === undefined) {
    db.exec(CREATE);
    db.run(WRITE, [1, mac]);
  } else if (current.held !== held || current.mac !== mac)
    db.run(UPDATE, [held ? 1 : 0, mac]);
}

export function setV3Hold(
  db: SqlDatabase,
  seal: Seal,
  held: boolean,
  move?: HoldMove,
): HoldState {
  return db.transaction(() => {
    const wasHeld = rowHold(db, seal)?.held === true;
    const reserved = rowMove(db, seal);
    const wanted = move && canonicalJson(move);
    if (reserved && wanted !== undefined && wanted !== reserved.body)
      throw conflict(`The project is reserved for a different move. ${CANCEL}`);
    if (!held) {
      if (reserved && wanted === undefined)
        throw conflict(`The project is reserved for a move. ${CANCEL}`);
      if (!reserved && wanted !== undefined && wasHeld)
        throw conflict(
          "The project is held, but no move is reserved. Send release without a move to release it",
        );
      if (reserved) db.exec(MOVE_DROP);
      writeHold(db, seal, false);
      return { held };
    }
    if (reserved && wanted === undefined)
      throw conflict(
        `The project is reserved for the move ${reserved.body}. Send release with exactly that move to cancel it`,
      );
    if (reserved && !wasHeld)
      throw conflict(
        "The project was released while this move was reserved, so it may have changed. Send release with this move to cancel it, then reserve a new move",
      );
    if (wasHeld && !reserved && wanted !== undefined)
      throw conflict(
        "The project is already held. An earlier move may still be running, and who placed the hold was not recorded. Once you are certain that move has stopped, a project admin can release the hold from any machine using forge remote hold <url> --project <name> --admin-token-env <NAME> --release --confirm-stopped, then reserve again",
      );
    writeHold(db, seal, true);
    if (wanted === undefined) return { held };
    const mac = signHoldMove(seal, wanted);
    if (reserved === undefined) {
      db.exec(MOVE_CREATE);
      db.run(MOVE_WRITE, [wanted, mac]);
    } else if (reserved.mac !== mac) db.run(MOVE_RESIGN, [mac]);
    return { held, move: moveOf(JSON.parse(wanted)) };
  });
}
