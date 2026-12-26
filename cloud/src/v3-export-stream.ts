import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { exportV3Stream } from "./v3-export.ts";
import { hasRetainedV3Restore, hasV3Restore } from "./v3-restore.ts";
import type { Seal } from "./v3-seal.ts";
import {
  COMMITS,
  readSealedRoot,
  type PortableBackingPages,
} from "./v3-store.ts";

export const EXPORT_STREAM_CONTENT_TYPE = "application/x-ndjson";
export const EXPORT_STREAM_FORMAT = "forge-cloud-export-stream/1";

export type ExportFrame =
  | {
      readonly type: "manifest";
      readonly format: typeof EXPORT_STREAM_FORMAT;
      readonly pin: string;
      readonly manifest: ReturnType<typeof exportV3Stream>["manifest"];
      readonly pageCount: number;
    }
  | {
      readonly type: "page";
      readonly index: number;
      readonly id: string;
      readonly body: string;
    }
  | { readonly type: "done"; readonly pin: string; readonly pageCount: number };

export function wantsExportStream(
  accept: string | undefined,
  search: string,
): boolean {
  if (new URLSearchParams(search).get("format") === "stream") return true;
  return (accept ?? "").split(",").some((entry) => {
    const [media, ...parameters] = entry
      .toLowerCase()
      .split(";")
      .map((part) => part.trim());
    if (media !== EXPORT_STREAM_CONTENT_TYPE) return false;
    const quality = parameters.find((parameter) => parameter.startsWith("q="));
    return quality === undefined || Number(quality.slice(2)) > 0;
  });
}

const encoder = new TextEncoder();
const line = (value: ExportFrame) =>
  encoder.encode(`${JSON.stringify(value)}\n`);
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
