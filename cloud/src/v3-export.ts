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
  readSealedRoot,
  recoverV3,
  unavailable,
} from "./v3-store.ts";

const IDS = ["directory:0", "snapshot:0", "transcript:0"];
const EXPORT_BYTES = 1024 * 1024;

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
) {
  const { root } = readSealedRoot(db, seal);
  if (root.activationDigest !== undefined)
    conflict("the root is an activated restore");
  if (hasV3Restore(db) && !hasRetainedV3Restore(db))
    conflict("an admin restore is under way");
  if (
    root.pages.length !== IDS.length ||
    root.pages.some(({ id }, index) => id !== IDS[index])
  )
    conflict("the checkpoint roster is not portable");
  if (
    db.get(`SELECT sequence FROM ${COMMITS} WHERE sequence>? LIMIT 1`, [
      root.coveredHead,
    ])
  )
    conflict("commits follow the covered head");
  const pages = storedPages(db, PAGES);
  const image = recoverV3(
    db,
    seal,
    archivedCheck(db, { admit, failure: unavailable }),
  );
  const members = IDS.map((id) => {
    const body = pages.get(id);
    if (body === undefined) throw unavailable();
    return { id, bytes: Buffer.byteLength(body), hash: digestBytes(body) };
  });
  if (typeof root.publicDigest !== "string") throw unavailable();
  const unsigned = {
    format: "forge-cloud-portable/4",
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
    },
    admit,
    () => pages,
  );
  const manifest = signManifest(seal, unsigned);
  const exported = {
    manifest,
    pin: digestBytes(canonicalJson(manifest)),
    pages: IDS.map((id) => ({ id, body: pages.get(id)! })),
  };
  if (Buffer.byteLength(canonicalJson(exported)) >= EXPORT_BYTES)
    throw unavailable();
  return exported;
}
