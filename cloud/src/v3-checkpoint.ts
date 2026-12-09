import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { type DurableStorage, TABLE_PROBE } from "./store.ts";
import {
  archive,
  COLLECTIONS,
  COMMITS,
  countWork,
  entryDigest,
  foldTranscriptPages,
  inheritV3Work,
  PAGE_BYTES,
  PAGES,
  PAGE_SCHEMA,
  readSealedRoot,
  recoverV3,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  transcriptPageFrames,
  ROOT,
  TAIL_ROWS,
  type Discovery,
  type V3Image,
} from "./v3-store.ts";
import { BOUNDED_MAC, type Seal, signRoot, verifyRow } from "./v3-seal.ts";

const STAGE = "cloud_v3_checkpoint";
const STAGED = "cloud_v3_checkpoint_pages";
const RETIRED = "cloud_v3_retired_pages";
export { PAGE_BYTES };
const MANIFEST_BYTES = 128 * 1024;
const TURN_ROWS = 64;
const TURN_MAX_NON_TAIL_ROWS = 39;
const TURN_TAIL_ROWS = Math.floor((TURN_ROWS - TURN_MAX_NON_TAIL_ROWS) / 2);
const TURN_TAIL_BYTES = 512 * 1024;
const SNAPSHOT = "snapshot:0";
const activeStages = new WeakSet<DurableStorage>();

const unverified = () =>
  new ForgeFailure({
    code: "UNAVAILABLE",
    message: "Cloud v3 checkpoint cannot be verified within one turn",
    retry: "never",
  });

function requireCheckpoint(condition: unknown): asserts condition {
  if (!condition) throw unverified();
}

export function checkpointPrefixLength(lengths: readonly number[]): number {
  let count = 0;
  let remaining = TURN_TAIL_BYTES;
  for (const bytes of lengths) {
    if (count === TURN_TAIL_ROWS || bytes > remaining) break;
    remaining -= bytes;
    count++;
  }
  return count;
}

type Item = readonly [
  string,
  string,
  string | null,
  number | undefined,
  string?,
];

export function inventory(
  image: V3Image,
  pages: ReadonlyMap<string, Buffer>,
  collections: readonly (typeof COLLECTIONS)[number][] = COLLECTIONS,
): Item[] {
  countWork(image, "passes.inventory");
  const items = collections.flatMap((collection) =>
    [...image.entries[collection].keys()].sort().map((key): Item => {
      countWork(image, "visits.inventory");
      const slot = image.entries[collection].get(key)!;
      const item = (body: string | null): Item =>
        slot.updatedAt === undefined
          ? [collection, key, body, slot.revision]
          : [collection, key, body, slot.revision, slot.updatedAt];
      if ("deleted" in slot) return item(null);
      if ("value" in slot) return item(canonicalJson(slot.value));
      const data = pages
        .get(slot.page)
        ?.subarray(slot.offset, slot.offset + slot.length);
      requireCheckpoint(
        data?.length === slot.length && digestBytes(data) === slot.digest,
      );
      const body = data.toString("utf8");
      requireCheckpoint(digestBytes(body) === slot.digest);
      return item(body);
    }),
  );
  inheritV3Work(items, image);
  return items;
}

export function storedPages(db: SqlDatabase, table: string) {
  const rows = db.all(
    `SELECT id, CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${table} ORDER BY id LIMIT ${ROSTER_PAGES + 1}`,
  );
  requireCheckpoint(rows.length <= ROSTER_PAGES);
  return new Map(
    rows.map(({ id, body }) => {
      requireCheckpoint(typeof id === "string" && typeof body === "string");
      return [id, body];
    }),
  );
}

function pack(items: readonly Item[]) {
  let offset = 0;
  const snapshot: string[] = [];
  const directory = items.map(
    ([collection, key, body, revision, updatedAt]) => {
      const metadata = {
        ...(revision === undefined ? {} : { revision }),
        ...(updatedAt === undefined ? {} : { updatedAt }),
      };
      if (body === null) return { collection, key, ...metadata, deleted: true };
      const length = Buffer.byteLength(body);
      const entry = {
        collection,
        key,
        ...metadata,
        page: SNAPSHOT,
        offset,
        length,
        digest: digestBytes(body),
      };
      offset += length;
      snapshot.push(body);
      return entry;
    },
  );
  return new Map([
    ["directory:0", canonicalJson(directory)],
    [SNAPSHOT, snapshot.join("")],
  ]);
}

type TranscriptMeta = {
  id: string;
  ordinal: number;
  count: number;
  bytes: number;
  hash: string;
};

function transcriptMeta(body: string, ordinal: number): TranscriptMeta {
  const frames = transcriptPageFrames(body);
  return {
    id: `transcript:${ordinal}`,
    ordinal,
    count: frames.length,
    bytes: Buffer.byteLength(body),
    hash: digestBytes(body),
  };
}

function transcriptMetas(pages: ReadonlyMap<string, string>) {
  const ids = [...pages.keys()].filter((id) => id.startsWith("transcript:"));
  const metas = ids.map((id) => {
    const ordinal = Number(id.slice("transcript:".length));
    requireCheckpoint(Number.isSafeInteger(ordinal) && ordinal >= 0);
    return transcriptMeta(pages.get(id)!, ordinal);
  });
  metas.sort((a, b) => a.ordinal - b.ordinal);
  requireCheckpoint(metas.every((meta, index) => meta.ordinal === index));
  return metas;
}

export function roster(
  pages: ReadonlyMap<string, string>,
  items: readonly Item[],
  cut: number,
  transcripts = transcriptMetas(pages),
  transcriptPageBudget = TRANSCRIPT_PAGES,
) {
  let covered = 0;
  const transcript = transcripts.map((meta) => {
    const first = meta.count ? covered + 1 : null;
    covered += meta.count;
    const last = meta.count ? covered : null;
    return { ...meta, kind: "transcript", first, last };
  });
  requireCheckpoint(covered === cut);
  const counts = {
    directory: items.length,
    snapshot: items.filter((item) => item[2] !== null).length,
    transcript: covered,
  };
  const directoryBody = pages.get("directory:0");
  const snapshotBody = pages.get(SNAPSHOT);
  requireCheckpoint(directoryBody !== undefined && snapshotBody !== undefined);
  const listed = [
    {
      id: "directory:0",
      kind: "directory",
      ordinal: 0,
      count: counts.directory,
      first: items[0]?.slice(0, 2) ?? null,
      last: items.at(-1)?.slice(0, 2) ?? null,
      bytes: Buffer.byteLength(directoryBody),
      hash: digestBytes(directoryBody),
    },
    {
      id: SNAPSHOT,
      kind: "snapshot",
      ordinal: 0,
      count: counts.snapshot,
      first: null,
      last: null,
      bytes: Buffer.byteLength(snapshotBody),
      hash: digestBytes(snapshotBody),
    },
    ...transcript,
  ];
  requireCheckpoint(transcripts.length <= transcriptPageBudget);
  requireCheckpoint(listed.every(({ bytes }) => bytes <= PAGE_BYTES));
  return {
    counts,
    bytes: {
      directory: listed[0]!.bytes,
      snapshot: listed[1]!.bytes,
      transcript: transcript.reduce((total, { bytes }) => total + bytes, 0),
    },
    pages: listed,
  };
}

export function reconcile(
  pages: ReadonlyMap<string, string>,
  expected: readonly Item[],
) {
  countWork(expected, "passes.reconcile");
  const body = pages.get("directory:0");
  const snapshot = pages.get(SNAPSHOT);
  requireCheckpoint(body !== undefined && snapshot !== undefined);
  const bytes = Buffer.from(snapshot);
  let offset = 0;
  const entries = expected.map(
    ([collection, key, value, revision, updatedAt]) => {
      countWork(expected, "visits.reconcile");
      const metadata = {
        ...(revision === undefined ? {} : { revision }),
        ...(updatedAt === undefined ? {} : { updatedAt }),
      };
      if (value === null)
        return { collection, key, ...metadata, deleted: true };
      const length = Buffer.byteLength(value);
      const digest = digestBytes(value);
      requireCheckpoint(
        digestBytes(bytes.subarray(offset, offset + length)) === digest,
      );
      const entry = { collection, key, page: SNAPSHOT, offset, length, digest };
      offset += length;
      return { ...entry, ...metadata };
    },
  );
  requireCheckpoint(offset === bytes.length && canonicalJson(entries) === body);
}

export function digestProjection(items: readonly Item[]) {
  return digestValue(
    items.map(([collection, key, body, revision, updatedAt]) => [
      collection,
      key,
      entryDigest(
        body === null ? null : digestBytes(body),
        revision,
        updatedAt,
      ),
    ]),
  );
}

export function archivedCheck(
  db: SqlDatabase,
  options: {
    admit: AdmitLeaseRequest;
    failure: () => Error;
    pages?: ReadonlyMap<string, string> | undefined;
    transcriptPages?: number | undefined;
  },
) {
  const { admit, failure } = options;
  const sealed = (
    image: V3Image,
    { current }: Discovery,
    verifiedPages?: ReadonlyMap<string, string>,
  ) => {
    const { root, recordFloor } = image;
    try {
      const readPage = (id: string) => {
        const staged = options.pages?.get(id);
        if (staged !== undefined) return staged;
        const verified = verifiedPages?.get(id);
        if (verified !== undefined) return verified;
        const row = db.get(
          `SELECT CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${PAGES} WHERE id=?`,
          [id],
        );
        requireCheckpoint(typeof row?.body === "string");
        return row.body;
      };
      const directories = root.pages.filter(({ kind }) => kind === "directory");
      const snapshots = root.pages.filter(({ kind }) => kind === "snapshot");
      const transcriptEntries = root.pages.filter(
        ({ kind }) => kind === "transcript",
      );
      requireCheckpoint(
        directories.length === 1 &&
          directories[0]!.id === "directory:0" &&
          snapshots.length === (root.generation === 0 ? 0 : 1) &&
          (snapshots.length === 0 || snapshots[0]!.id === SNAPSHOT) &&
          transcriptEntries.length > 0 &&
          root.pages.length ===
            directories.length + snapshots.length + transcriptEntries.length,
      );
      const verifyBody = (entry: (typeof root.pages)[number], body: string) => {
        requireCheckpoint(
          Buffer.byteLength(body) === entry.bytes &&
            digestBytes(body) === entry.hash,
        );
      };
      let position = 0;
      let boundary = current ? root.coveredHead + 1 : 0;
      const hashes: string[] = [];
      if (!current)
        for (const entry of transcriptEntries) {
          const body = readPage(entry.id);
          verifyBody(entry, body);
          const frames = transcriptPageFrames(body);
          requireCheckpoint(frames.length === entry.count);
          for (const frame of frames) {
            position++;
            if (isObject(frame) && frame.operation === "restore.activate")
              boundary = position;
          }
          hashes.push(digestBytes(body));
        }
      const inspect = current
        ? (body: string, frames: readonly unknown[]) => {
            const entry = transcriptEntries[hashes.length]!;
            verifyBody(entry, body);
            requireCheckpoint(frames.length === entry.count);
            position += frames.length;
            hashes.push(digestBytes(body));
          }
        : undefined;
      const stream = function* () {
        for (const entry of transcriptEntries) yield readPage(entry.id);
      };
      const folded = foldTranscriptPages(
        db,
        stream(),
        "archived",
        admit,
        {
          root,
          boundary,
        },
        inspect,
      );
      requireCheckpoint(position === root.coveredHead);
      const transcriptDigest =
        hashes.length === 1 ? hashes[0] : digestValue(hashes);
      requireCheckpoint(transcriptDigest === root.transcriptDigest);
      const expected = inventory(folded, new Map());
      if (root.generation !== 0) {
        const directoryBody = readPage("directory:0");
        const snapshotBody = readPage(SNAPSHOT);
        verifyBody(directories[0]!, directoryBody);
        verifyBody(snapshots[0]!, snapshotBody);
        const projection = new Map([
          ["directory:0", directoryBody],
          [SNAPSHOT, snapshotBody],
        ]);
        reconcile(projection, expected);
      }
      requireCheckpoint(
        digestProjection(expected) === root.publicDigest &&
          folded.head === root.coveredHead &&
          folded.eventWatermark === root.eventWatermark &&
          folded.recordFloor === recordFloor,
      );
      image.fold = folded.fold!;
    } catch {
      throw failure();
    }
  };
  return { admit, sealed, transcriptPages: options.transcriptPages };
}

function discardStage(db: SqlDatabase) {
  db.exec(`DROP TABLE IF EXISTS ${STAGED}`);
  db.exec(`DROP TABLE IF EXISTS ${STAGE}`);
}

function collect(db: SqlDatabase, cut: number) {
  db.transaction(() => {
    db.run(`DELETE FROM ${COMMITS} WHERE sequence<=?`, [cut]);
    db.exec(`DROP TABLE IF EXISTS ${RETIRED}`);
    discardStage(db);
  });
}

function commitHead(db: SqlDatabase, coveredHead: number) {
  const last = db.get(
    `SELECT sequence FROM ${COMMITS} ORDER BY sequence DESC LIMIT 1`,
  );
  return Math.max(coveredHead, Number(last?.sequence ?? 0));
}

type ReplaceWarm = (image: V3Image | undefined) => void;

export async function checkpointV3(
  db: SqlDatabase,
  commitSeal: Seal,
  storage: DurableStorage,
  warm: V3Image | undefined,
  replaceWarm: ReplaceWarm,
  admit: AdmitLeaseRequest,
  transcriptPages = warm?.transcriptPages ?? TRANSCRIPT_PAGES,
) {
  requireCheckpoint(!activeStages.has(storage));
  activeStages.add(storage);
  try {
    return await checkpoint(
      db,
      commitSeal,
      storage,
      warm,
      replaceWarm,
      admit,
      transcriptPages,
    );
  } finally {
    activeStages.delete(storage);
  }
}

async function checkpoint(
  db: SqlDatabase,
  commitSeal: Seal,
  storage: DurableStorage,
  warm: V3Image | undefined,
  replaceWarm: ReplaceWarm,
  admit: AdmitLeaseRequest,
  transcriptPages: number,
) {
  const { root, envelope } = readSealedRoot(db, commitSeal);
  requireCheckpoint(root.activationDigest === undefined);
  if (db.get(TABLE_PROBE, [RETIRED])) collect(db, root.coveredHead);
  const source = canonicalJson(root);
  const seal = digestBytes(source);
  const tail = commitHead(db, root.coveredHead) - root.coveredHead;
  requireCheckpoint(tail >= 0 && tail <= TAIL_ROWS);
  const candidateCount = Math.min(tail, TURN_TAIL_ROWS);
  const candidates = db.all(
    `SELECT sequence, ${BOUNDED_MAC}, length(CAST(body AS BLOB)) AS bytes, CASE WHEN sum(length(CAST(body AS BLOB))) OVER (ORDER BY sequence)<=${TURN_TAIL_BYTES} THEN body END AS body FROM ${COMMITS} WHERE sequence>? AND sequence<=? ORDER BY sequence`,
    [root.coveredHead, root.coveredHead + candidateCount],
  );
  requireCheckpoint(candidates.length === candidateCount);
  const count = checkpointPrefixLength(
    candidates.map(({ bytes }) => Number(bytes)),
  );
  requireCheckpoint(tail === 0 || count > 0);
  const cut = root.coveredHead + count;
  const frames = candidates.slice(0, count);
  requireCheckpoint(
    frames.every(({ sequence, body, mac }) =>
      verifyRow(commitSeal, root.incarnation, sequence, body, mac),
    ),
  );
  const transcriptEntries = root.pages.filter(
    ({ kind }) => kind === "transcript",
  );
  requireCheckpoint(transcriptEntries.length > 0);
  const openEntry = transcriptEntries.at(-1)!;
  const openRow = db.get(
    `SELECT CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${PAGES} WHERE id=?`,
    [openEntry.id],
  );
  requireCheckpoint(typeof openRow?.body === "string");
  const openBody = openRow.body;
  requireCheckpoint(
    Buffer.byteLength(openBody) === openEntry.bytes &&
      digestBytes(openBody) === openEntry.hash,
  );
  const openFrames = transcriptPageFrames(openBody);
  requireCheckpoint(openFrames.length === openEntry.count);
  const previous = new Map<string, Buffer>();
  if (root.generation !== 0) {
    const snapshotRow = db.get(
      `SELECT CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${PAGES} WHERE id=?`,
      [SNAPSHOT],
    );
    requireCheckpoint(typeof snapshotRow?.body === "string");
    previous.set(SNAPSHOT, Buffer.from(snapshotRow.body));
  }
  const verification = archivedCheck(db, {
    admit,
    failure: unverified,
    transcriptPages,
  });
  const image = recoverV3(
    db,
    commitSeal,
    { ...verification, pages: previous },
    { through: cut },
  );
  requireCheckpoint(image.head === cut);
  const expected = inventory(image, previous);
  const current =
    warm && !warm.stale && warm.head === cut
      ? inventory(warm, previous)
      : expected;
  const cutoff = Math.max(Number(image.root.receiptCutoff), Date.now());
  const packed = pack(current);
  let ordinal = openEntry.ordinal;
  let currentFrames = [...openFrames];
  const planned = transcriptEntries.slice(0, -1).map((entry) => ({
    id: entry.id,
    ordinal: entry.ordinal,
    count: entry.count,
    bytes: entry.bytes,
    hash: entry.hash,
  }));
  const changedTranscript = new Map<string, string>();
  const finish = () => {
    const id = `transcript:${ordinal}`;
    const body = canonicalJson(currentFrames);
    requireCheckpoint(Buffer.byteLength(body) <= PAGE_BYTES);
    const meta = {
      id,
      ordinal,
      count: currentFrames.length,
      bytes: Buffer.byteLength(body),
      hash: digestBytes(body),
    };
    const existing = planned.findIndex((entry) => entry.ordinal === ordinal);
    if (existing === -1) planned.push(meta);
    else planned[existing] = meta;
    if (id !== openEntry.id || body !== openBody)
      changedTranscript.set(id, body);
  };
  for (const { body } of frames) {
    const frame = archive(String(body));
    currentFrames.push(frame);
    if (Buffer.byteLength(canonicalJson(currentFrames)) > PAGE_BYTES) {
      currentFrames.pop();
      finish();
      ordinal++;
      currentFrames = [frame];
      requireCheckpoint(
        Buffer.byteLength(canonicalJson(currentFrames)) <= PAGE_BYTES,
      );
    }
  }
  finish();
  for (const [id, body] of changedTranscript) packed.set(id, body);
  const proposal = canonicalJson(
    roster(packed, current, cut, planned, transcriptPages),
  );
  requireCheckpoint(Buffer.byteLength(proposal) <= MANIFEST_BYTES);
  db.transaction(() => {
    discardStage(db);
    db.exec(
      `CREATE TABLE ${STAGE} (source TEXT NOT NULL, cut INTEGER NOT NULL, cutoff INTEGER NOT NULL, proposal TEXT NOT NULL)`,
    );
    db.exec(`CREATE TABLE ${STAGED} ${PAGE_SCHEMA}`);
    db.run(`INSERT INTO ${STAGE} VALUES (?, ?, ?, ?)`, [
      seal,
      cut,
      cutoff,
      proposal,
    ]);
    for (const [id, body] of packed)
      db.run(`INSERT INTO ${STAGED} VALUES (?, ?)`, [id, body]);
  });

  let published = false;
  try {
    await storage.sync?.();
    const staged = db.get(
      `SELECT source, cut, cutoff, CASE WHEN length(CAST(proposal AS BLOB))<=${MANIFEST_BYTES} THEN proposal END AS proposal FROM ${STAGE} LIMIT 1`,
    );
    requireCheckpoint(
      staged?.source === seal && staged.cut === cut && staged.cutoff === cutoff,
    );
    const readback = storedPages(db, STAGED);
    requireCheckpoint(
      readback.size === packed.size &&
        [...packed].every(([id, body]) => readback.get(id) === body),
    );
    reconcile(readback, expected);
    const readbackTranscripts = planned.map((meta) => {
      const body = changedTranscript.has(meta.id)
        ? readback.get(meta.id)
        : undefined;
      if (body === undefined) return meta;
      const actual = transcriptMeta(body, meta.ordinal);
      requireCheckpoint(
        actual.count === meta.count &&
          actual.bytes === meta.bytes &&
          actual.hash === meta.hash,
      );
      return actual;
    });
    const verified = roster(
      readback,
      expected,
      cut,
      readbackTranscripts,
      transcriptPages,
    );
    requireCheckpoint(canonicalJson(verified) === staged.proposal);
    const projectionDigest = digestProjection(expected);
    const transcriptDigest =
      planned.length === 1
        ? planned[0]!.hash
        : digestValue(planned.map(({ hash }) => hash));
    const manifest = canonicalJson({
      ...root,
      ...verified,
      generation: root.generation + 1,
      parentDigest: seal,
      coveredHead: cut,
      eventWatermark: image.eventWatermark,
      transcriptDigest,
      publicDigest: projectionDigest,
      privateDigest: digestValue([]),
    });
    requireCheckpoint(Buffer.byteLength(manifest) <= MANIFEST_BYTES);
    const publishedSnapshot = readback.get(SNAPSHOT);
    requireCheckpoint(publishedSnapshot !== undefined);
    const publishCheck = archivedCheck(db, {
      admit,
      failure: unverified,
      pages: readback,
      transcriptPages,
    });
    const publishPages = new Map([[SNAPSHOT, Buffer.from(publishedSnapshot)]]);
    const next = db.transaction(() => {
      const pinned = db.get(
        `SELECT 1 FROM ${ROOT} WHERE id=1 AND seal=? AND body=?`,
        [envelope, source],
      );
      requireCheckpoint(pinned);
      const head = commitHead(db, root.coveredHead);
      requireCheckpoint(head >= cut);
      replaceWarm(undefined);
      for (const [id, body] of readback)
        db.run(`INSERT OR REPLACE INTO ${PAGES} VALUES (?, ?)`, [id, body]);
      db.run(`DELETE FROM ${COMMITS} WHERE sequence<=?`, [cut]);
      db.run(`UPDATE ${ROOT} SET body=?, seal=? WHERE id=1`, [
        manifest,
        signRoot(commitSeal, manifest),
      ]);
      const verifiedRoot = recoverV3(
        db,
        commitSeal,
        { ...publishCheck, pages: publishPages },
        { through: cut },
      );
      return head === cut ? verifiedRoot : undefined;
    });
    published = true;
    try {
      await storage.sync?.();
    } catch (error) {
      replaceWarm(undefined);
      throw error;
    }
    if (next) replaceWarm(next);
    collect(db, cut);
    await storage.sync?.();
    return {
      coveredHead: cut,
      more: commitHead(db, cut) > cut,
      rosterDigest: digestValue(verified.pages),
      projectionDigest,
    };
  } finally {
    if (!published) db.transaction(() => discardStage(db));
  }
}
