import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { archivedCheck, storedPages } from "./v3-checkpoint.ts";
import {
  hasRetainedV3Restore,
  hasV3Restore,
  verifyV3Portable,
} from "./v3-restore.ts";
import { signManifest, type Seal } from "./v3-seal.ts";
import {
  COMMITS,
  PAGES,
  PAGE_BYTES,
  readSealedRoot,
  recoverV3,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  unavailable,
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
) {
  const { root } = readSealedRoot(db, seal);
  if (root.activationDigest !== undefined)
    conflict("the root is an activated restore");
  if (hasV3Restore(db) && !hasRetainedV3Restore(db))
    conflict("an admin restore is under way");
  const transcripts = root.pages.filter(({ kind }) => kind === "transcript");
  if (
    root.pages.length < 3 ||
    root.pages.length > ROSTER_PAGES ||
    root.pages[0]?.id !== "directory:0" ||
    root.pages[1]?.id !== "snapshot:0" ||
    transcripts.length !== root.pages.length - 2 ||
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
    }),
  );
  const pages = storedPages(db, PAGES);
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
      transcript: members[2]!,
      transcripts: members.slice(2),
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
  if (Buffer.byteLength(canonicalJson(exported)) >= EXPORT_BYTES)
    throw unavailable();
  return exported;
}
