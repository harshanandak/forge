import { ForgeFailure } from "../../src/contract/failure.ts";
import { digestBytes } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  newStreamCheckState,
  STREAM_TABLES,
  streamRows,
  streamTableCount,
  visitStreamPage,
} from "./stream-backup.ts";
import { createExportPageReader } from "./v3-export.ts";
import { hasRetainedV3Restore, hasV3Restore } from "./v3-restore.ts";
import { openBody, PLAINTEXT_BODY_BYTES } from "./v3-rows.ts";
import type { Seal } from "./v3-seal.ts";
import {
  hasV3Root,
  PAGE_BYTES,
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

function admittedPin(db: SqlDatabase): {
  envelopeDigest: string;
  hasBacking: boolean;
} {
  const backing = readPortableBacking(db);
  if (backing !== undefined)
    return { envelopeDigest: backing.manifestHash, hasBacking: true };
  if (!hasRetainedV3Restore(db)) throw unavailable();
  const pins = db.all(
    `SELECT DISTINCT pin FROM ${STAGE} WHERE pin IS NOT NULL LIMIT ${ROSTER_PAGES + 1}`,
  );
  const pin = pins[0]?.pin;
  if (pins.length !== 1 || typeof pin !== "string") throw unavailable();
  return { envelopeDigest: pin, hasBacking: false };
}

const sameValues = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

function streamIdsOf(db: SqlDatabase): string[] {
  if (!hasV3Restore(db)) return [];
  const rows = db.all(
    `SELECT id FROM ${STAGE} WHERE id LIKE 'stream:%' LIMIT ${ROSTER_PAGES + 1}`,
  );
  if (rows.length > ROSTER_PAGES) throw unavailable();
  const entries = rows.map((row) => {
    if (typeof row.id !== "string" || !/^stream:(0|[1-9][0-9]*)$/.test(row.id))
      throw unavailable();
    return { id: row.id, ordinal: Number(row.id.slice("stream:".length)) };
  });
  entries.sort((a, b) => a.ordinal - b.ordinal);
  if (entries.some((entry, index) => entry.ordinal !== index))
    throw unavailable();
  return entries.map((entry) => entry.id);
}

function readStreamPages(
  db: SqlDatabase,
  maxPages: number,
  hasBacking: boolean,
) {
  const ids = streamIdsOf(db);
  if (ids.length > maxPages) throw unavailable();
  const tableCount = streamTableCount(db);
  if (ids.length === 0) {
    if (tableCount === 0) return [];
    if (hasBacking)
      throw new ForgeFailure({
        code: "INPUT_CONFLICT",
        message:
          "Restore verification cannot compare live streams without staged stream pages",
        retry: "never",
      });
    throw unavailable();
  }
  if (tableCount !== STREAM_TABLES.length) throw unavailable();
  const reject = (): never => {
    throw unavailable();
  };
  const state = newStreamCheckState();
  const live = streamRows(db);
  const pages: { id: string; bytes: number; hash: string }[] = [];
  for (const id of ids) {
    const row = db.get(
      `SELECT CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN body END AS body FROM ${STAGE} WHERE id=?`,
      [id],
    );
    const stored = row?.body;
    if (!(typeof stored === "string" || stored instanceof Uint8Array))
      throw unavailable();
    const body = openBody(db, "page", id, stored);
    pages.push({ id, bytes: Buffer.byteLength(body), hash: digestBytes(body) });
    visitStreamPage(body, state, reject, (index, values, epoch) => {
      const next = live.next();
      if (next.done || next.value[0] !== index) throw unavailable();
      const actual = next.value[1];
      if (index === 0) {
        if (
          actual.length !== values.length ||
          typeof actual[0] !== "string" ||
          actual[0].length === 0 ||
          actual[0] === epoch ||
          !sameValues(actual.slice(1), values.slice(1))
        )
          throw unavailable();
      } else {
        const expected =
          index === 4 ? [...values.slice(0, 5), values[5] ?? epoch] : values;
        if (!sameValues(actual, expected)) throw unavailable();
      }
    });
  }
  if (!state.done || !live.next().done) throw unavailable();
  return pages;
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
  const { envelopeDigest, hasBacking } = admittedPin(db);
  const reader = createExportPageReader(db, root, backing);
  if (reader.count() !== root.pages.length) throw unavailable();
  const pages = root.pages.map(({ id }) => {
    const body = reader.read(id);
    if (body === undefined) throw unavailable();
    return { id, bytes: Buffer.byteLength(body), hash: digestBytes(body) };
  });
  const streams = readStreamPages(db, ROSTER_PAGES - pages.length, hasBacking);
  return {
    envelopeDigest,
    activationDigest: root.activationDigest,
    coveredHead: root.coveredHead,
    eventWatermark: root.eventWatermark,
    publicDigest: root.publicDigest,
    counts: root.counts,
    pages: [...pages, ...streams],
  };
}
