import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, isObject } from "../../src/core/config/pointer.ts";
import type { SqlDatabase, SqlValue } from "../../src/ports/store.ts";
import {
  canonicalHostedRoutingJson,
  HOSTED_ROUTING_BODY_BYTES,
  type HostedRoutingInput,
  type HostedRoutingStore,
} from "./hosted-routing.ts";
import { HOSTED_ROUTING_KIND } from "./v3-reseal.ts";
import { openBody, sealBody } from "./v3-rows.ts";
import { HOSTED_ROUTING_TABLE } from "./v3-store.ts";

const SCHEMA = `(id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0), body BLOB NOT NULL) WITHOUT ROWID`;

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !value.includes("\0");

const isNoSuchTable = (error: unknown): boolean =>
  error instanceof Error && /no such table/i.test(error.message);

const integrity = () =>
  new ForgeFailure({
    code: "UNAVAILABLE",
    message: "Hosted routing input is unavailable",
    retry: "never",
  });

export function hostedRoutingRowId(
  tenant: string,
  project: string,
  restoreEpoch: string,
  user: string,
): string {
  if (
    !isText(tenant) ||
    !isText(project) ||
    !isText(restoreEpoch) ||
    !isText(user)
  )
    throw new Error("Invalid hosted routing row identity");
  return canonicalJson([
    "forge/hosted-routing/1",
    tenant,
    project,
    restoreEpoch,
    user,
  ]);
}

function rowIdForKey(restoreEpoch: string, key: string): string {
  const parts = key.split("\0");
  if (parts.length !== 3) throw new Error("Invalid hosted routing key");
  return hostedRoutingRowId(parts[0]!, parts[1]!, restoreEpoch, parts[2]!);
}

function revisionFromRow(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw integrity();
  return value;
}

export function createSqliteHostedRoutingStore(
  db: SqlDatabase,
  restoreEpoch: string,
): HostedRoutingStore {
  if (!isText(restoreEpoch))
    throw new Error("Invalid hosted routing restore epoch");

  const readRow = (sql: string, id: string) => {
    try {
      return db.get(sql, [id]);
    } catch (error) {
      if (isNoSuchTable(error)) return undefined;
      throw error;
    }
  };

  return {
    get(key: string): HostedRoutingInput | undefined {
      const id = rowIdForKey(restoreEpoch, key);
      const row = readRow(
        `SELECT revision, body FROM ${HOSTED_ROUTING_TABLE} WHERE id=?`,
        id,
      );
      if (row === undefined) return undefined;
      const revision = revisionFromRow(row.revision);
      const stored = row.body as SqlValue;
      if (!(typeof stored === "string" || stored instanceof Uint8Array))
        throw integrity();
      const text = openBody(db, HOSTED_ROUTING_KIND, id, stored);
      if (Buffer.byteLength(text) > HOSTED_ROUTING_BODY_BYTES)
        throw integrity();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw integrity();
      }
      if (!isObject(parsed) || parsed.revision !== revision) throw integrity();
      return parsed as unknown as HostedRoutingInput;
    },

    revisionOf(key: string): number | undefined {
      const id = rowIdForKey(restoreEpoch, key);
      const row = readRow(
        `SELECT revision FROM ${HOSTED_ROUTING_TABLE} WHERE id=?`,
        id,
      );
      if (row === undefined) return undefined;
      return revisionFromRow(row.revision);
    },

    set(key: string, value: HostedRoutingInput): void {
      const id = rowIdForKey(restoreEpoch, key);
      const text = canonicalHostedRoutingJson(value);
      if (Buffer.byteLength(text) > HOSTED_ROUTING_BODY_BYTES)
        throw new ForgeFailure({
          code: "INVALID_INPUT",
          message: "Hosted routing input exceeds the 64 KiB limit.",
          retry: "never",
        });
      const sealed = sealBody(db, HOSTED_ROUTING_KIND, id, text);
      db.exec(`CREATE TABLE IF NOT EXISTS ${HOSTED_ROUTING_TABLE} ${SCHEMA}`);
      const result = db.run(
        `INSERT INTO ${HOSTED_ROUTING_TABLE} (id, revision, body) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, body=excluded.body WHERE excluded.revision > ${HOSTED_ROUTING_TABLE}.revision`,
        [id, value.revision, sealed],
      );
      if (result.changes !== 1)
        throw new ForgeFailure({
          code: "INVALID_INPUT",
          message: "Revision must exceed the stored revision.",
          retry: "never",
        });
    },

    transaction<T>(run: () => T): T {
      return db.transaction(run);
    },
  };
}
