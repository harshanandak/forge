import { ForgeFailure } from "../../src/contract/failure.ts";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { exportV3Stream } from "./v3-export.ts";
import type { PortablePage } from "./v3-restore.ts";
import { hasRetainedV3Restore, hasV3Restore } from "./v3-restore.ts";
import type { Seal } from "./v3-seal.ts";
import {
  COMMITS,
  readSealedRoot,
  type PortableBackingPages,
} from "./v3-store.ts";

export const EXPORT_STREAM_CONTENT_TYPE = "application/x-ndjson";
export const EXPORT_JSON_CONTENT_TYPE = "application/json; charset=utf-8";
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

function createPagedStream(
  pages: Iterable<PortablePage>,
  head: Uint8Array,
  encodePage: (index: number, page: PortablePage) => Uint8Array,
  tail: Uint8Array,
  check?: () => void,
): ReadableStream<Uint8Array> {
  let iterator: Iterator<PortablePage> | undefined = pages[Symbol.iterator]();
  let stage: "head" | "pages" | "closed" = "head";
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
          if (stage === "head") {
            stage = "pages";
            controller.enqueue(head);
            return;
          }
          check?.();
          const next = iterator?.next();
          if (next === undefined || stage !== "pages") return;
          if (!next.done) {
            controller.enqueue(encodePage(index++, next.value));
            return;
          }
          check?.();
          controller.enqueue(tail);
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

export function createExportJsonResponseStream(
  manifest: ReturnType<typeof exportV3Stream>["manifest"],
  pin: string,
  pages: Iterable<PortablePage>,
  r2Key?: string,
  check?: () => void,
): ReadableStream<Uint8Array> {
  const head = encoder.encode(
    `{"ok":true,"value":{"manifest":${JSON.stringify(manifest)},"pin":${JSON.stringify(pin)},"pages":[`,
  );
  const tail = encoder.encode(
    r2Key === undefined ? "]}}" : `],"r2Key":${JSON.stringify(r2Key)}}}`,
  );
  return createPagedStream(
    pages,
    head,
    (index, page) =>
      encoder.encode(
        `${index === 0 ? "" : ","}${JSON.stringify({ id: page.id, body: page.body })}`,
      ),
    tail,
    check,
  );
}

export function createExportJsonStream(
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
  return createExportJsonResponseStream(manifest, pin, pages, undefined, () =>
    assertUnchanged(db, seal, rootHash, coveredHead),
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
  return createPagedStream(
    pages,
    line({
      type: "manifest",
      format: EXPORT_STREAM_FORMAT,
      pin,
      manifest,
      pageCount,
    }),
    (index, page) =>
      line({
        type: "page",
        index,
        id: page.id,
        body: page.body,
      }),
    line({ type: "done", pin, pageCount }),
    () => assertUnchanged(db, seal, rootHash, coveredHead),
  );
}
