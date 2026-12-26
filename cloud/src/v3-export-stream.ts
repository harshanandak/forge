import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { createExportPageReader, exportV3Stream } from "./v3-export.ts";
import { hasRetainedV3Restore, hasV3Restore } from "./v3-restore.ts";
import type { Seal } from "./v3-seal.ts";
import {
  COMMITS,
  readSealedRoot,
  unavailable,
  type PortableBackingPages,
} from "./v3-store.ts";

export const EXPORT_STREAM_CONTENT_TYPE = "application/x-ndjson";
export const EXPORT_STREAM_FORMAT = "forge-cloud-export-stream/1";

const encoder = new TextEncoder();
const line = (value: unknown) => encoder.encode(`${JSON.stringify(value)}\n`);
function fail(
  code: string,
  message: string,
  retry: "never" | "reconcile_first" = "never",
): never {
  throw new ForgeFailure({ code, message, retry });
}

function assertUnchanged(
  db: SqlDatabase,
  seal: Seal,
  rootHash: string,
  coveredHead: number,
): void {
  const { root } = readSealedRoot(db, seal);
  if (
    root.activationDigest !== undefined ||
    digestBytes(canonicalJson(root)) !== rootHash
  )
    fail("INPUT_CONFLICT", "Cloud v3 export root changed", "reconcile_first");
  if (hasV3Restore(db) && !hasRetainedV3Restore(db))
    fail(
      "INPUT_CONFLICT",
      "Cloud v3 restore started during export",
      "reconcile_first",
    );
  if (
    db.get(`SELECT sequence FROM ${COMMITS} WHERE sequence>? LIMIT 1`, [
      coveredHead,
    ])
  )
    fail(
      "INPUT_CONFLICT",
      "Cloud v3 commits followed the export head",
      "reconcile_first",
    );
}

export function createExportNdjsonStream(
  db: SqlDatabase,
  seal: Seal,
  source: string,
  admit: AdmitLeaseRequest,
  transcriptPages?: number,
  bucketFillBytes?: number,
  backing?: PortableBackingPages,
  projectIdentity?: string,
): ReadableStream<Uint8Array> {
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
  const coveredHead = readSealedRoot(db, seal).root.coveredHead;
  const pageCount = manifest.pages.length;
  let iterator: Iterator<{ id: string; body: string }> | undefined =
    pages[Symbol.iterator]();
  let stage: "manifest" | "pages" | "closed" = "manifest";
  let index = 0;
  const cleanup = (): void => {
    if (stage === "closed") return;
    stage = "closed";
    try {
      iterator?.return?.();
    } catch {
      void 0;
    }
    iterator = undefined;
  };
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (stage === "closed") return;
        try {
          if (stage === "manifest") {
            stage = "pages";
            controller.enqueue(
              line({
                type: "manifest",
                format: EXPORT_STREAM_FORMAT,
                pin,
                manifest,
                pageCount,
              }),
            );
            return;
          }
          assertUnchanged(db, seal, rootHash, coveredHead);
          const next = iterator?.next();
          if (next === undefined || stage !== "pages") return;
          if (!next.done) {
            controller.enqueue(
              line({
                type: "page",
                index: index++,
                id: next.value.id,
                body: next.value.body,
              }),
            );
            return;
          }
          assertUnchanged(db, seal, rootHash, coveredHead);
          controller.enqueue(line({ type: "done", pin, pageCount }));
          cleanup();
          controller.close();
        } catch (error) {
          cleanup();
          controller.error(error);
        }
      },
      cancel: cleanup,
    },
    { highWaterMark: 0 },
  );
}

export function exportV3SinglePage(
  db: SqlDatabase,
  seal: Seal,
  source: string,
  admit: AdmitLeaseRequest,
  pageIndex: number,
  expectedPin: string,
  transcriptPages?: number,
  bucketFillBytes?: number,
  backing?: PortableBackingPages,
) {
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0)
    fail("INPUT_INVALID", "index must be a non-negative integer");
  if (typeof expectedPin !== "string" || expectedPin === "")
    fail("INPUT_INVALID", "pin is required");
  const { manifest, pin, rootHash } = exportV3Stream(
    db,
    seal,
    source,
    admit,
    transcriptPages,
    bucketFillBytes,
    backing,
  );
  if (pin !== expectedPin)
    fail("INPUT_CONFLICT", "Cloud v3 export pin changed", "reconcile_first");
  const { root } = readSealedRoot(db, seal);
  assertUnchanged(db, seal, rootHash, root.coveredHead);
  const entry = root.pages[pageIndex];
  if (entry === undefined)
    fail("NOT_FOUND", "Export page index is out of range");
  const body = createExportPageReader(db, root, backing).read(entry.id);
  if (
    body === undefined ||
    Buffer.byteLength(body) !== entry.bytes ||
    digestBytes(body) !== entry.hash
  )
    throw unavailable();
  assertUnchanged(db, seal, rootHash, root.coveredHead);
  return {
    pin,
    index: pageIndex,
    id: entry.id,
    body,
    bytes: entry.bytes,
    hash: entry.hash,
    pageCount: manifest.pages.length,
  };
}
