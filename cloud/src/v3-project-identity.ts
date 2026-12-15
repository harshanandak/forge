import { ForgeFailure } from "../../src/contract/failure.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { TABLE_PROBE } from "./store.ts";
import {
  signProjectIdentity,
  verifyProjectIdentity,
  type Seal,
} from "./v3-seal.ts";

const IDENTITY =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const isProjectIdentity = (value: unknown): value is string =>
  typeof value === "string" && IDENTITY.test(value);

export const PROJECT_IDENTITY_TABLE = "cloud_v3_project_identity";

const CREATE = `CREATE TABLE ${PROJECT_IDENTITY_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL, mac TEXT NOT NULL) WITHOUT ROWID`;
const READ = `SELECT identity, mac FROM ${PROJECT_IDENTITY_TABLE} WHERE id=1`;
const WRITE = `INSERT INTO ${PROJECT_IDENTITY_TABLE} VALUES (1, ?, ?)`;
const RESIGN = `UPDATE ${PROJECT_IDENTITY_TABLE} SET mac=? WHERE id=1`;

const failure = (code: string, message: string) =>
  new ForgeFailure({ code, message, retry: "never" });
const unavailable = () =>
  failure("UNAVAILABLE", "Cloud v3 root is unavailable");

const invalidIdentity = () =>
  failure("INPUT_INVALID", "projectIdentity must be a valid UUID");

export function provisionIdentityOf(
  input: Record<string, unknown>,
): string | undefined {
  if (Object.keys(input).length === 0) return undefined;
  if (Object.keys(input).length !== 1 || !("projectIdentity" in input))
    throw failure("INPUT_INVALID", "Expected an empty provision body");
  if (!isProjectIdentity(input.projectIdentity)) throw invalidIdentity();
  return input.projectIdentity;
}

export function bindProjectIdentity(
  db: SqlDatabase,
  seal: Seal,
  project: string,
  claimed: string,
): void {
  if (!isProjectIdentity(claimed) || project === "") throw invalidIdentity();
  const mac = signProjectIdentity(seal, project, claimed);
  db.transaction(() => {
    const present = db.get(TABLE_PROBE, [PROJECT_IDENTITY_TABLE]) !== undefined;
    if (present) {
      const row = db.get(READ);
      if (row !== undefined) {
        if (
          typeof row.identity !== "string" ||
          !isProjectIdentity(row.identity) ||
          typeof row.mac !== "string" ||
          !verifyProjectIdentity(seal, project, row.identity, row.mac)
        )
          throw unavailable();
        if (row.identity !== claimed)
          throw failure(
            "INPUT_CONFLICT",
            "The project is bound to a different project identity",
          );
        if (row.mac !== mac) db.run(RESIGN, [mac]);
        return;
      }
    } else {
      db.exec(CREATE);
    }
    db.run(WRITE, [claimed, mac]);
  });
}
