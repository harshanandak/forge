import { streamPages, streamState } from "./stream-backup.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { openBody, PLAINTEXT_BODY_BYTES } from "./v3-rows.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { archivedCheck } from "./v3-checkpoint.ts";
import {
  hasRetainedV3Restore,
  hasV3Restore,
  portableBytes,
  verifyV3Portable,
  type PortablePage,
  type PortablePageReader,
} from "./v3-restore.ts";
import { buildPortable6, tombstoneDigestOf } from "./v3-portable.ts";
import { bindProjectIdentity } from "./v3-project-identity.ts";
import { signManifest, type Seal } from "./v3-seal.ts";
import {
  BUCKET_FILL_BYTES,
  COMMITS,
  PAGES,
  PAGE_BYTES,
  readSealedRoot,
  recoverV3,
  releaseV3ImageMemory,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  unavailable,
  type PortableBackingPages,
  type V3Image,
} from "./v3-store.ts";

export const EXPORT_BYTES = 256 * 1024 * 1024;

function conflict(reason: string): never {
  throw new ForgeFailure({
    code: "INPUT_CONFLICT",
    message: `Cloud v3 export requires a completed checkpoint: ${reason}`,
    retry: "reconcile_first",
  });
}

export function createExportPageReader(
  db: SqlDatabase,
  root: V3Image["root"],
  backing?: PortableBackingPages,
): PortablePageReader {
  const byId = new Map(root.pages.map((page) => [page.id, page]));
  let rows: ReturnType<SqlDatabase["all"]>;
  try {
    rows = db.all(`SELECT id FROM ${PAGES} LIMIT ${ROSTER_PAGES + 1}`);
  } catch (error) {
    if (
      backing === undefined ||
      !(error instanceof Error) ||
      !/no such table/i.test(error.message)
    )
      throw error;
    rows = [];
  }
  const sqlIds = new Set<string>();
  for (const row of rows) {
    const id = String(row.id);
    if (!byId.has(id)) throw unavailable();
    sqlIds.add(id);
  }
  const present = new Set<string>();
  for (const page of root.pages) {
    if (backing?.pins.get(page.id) === page.hash || sqlIds.has(page.id))
      present.add(page.id);
  }
  return {
    count: () => present.size,
    read(id: string) {
      const entry = byId.get(id);
      if (!entry) return undefined;
      if (backing !== undefined && backing.pins.get(id) === entry.hash) {
        const body = backing.pages.get(id);
        if (body === undefined) throw unavailable();
        return body;
      }
      let row: { body?: unknown } | undefined;
      try {
        row = db.get(
          `SELECT CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN body END AS body FROM ${PAGES} WHERE id=?`,
          [id],
        );
      } catch (error) {
        if (
          backing === undefined ||
          !(error instanceof Error) ||
          !/no such table/i.test(error.message)
        )
          throw error;
        throw unavailable();
      }
      const stored = row?.body;
      if (!(typeof stored === "string" || stored instanceof Uint8Array))
        throw unavailable();
      return openBody(db, "page", id, stored);
    },
  };
}

export function exportV3Stream(
  db: SqlDatabase,
  seal: Seal,
  source: string,
  admit: AdmitLeaseRequest,
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
  backing?: PortableBackingPages,
  projectIdentity?: string,
) {
  const state = streamState(db);
  const { root } = readSealedRoot(db, seal);
  if (root.activationDigest !== undefined)
    conflict("the root is an activated restore");
  if (hasV3Restore(db) && !hasRetainedV3Restore(db))
    conflict("an admin restore is under way");
  const directories = root.pages.filter(({ kind }) => kind === "directory");
  const snapshots = root.pages.filter(({ kind }) => kind === "snapshot");
  const transcripts = root.pages.filter(({ kind }) => kind === "transcript");
  if (
    root.pages.length < 3 ||
    root.pages.length > ROSTER_PAGES ||
    directories.length === 0 ||
    directories.length !== snapshots.length ||
    directories.length + snapshots.length + transcripts.length !==
      root.pages.length ||
    transcripts.length === 0 ||
    transcripts.some(({ ordinal }, index) => ordinal !== index)
  )
    conflict("the checkpoint roster is not portable");
  if (
    db.get(`SELECT sequence FROM ${COMMITS} WHERE sequence>? LIMIT 1`, [
      root.coveredHead,
    ])
  )
    conflict("commits follow the covered head");
  const image = recoverV3(
    db,
    seal,
    archivedCheck(db, {
      admit,
      failure: unavailable,
      transcriptPages,
      bucketFillBytes,
      backing,
    }),
  );
  const reader = createExportPageReader(db, root, backing);
  let pagesJsonBytes = 0;
  const members = root.pages.map(({ id, bytes, hash }, index) => {
    const body = reader.read(id);
    if (
      body === undefined ||
      Buffer.byteLength(body) !== bytes ||
      digestBytes(body) !== hash
    )
      throw unavailable();
    pagesJsonBytes += Buffer.byteLength(
      `${index === 0 ? "" : ","}{"body":${JSON.stringify(body)},"id":${JSON.stringify(id)}}`,
    );
    return { id, bytes, hash };
  });
  if (typeof root.publicDigest !== "string") throw unavailable();
  const unsigned = {
    format: "forge-cloud-portable/5",
    head: image.head,
    eventWatermark: image.eventWatermark,
    recordFloor: image.recordFloor,
    publicDigest: root.publicDigest,
    pages: members,
    source,
  };
  const verified = verifyV3Portable(
    db,
    seal,
    {
      head: unsigned.head,
      eventWatermark: unsigned.eventWatermark,
      recordFloor: unsigned.recordFloor,
      publicDigest: unsigned.publicDigest,
      members,
      transcript: members.find(({ id }) => id === "transcript:0")!,
      transcripts: members.filter(({ id }) => id.startsWith("transcript:")),
    },
    admit,
    () => reader,
  );
  const tombstoneDigest = tombstoneDigestOf(verified.image);
  releaseV3ImageMemory(verified.image);
  for (const { id, body } of streamPages(db)) {
    if (members.length >= ROSTER_PAGES) throw unavailable();
    members.push({
      id,
      bytes: Buffer.byteLength(body),
      hash: digestBytes(body),
    });
    pagesJsonBytes += 1 + Buffer.byteLength(JSON.stringify({ body, id }));
  }
  const manifest =
    projectIdentity === undefined
      ? signManifest(seal, unsigned)
      : buildPortable6({
          projectIdentity,
          securityTier: "hosted-mcp",
          head: unsigned.head,
          eventWatermark: unsigned.eventWatermark,
          recordFloor: unsigned.recordFloor,
          tombstoneDigest,
          publicDigest: unsigned.publicDigest,
          pages: members,
        });
  const pin =
    "envelopeDigest" in manifest
      ? manifest.envelopeDigest
      : digestBytes(canonicalJson(manifest));
  if (portableBytes(manifest, [], pin) + pagesJsonBytes >= EXPORT_BYTES)
    throw unavailable();
  if (projectIdentity !== undefined)
    bindProjectIdentity(db, seal, source, projectIdentity);
  const rootHash = digestBytes(canonicalJson(root));
  const pages: Iterable<PortablePage> = {
    *[Symbol.iterator]() {
      for (const { id, bytes, hash } of root.pages) {
        const body = reader.read(id);
        if (
          body === undefined ||
          Buffer.byteLength(body) !== bytes ||
          digestBytes(body) !== hash
        )
          throw unavailable();
        yield { id, body };
      }
      let index = root.pages.length;
      for (const page of streamPages(db)) {
        if (members[index++]?.hash !== digestBytes(page.body))
          conflict("streams changed");
        yield page;
      }
      if (index !== members.length || state !== streamState(db))
        conflict("streams changed");
    },
  };
  return { manifest, pin, pages, rootHash };
}

export function exportV3(
  db: SqlDatabase,
  seal: Seal,
  source: string,
  admit: AdmitLeaseRequest,
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
  backing?: PortableBackingPages,
  projectIdentity?: string,
) {
  const { manifest, pin, pages, rootHash } = exportV3Stream(
    db,
    seal,
    source,
    admit,
    transcriptPages,
    bucketFillBytes,
    backing,
    projectIdentity,
  );
  return { manifest, pin, pages: [...pages], rootHash };
}
