import { ForgeFailure } from "../../src/contract/failure.ts";
import { digestBytes } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { createExportPageReader } from "./v3-export.ts";
import { hasRetainedV3Restore, hasV3Restore } from "./v3-restore.ts";
import type { Seal } from "./v3-seal.ts";
import {
  hasV3Root,
  readPortableBacking,
  readSealedRoot,
  ROSTER_PAGES,
  unavailable,
  type PortableBackingPages,
} from "./v3-store.ts";

const STAGE = "cloud_v3_restore";

function stagedPin(db: SqlDatabase): string | null {
  if (!hasV3Restore(db)) return null;
  const rows = db.all(`SELECT DISTINCT pin FROM ${STAGE} LIMIT 3`);
  if (rows.length === 0) return null;
  const pins = new Set<string>();
  for (const row of rows) {
    if (row.pin === null) continue;
    if (typeof row.pin !== "string") throw unavailable();
    pins.add(row.pin);
  }
  if (pins.size !== 1) throw unavailable();
  return [...pins][0]!;
}

function admittedPin(db: SqlDatabase): string {
  const backing = readPortableBacking(db);
  if (backing !== undefined) return backing.manifestHash;
  if (!hasRetainedV3Restore(db)) throw unavailable();
  const pins = db.all(
    `SELECT DISTINCT pin FROM ${STAGE} WHERE pin IS NOT NULL LIMIT ${ROSTER_PAGES + 1}`,
  );
  const pin = pins[0]?.pin;
  if (pins.length !== 1 || typeof pin !== "string") throw unavailable();
  return pin;
}

export function verifyRestoreV3(
  db: SqlDatabase,
  seal: Seal,
  backing?: PortableBackingPages,
) {
  if (!hasV3Root(db)) return { activated: false, pin: stagedPin(db) };
  const { root } = readSealedRoot(db, seal);
  if (root.activationDigest === undefined)
    throw new ForgeFailure({
      code: "INPUT_CONFLICT",
      message:
        "Restore verification reads only an activated restore before promotion",
      retry: "reconcile_first",
    });
  if (typeof root.publicDigest !== "string") throw unavailable();
  const reader = createExportPageReader(db, root, backing);
  if (reader.count() !== root.pages.length) throw unavailable();
  const pages = root.pages.map(({ id }) => {
    const body = reader.read(id);
    if (body === undefined) throw unavailable();
    return { id, bytes: Buffer.byteLength(body), hash: digestBytes(body) };
  });
  return {
    envelopeDigest: admittedPin(db),
    activationDigest: root.activationDigest,
    coveredHead: root.coveredHead,
    eventWatermark: root.eventWatermark,
    publicDigest: root.publicDigest,
    counts: root.counts,
    pages,
  };
}
