import { createHash } from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { digestProjection, inventory, pack } from "./v3-checkpoint.ts";
import {
  encodePortable,
  portableBytes,
  readPortableObject,
} from "./v3-restore.ts";
import { signManifest, type Seal } from "./v3-seal.ts";
import {
  activationBucketUsage,
  activationWriteBytes,
  BUCKET_FILL_BYTES,
  bucketAdmissionBytes,
  bucketUsageOf,
  COLLECTIONS,
  DIRECTORY_PAGES,
  directoryAdmissionBytes,
  fail,
  MINIMUM_SNAPSHOT_BUCKETS,
  PAGE_BYTES,
  recoverPortableTranscript,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  transcriptAdmissionBytes,
  unavailable,
} from "./v3-store.ts";

export const V3_IMPORT_FORMAT = "forge-v3-import/1";

export interface V3ImportLeftBehind {
  readonly report: {
    readonly format: string;
    readonly source: unknown;
    readonly records: readonly {
      readonly namespace: string;
      readonly shape: string;
      readonly count: number;
      readonly reason?: string;
    }[];
    readonly liveLeases: number;
  };
  readonly sha256: string;
}

export interface V3ImportBundle {
  readonly format: typeof V3_IMPORT_FORMAT;
  readonly source: {
    readonly sha256: string;
    readonly eventHighWaterMark: number;
    readonly records: number;
    readonly at: string;
  };
  readonly prefix: string;
  readonly pages: readonly string[];
  readonly pageSha256: readonly string[];
  readonly counts: {
    readonly issues: number;
    readonly placeholders: number;
    readonly comments: number;
    readonly links: number;
    readonly closes: number;
    readonly frames: number;
  };
  readonly leftBehind: V3ImportLeftBehind;
  readonly bundleSha256: string;
}

const OPERATIONS = new Set([
  "issue.create",
  "issue.comment",
  "issue.link",
  "issue.close",
  "fixture.delete",
]);

export const V3_IMPORT_TOTALS = [
  ["transcriptPages", TRANSCRIPT_PAGES],
  ["transcriptBytes", transcriptAdmissionBytes()],
  ["snapshotBytes", bucketAdmissionBytes()],
  ["directoryBytes", directoryAdmissionBytes(DIRECTORY_PAGES)],
] as const;

export const refuseAdmit: AdmitLeaseRequest = () => {
  throw unavailable();
};

function invalid(): never {
  throw new ForgeFailure({
    code: "INPUT_INVALID",
    message: "Invalid unsigned v3 import bundle",
    retry: "never",
  });
}

const hex = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

export function v3ImportBundleSha256(
  bundle: Omit<V3ImportBundle, "bundleSha256">,
): string {
  return hex(canonicalJson(bundle));
}

function checkBundle(bundle: V3ImportBundle): void {
  if (!isObject(bundle)) invalid();
  const keys = Object.keys(bundle).sort().join();
  const expectedKeys = [
    "bundleSha256",
    "counts",
    "format",
    "leftBehind",
    "pages",
    "pageSha256",
    "prefix",
    "source",
  ]
    .sort()
    .join();
  if (keys !== expectedKeys) invalid();
  const { bundleSha256, ...unsigned } = bundle;
  if (
    bundle.format !== V3_IMPORT_FORMAT ||
    typeof bundleSha256 !== "string" ||
    bundleSha256 !== v3ImportBundleSha256(unsigned) ||
    typeof bundle.prefix !== "string" ||
    bundle.prefix.length === 0 ||
    !isObject(bundle.source) ||
    !/^[a-f0-9]{64}$/.test(String(bundle.source.sha256)) ||
    !Array.isArray(bundle.pages) ||
    bundle.pages.length === 0 ||
    bundle.pages.length > ROSTER_PAGES ||
    !Array.isArray(bundle.pageSha256) ||
    bundle.pageSha256.length !== bundle.pages.length ||
    !isObject(bundle.counts) ||
    !isObject(bundle.leftBehind) ||
    !isObject(bundle.leftBehind.report)
  )
    invalid();
  if (bundle.leftBehind.report.liveLeases !== 0) invalid();
  if (hex(canonicalJson(bundle.leftBehind.report)) !== bundle.leftBehind.sha256)
    invalid();
  let frames = 0;
  for (const [index, page] of bundle.pages.entries()) {
    if (
      typeof page !== "string" ||
      Buffer.byteLength(page) > PAGE_BYTES ||
      digestBytes(page).slice("sha256:".length) !== bundle.pageSha256[index]
    )
      invalid();
    let parsed: unknown;
    try {
      parsed = JSON.parse(page);
    } catch {
      invalid();
    }
    if (!Array.isArray(parsed) || canonicalJson(parsed) !== page) invalid();
    for (const frame of parsed) {
      frames++;
      if (
        !isObject(frame) ||
        frame.format !== "forge-cloud-commit/3" ||
        frame.sequence !== frames ||
        typeof frame.operation !== "string" ||
        !OPERATIONS.has(frame.operation) ||
        "lease" in frame ||
        "witness" in frame
      )
        invalid();
    }
  }
  if (bundle.counts.frames !== frames) invalid();
}

export function importV3(
  db: SqlDatabase,
  seal: Seal,
  bundle: V3ImportBundle,
  acknowledgeLeftBehind?: string,
) {
  checkBundle(bundle);
  if (
    (bundle.leftBehind.report.records.length > 0 &&
      acknowledgeLeftBehind !== bundle.leftBehind.sha256) ||
    (bundle.leftBehind.report.records.length === 0 &&
      acknowledgeLeftBehind !== undefined &&
      acknowledgeLeftBehind !== bundle.leftBehind.sha256)
  )
    invalid();
  const image = recoverPortableTranscript(db, bundle.pages, refuseAdmit);
  if (image.entries.lease.size > 0 || image.entries.witness.size > 0) invalid();
  return sealImport(seal, bundle, image, v3ImportFit(db, image, bundle));
}

type Image = ReturnType<typeof recoverPortableTranscript>;

function cacheValuesInTranscriptOrder(
  image: Image,
  pages: readonly string[],
): void {
  const stored = COLLECTIONS.flatMap((collection) =>
    [...image.entries[collection]].flatMap(([key, slot]) =>
      "sequence" in slot && slot.sequence !== undefined
        ? [{ collection, key, sequence: slot.sequence }]
        : [],
    ),
  ).sort((a, b) => a.sequence - b.sequence);
  image.valueCacheMaxBytes = Infinity;
  for (const { collection, key, sequence } of stored) {
    try {
      image.load(collection, key);
    } catch (error) {
      if (
        !(error instanceof ForgeFailure) ||
        error.error.code !== "UNAVAILABLE"
      )
        throw error;
      const slot = image.entries[collection].get(key);
      const page =
        slot && "transcriptPage" in slot && slot.transcriptPage !== undefined
          ? pages[slot.transcriptPage]
          : undefined;
      if (page === undefined) throw error;
      const frames: unknown = JSON.parse(page);
      if (!Array.isArray(frames)) throw error;
      const frame: unknown = frames.find(
        (item: unknown) => isObject(item) && item.sequence === sequence,
      );
      if (
        !isObject(frame) ||
        typeof frame.operation !== "string" ||
        !OPERATIONS.has(frame.operation)
      )
        throw error;
      throw fail(
        "UNAVAILABLE",
        `Cannot load import ${collection} for ${frame.operation}`,
      );
    }
  }
}

export function v3ImportFit(
  db: SqlDatabase,
  image: Image,
  bundle: Pick<V3ImportBundle, "pages">,
) {
  cacheValuesInTranscriptOrder(image, bundle.pages);
  const items = inventory(image, new Map());
  const transcriptBytes = bundle.pages.reduce(
    (total, page) => total + Buffer.byteLength(page),
    0,
  );
  const activation = activationWriteBytes(db, image, transcriptBytes);
  const measured = {
    transcriptPages: bundle.pages.length,
    transcriptBytes: transcriptBytes + activation.transcript,
    snapshotBytes: image.usage.snapshot + activation.snapshot,
    directoryBytes: image.usage.directory + activation.directory,
  };
  const admitted = V3_IMPORT_TOTALS.every(
    ([name, limit]) => measured[name] <= limit,
  );
  let chosen: ReturnType<typeof pack> | undefined;
  let bucketCount = 0;
  for (let buckets = 1; admitted && buckets <= DIRECTORY_PAGES; buckets *= 2) {
    if (2 * buckets + bundle.pages.length > ROSTER_PAGES) invalid();
    const admissionBuckets = Math.max(MINIMUM_SNAPSHOT_BUCKETS, buckets);
    const activatedBuckets = activationBucketUsage(
      db,
      image,
      bucketUsageOf(image, buckets),
    );
    const snapshotBytes = activatedBuckets.reduce(
      (total, bucket) => total + bucket.snapshot,
      0,
    );
    const directoryBytes = activatedBuckets.reduce(
      (total, bucket) => total + bucket.directory,
      0,
    );
    const usageFits =
      activatedBuckets.every(
        (bucket) =>
          bucket.snapshot <= PAGE_BYTES && bucket.directory <= PAGE_BYTES,
      ) &&
      snapshotBytes <=
        bucketAdmissionBytes(BUCKET_FILL_BYTES, admissionBuckets) &&
      directoryBytes <= directoryAdmissionBytes(admissionBuckets);
    if (!usageFits) continue;
    const packed = pack(items, buckets);
    if (
      [...packed.values()].every(
        (body) => Buffer.byteLength(body) <= PAGE_BYTES,
      )
    ) {
      chosen = packed;
      bucketCount = buckets;
      break;
    }
  }
  return { items, measured, admitted, chosen, bucketCount };
}

function signImport(
  seal: Seal,
  bundle: Pick<V3ImportBundle, "pages" | "source">,
  image: Image,
  { items, chosen, bucketCount }: ReturnType<typeof v3ImportFit>,
) {
  if (chosen === undefined)
    throw fail(
      "STORAGE_LIMIT_EXCEEDED",
      "The imported history is too large to activate",
    );
  const pages = new Map(chosen);
  bundle.pages.forEach((body, ordinal) =>
    pages.set(`transcript:${ordinal}`, body),
  );
  const members = [
    ...Array.from(
      { length: bucketCount },
      (_value, ordinal) => `directory:${ordinal}`,
    ),
    ...Array.from(
      { length: bucketCount },
      (_value, ordinal) => `snapshot:${ordinal}`,
    ),
    ...bundle.pages.map((_body, ordinal) => `transcript:${ordinal}`),
  ].map((id) => ({
    id,
    bytes: Buffer.byteLength(pages.get(id)!),
    hash: digestBytes(pages.get(id)!),
  }));
  const unsigned = {
    format: "forge-cloud-portable/5" as const,
    head: image.head,
    eventWatermark: image.eventWatermark,
    recordFloor: image.recordFloor,
    publicDigest: digestProjection(items),
    pages: members,
    source: `local-import:${bundle.source.sha256}`,
  };
  const manifest = signManifest(seal, unsigned);
  const pin = digestBytes(canonicalJson(manifest));
  const bodies = members.map(({ id }) => ({ id, body: pages.get(id)! }));
  return [manifest, bodies, pin] as const;
}

export const v3ImportFileBytes = (...input: Parameters<typeof signImport>) =>
  portableBytes(...signImport(...input));

function sealImport(
  seal: Seal,
  bundle: V3ImportBundle,
  image: Image,
  fit: ReturnType<typeof v3ImportFit>,
) {
  const signed = signImport(seal, bundle, image, fit);
  const bytes = encodePortable(...signed);
  const r2Key = `portable/5/${digestBytes(bytes).slice("sha256:".length)}`;
  const portable = readPortableObject(seal, r2Key, bytes);
  return {
    portable: bytes,
    r2Key,
    pin: signed[2],
    head: portable.manifest.head,
    recordFloor: portable.manifest.recordFloor,
    bucketCount: fit.bucketCount,
    publicDigest: portable.manifest.publicDigest,
  };
}
