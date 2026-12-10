import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { archivedCheck, storedPages } from "./v3-checkpoint.ts";
import {
  hasRetainedV3Restore,
  hasV3Restore,
  portableBytes,
  verifyV3Portable,
} from "./v3-restore.ts";
import { signManifest, type Seal } from "./v3-seal.ts";
import {
  BUCKET_FILL_BYTES,
  COMMITS,
  PAGES,
  PAGE_BYTES,
  readSealedRoot,
  recoverV3,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  unavailable,
  type PortableBackingPages,
} from "./v3-store.ts";

const EXPORT_BYTES = 2 * ROSTER_PAGES * PAGE_BYTES;

function conflict(reason: string): never {
  throw new ForgeFailure({
    code: "INPUT_CONFLICT",
    message: `Cloud v3 export requires a completed checkpoint: ${reason}`,
    retry: "reconcile_first",
  });
}

export function exportV3(
  db: SqlDatabase,
  seal: Seal,
  source: string,
  admit: AdmitLeaseRequest,
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
  backing?: PortableBackingPages,
) {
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
  let pages: ReturnType<typeof storedPages>;
  try {
    pages = storedPages(db, PAGES);
  } catch (error) {
    if (
      backing === undefined ||
      !(error instanceof Error) ||
      !/no such table/i.test(error.message)
    )
      throw error;
    pages = new Map();
  }
  if (backing !== undefined)
    for (const page of root.pages)
      if (backing.pins.get(page.id) === page.hash) {
        const body = backing.pages.get(page.id);
        if (body === undefined) throw unavailable();
        pages.set(page.id, body);
      }
  const members = root.pages.map(({ id, bytes, hash }) => {
    const body = pages.get(id);
    if (
      body === undefined ||
      Buffer.byteLength(body) !== bytes ||
      digestBytes(body) !== hash
    )
      throw unavailable();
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
  verifyV3Portable(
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
    () => pages,
  );
  const manifest = signManifest(seal, unsigned);
  const exported = {
    manifest,
    pin: digestBytes(canonicalJson(manifest)),
    pages: root.pages.map(({ id }) => ({ id, body: pages.get(id)! })),
  };
  if (
    portableBytes(exported.manifest, exported.pages, exported.pin) >=
    EXPORT_BYTES
  )
    throw unavailable();
  return { ...exported, rootHash: digestBytes(canonicalJson(root)) };
}
