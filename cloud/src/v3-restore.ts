import { PORTABLE_MAX_BYTES } from "./portable-limits.ts";
import { invalidStream, restoreStreams } from "./stream-backup.ts";
import { stampFormat } from "./format-guard.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import {
  parseRestoreJson,
  withinRestoreBudget,
} from "../../src/core/state/restore-json.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { openBody, PLAINTEXT_BODY_BYTES, sealBody } from "./v3-rows.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { storageFailure } from "./storage-failure.ts";
import {
  PORTABLE_6,
  tombstoneDigestOf,
  verifyPortable6,
} from "./v3-portable.ts";
import { bindProjectIdentity } from "./v3-project-identity.ts";
import { TABLE_PROBE } from "./store.ts";
import { isDigest, isNat } from "./v3-authority.ts";
import {
  archivedCheck,
  digestImageProjection,
  PAGE_BYTES,
  reconcileImage,
  streamingRoster,
} from "./v3-checkpoint.ts";
import {
  authenticateManifest,
  isVerifiedManifest,
  signRestoreGroup,
  verifyRestoreGroup,
  type Manifest,
  type Seal,
  type VerifiedManifest,
} from "./v3-seal.ts";
import {
  activateV3,
  fail,
  hasPriorV3RestoreState,
  hasV3Root,
  inheritV3Work,
  MANIFEST_BYTES,
  PAGES,
  readV3Root,
  DIRECTORY_PAGES,
  ROSTER_PAGES,
  TRANSCRIPT_PAGES,
  transcriptAdmissionBytes,
  bucketAdmissionBytes,
  directoryAdmissionBytes,
  MINIMUM_SNAPSHOT_BUCKETS,
  BUCKET_FILL_BYTES,
  recoverPortableTranscript,
  recoverV3,
  rejectOldCommits,
  releaseV3ImageMemory,
  readPortableBacking,
  type PortableBackingPages,
} from "./v3-store.ts";

const STAGE = "cloud_v3_restore";
const MIN_MEMBERS = 3;
export { PORTABLE_MAX_BYTES };

function check(value: unknown, code = "RESTORE_INVALID_ROW"): asserts value {
  if (!value)
    throw fail(code, "Cloud v3 portable restore could not be verified");
}

const refused = () =>
  fail(
    "RESTORE_INVALID_ROW",
    "Cloud v3 portable restore could not be verified",
  );

const MAX_PAGE_ENVELOPE_BYTES = MANIFEST_BYTES + 2 * PAGE_BYTES + 4096;
const MAX_PAGE_ENVELOPE_VALUES = 5_000 + 8 * ROSTER_PAGES;

function withinPageEnvelopeBudget(text: string): boolean {
  if (Buffer.byteLength(text) > MAX_PAGE_ENVELOPE_BYTES) return false;
  let depth = 0;
  let values = 0;
  let literal = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    const word =
      ch > 0x20 &&
      ch !== 0x22 &&
      ch !== 0x2c &&
      ch !== 0x3a &&
      ch !== 0x5b &&
      ch !== 0x5d &&
      ch !== 0x7b &&
      ch !== 0x7d;
    if (word && !literal) values += 1;
    literal = word;
    if (values > MAX_PAGE_ENVELOPE_VALUES) return false;
    if (ch === 0x22) {
      for (i = i + 1; i < text.length && text.charCodeAt(i) !== 0x22; i += 1)
        if (text.charCodeAt(i) === 0x5c) i += 1;
      values += 1;
    } else if (ch === 0x7b || ch === 0x5b) {
      depth += 1;
      values += 1;
      if (depth > 32) return false;
    } else if (ch === 0x7d || ch === 0x5d) depth -= 1;
  }
  return depth === 0 && values <= MAX_PAGE_ENVELOPE_VALUES;
}

function decode(text: unknown, allowManifest = false): unknown {
  check(typeof text === "string");
  if (withinRestoreBudget(text)) return parse(text);
  check(withinPageEnvelopeBudget(text));
  const value = parse(text);
  check(
    isObject(value) &&
      (allowManifest
        ? Array.isArray(value.pages)
        : value.page === 0 && isObject(value.manifest)),
  );
  return value;
}

function parse(text: string): unknown {
  try {
    return parseRestoreJson(text);
  } catch {
    check(false);
  }
}

function manifestOf(seal: Seal, value: unknown, pin: unknown) {
  check(isObject(value));
  if (value.format === PORTABLE_6) return verifyPortable6(value, pin);
  const { format, head, eventWatermark, recordFloor, publicDigest, pages } =
    value;
  check(
    Object.keys(value).length === 8 &&
      (format === "forge-cloud-portable/4" ||
        format === "forge-cloud-portable/5") &&
      [head, eventWatermark, recordFloor].every(isNat) &&
      isDigest(publicDigest) &&
      typeof value.source === "string" &&
      value.source !== "" &&
      typeof value.mac === "string" &&
      Array.isArray(pages) &&
      pages.length >= MIN_MEMBERS &&
      pages.length <= ROSTER_PAGES &&
      (format !== "forge-cloud-portable/4" || pages.length === MIN_MEMBERS),
  );
  pages.forEach((member: unknown) =>
    check(
      isObject(member) &&
        Object.keys(member).length === 3 &&
        typeof member.id === "string" &&
        /^(directory|snapshot|transcript|stream):(0|[1-9][0-9]*)$/.test(
          member.id,
        ) &&
        isNat(member.bytes) &&
        member.bytes <= PAGE_BYTES &&
        isDigest(member.hash),
    ),
  );
  check(format !== "forge-cloud-portable/4" || pages.length === MIN_MEMBERS);
  const verified = authenticateManifest(
    seal,
    value as unknown as Manifest,
    pin,
  );
  check(verified);
  return verified;
}

const matches = (
  body: unknown,
  { bytes, hash }: { bytes: number; hash: string },
): body is string =>
  typeof body === "string" &&
  Buffer.byteLength(body) === bytes &&
  digestBytes(body) === hash;

export const hasV3Restore = (db: SqlDatabase) =>
  db.get(TABLE_PROBE, [STAGE]) !== undefined;

export const hasRetainedV3Restore = (db: SqlDatabase) => {
  if (!hasV3Restore(db)) return false;
  const rows = db.all(
    `SELECT id, verified FROM ${STAGE} ORDER BY id LIMIT ${ROSTER_PAGES + 1}`,
  ) as {
    id: string;
    verified: number;
  }[];
  const arrange = (kind: string) =>
    rows
      .filter(({ id }) => new RegExp(`^${kind}:[0-9]+$`).test(id))
      .sort((a, b) => Number(a.id.split(":")[1]) - Number(b.id.split(":")[1]));
  const directories = arrange("directory");
  const snapshots = arrange("snapshot");
  const transcripts = arrange("transcript");
  const contiguous = (kind: string, entries: typeof directories) =>
    entries.length > 0 &&
    entries.every((row, index) => row.id === `${kind}:${index}`);
  const streams = arrange("stream");
  const ordered = [...directories, ...snapshots, ...transcripts, ...streams];
  return (
    rows.length >= MIN_MEMBERS &&
    rows.length <= ROSTER_PAGES &&
    contiguous("directory", directories) &&
    contiguous("snapshot", snapshots) &&
    contiguous("transcript", transcripts) &&
    (!streams.length || contiguous("stream", streams)) &&
    directories.length <= DIRECTORY_PAGES &&
    (directories.length & (directories.length - 1)) === 0 &&
    directories.length === snapshots.length &&
    rows.length === ordered.length &&
    ordered.every(
      (row, index) => row.verified === Number(index === ordered.length - 1),
    )
  );
};

function watch(db: SqlDatabase) {
  const watched: SqlDatabase & { called: boolean } = {
    called: false,
    exec: (...args) => call(() => db.exec(...args)),
    run: (...args) => call(() => db.run(...args)),
    get: (...args) => call(() => db.get(...args)),
    all: (...args) => call(() => db.all(...args)),
    transaction: (body) => call(() => db.transaction(body)),
  };
  function call<T>(run: () => T) {
    watched.called = true;
    return run();
  }
  inheritV3Work(watched, db);
  return watched;
}

export interface PortableVerification {
  readonly head: number;
  readonly eventWatermark: number;
  readonly recordFloor: number;
  readonly publicDigest: string;
  readonly members: readonly { id: string; bytes: number; hash: string }[];
  readonly transcript: { id: string; bytes: number; hash: string };
  readonly transcripts?: readonly { id: string; bytes: number; hash: string }[];
  readonly tombstoneDigest?: string;
}

export interface PortablePageReader {
  count(): number;
  read(id: string): string | undefined;
}

function tablePageReader(db: SqlDatabase, table: string): PortablePageReader {
  let checkedCount = false;
  return {
    count() {
      const rows = db.all(
        `SELECT id, CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN ${PLAINTEXT_BODY_BYTES} END AS bytes FROM ${table} LIMIT ${ROSTER_PAGES + 1}`,
      );
      check(rows.length <= ROSTER_PAGES);
      for (const row of rows)
        check(typeof row.id === "string" && typeof row.bytes === "number");
      checkedCount = true;
      return rows.length;
    },
    read(id: string) {
      if (!checkedCount) this.count();
      const row = db.get(
        `SELECT id, CASE WHEN ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES} THEN body END AS body FROM ${table} WHERE id=?`,
        [id],
      );
      check(
        row?.id === id &&
          (typeof row.body === "string" || row.body instanceof Uint8Array),
      );
      return openBody(db, "page", id, row.body);
    },
  };
}

export function verifyV3Portable(
  db: SqlDatabase,
  seal: Seal,
  manifest: PortableVerification,
  admit: AdmitLeaseRequest,
  load: () => ReadonlyMap<string, string> | PortablePageReader,
  note?: (error: unknown) => void,
) {
  let sql: ReturnType<typeof watch> | undefined;
  let readerFailed = false;
  try {
    const loaded = load();
    const source: PortablePageReader =
      "read" in loaded
        ? loaded
        : {
            count: () => loaded.size,
            read: (id: string) => loaded.get(id),
          };
    const reader: PortablePageReader = {
      count: () => {
        try {
          return source.count();
        } catch (error) {
          readerFailed = true;
          throw error;
        }
      },
      read: (id: string) => {
        try {
          return source.read(id);
        } catch (error) {
          readerFailed = true;
          throw error;
        }
      },
    };
    sql = watch(db);
    const memberById = new Map<
      string,
      { id: string; bytes: number; hash: string }
    >();
    for (const member of manifest.members) {
      check(!memberById.has(member.id));
      memberById.set(member.id, member);
    }
    check(reader.count() === memberById.size);
    const verifiedMembers = new Set<string>();
    const transcriptMembers = manifest.transcripts ?? [manifest.transcript];
    const verifiedManifest = isVerifiedManifest(manifest);
    const transcripts: {
      id: string;
      ordinal: number;
      count: number;
      bytes: number;
      hash: string;
    }[] = [];
    const readPage = (id: string) => reader.read(id);
    const portableTranscripts = function* () {
      for (const member of transcriptMembers) {
        const listed = memberById.get(member.id);
        check(
          listed !== undefined &&
            listed.bytes === member.bytes &&
            listed.hash === member.hash,
        );
        const body = reader.read(member.id);
        if (!verifiedManifest) check(matches(body, member));
        verifiedMembers.add(member.id);
        yield body!;
      }
    };
    let minReader = manifest.members.some(({ id }) => id.startsWith("stream:"))
      ? 5
      : 2;
    const inspectTranscript = (_body: string, frames: readonly unknown[]) => {
      for (const frame of frames) {
        if (!isObject(frame)) continue;
        if (frame.operation === "issue.reopen")
          minReader = Math.max(4, minReader);
        if (frame.operation === "issue.dep") minReader = Math.max(3, minReader);
      }
      const member = transcriptMembers[transcripts.length]!;
      transcripts.push({
        id: member.id,
        ordinal: Number(member.id.slice("transcript:".length)),
        count: frames.length,
        bytes: member.bytes,
        hash: member.hash,
      });
    };
    const image = verifiedManifest
      ? recoverV3(sql, seal, {
          admit,
          manifest,
          portableTranscript: portableTranscripts(),
          loadPage: readPage,
          inspectTranscript,
        })
      : recoverPortableTranscript(
          sql,
          portableTranscripts(),
          admit,
          readPage,
          inspectTranscript,
        );
    const buckets = manifest.members.filter(({ id }) =>
      id.startsWith("directory:"),
    ).length;
    const stats = reconcileImage(
      image,
      buckets,
      (ordinal) => {
        const id = `snapshot:${ordinal}`;
        const body = reader.read(id);
        const member = memberById.get(id);
        check(member !== undefined && matches(body, member));
        verifiedMembers.add(id);
        return body;
      },
      (ordinal, entries) => {
        const id = `directory:${ordinal}`;
        const member = memberById.get(id);
        check(member !== undefined && matches(entries, member));
        check(reader.read(id) === entries);
        verifiedMembers.add(id);
      },
    );
    for (const member of manifest.members)
      if (!verifiedMembers.has(member.id))
        check(matches(reader.read(member.id), member));
    check(image.head === manifest.head);
    check(image.eventWatermark === manifest.eventWatermark);
    check(image.recordFloor === manifest.recordFloor);
    check(digestImageProjection(image) === manifest.publicDigest);
    check(
      manifest.tombstoneDigest === undefined ||
        tombstoneDigestOf(image) === manifest.tombstoneDigest,
    );
    return { stats, image, transcripts, minReader };
  } catch (error) {
    let out = error;
    if (
      (error instanceof ForgeFailure && error.error.code === "UNAVAILABLE") ||
      ((error instanceof TypeError || error instanceof RangeError) &&
        !storageFailure(error))
    )
      out = refused();
    if (!readerFailed && sql?.called === false && error instanceof ForgeFailure)
      note?.(out);
    throw out;
  }
}

function verify(
  db: SqlDatabase,
  seal: Seal,
  manifest: VerifiedManifest,
  admit: AdmitLeaseRequest,
  reader: PortablePageReader,
  note?: (error: unknown) => void,
) {
  return verifyV3Portable(db, seal, manifest, admit, () => reader, note);
}

export interface PortablePage {
  readonly id: string;
  readonly body: string;
}

export function* portablePieces(
  manifest: unknown,
  pages: Iterable<PortablePage>,
  pin: string,
): Generator<string> {
  yield `{"manifest":${canonicalJson(manifest)},"pages":[`;
  let index = 0;
  for (const { id, body } of pages) {
    yield `${index === 0 ? "" : ","}{"body":${JSON.stringify(body)},"id":${JSON.stringify(id)}}`;
    index++;
  }
  yield `],"pin":${JSON.stringify(pin)}}`;
}

export function portableBytes(
  manifest: unknown,
  pages: Iterable<PortablePage>,
  pin: string,
): number {
  let total = 0;
  for (const piece of portablePieces(manifest, pages, pin))
    total += Buffer.byteLength(piece);
  return total;
}

export function encodePortable(
  manifest: unknown,
  pages: Iterable<PortablePage>,
  pin: string,
): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (const piece of portablePieces(manifest, pages, pin)) {
    const chunk = encoder.encode(piece);
    chunks.push(chunk);
    total += chunk.length;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

export const OBJECT_KEY = /^portable\/(?:5|6\/[0-9a-f]{64})\/[0-9a-f]{64}$/;
const hexOf = (digest: string) => digest.slice("sha256:".length);
export const objectKeyOf = (seal: Seal, format: unknown, bytes: Uint8Array) =>
  format === PORTABLE_6
    ? `portable/6/${hexOf(digestValue(["forge/portable/6/r2", seal.scope]))}/${hexOf(digestBytes(bytes))}`
    : `portable/5/${hexOf(digestBytes(bytes))}`;

export function readPortableObject(
  seal: Seal,
  r2Key: string,
  bytes: Uint8Array,
  maxBytes = PORTABLE_MAX_BYTES,
): PortableBackingPages & {
  readonly streamReader?: PortablePageReader;
  readonly manifest: VerifiedManifest;
  readonly pin: string;
  readonly bytes: number;
} {
  check(OBJECT_KEY.test(r2Key));
  check(bytes.length <= maxBytes);
  check(digestBytes(bytes) === `sha256:${r2Key.slice(-64)}`);
  const bom =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const raw = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + bom,
    bytes.byteLength - bom,
  );
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  function decodeRange(start: number, end: number): string {
    try {
      return decoder.decode(raw.subarray(start, end));
    } catch {
      check(false);
    }
  }
  const prefix = '{"manifest":';
  const middle = ',"pages":[';
  const suffix = '],"pin":';
  const split = raw.lastIndexOf(middle);
  const end = raw.lastIndexOf(suffix);
  check(split > prefix.length && end > split);
  const manifestValue = parse(decodeRange(prefix.length, split));
  const pin = parse(decodeRange(end + suffix.length, raw.length - 1));
  check(typeof pin === "string");
  const manifest = manifestOf(seal, manifestValue, pin);
  check(
    isObject(manifestValue) &&
      r2Key === objectKeyOf(seal, manifestValue.format, bytes),
  );
  let offset = split + middle.length;
  check(
    decodeRange(0, offset) === prefix + canonicalJson(manifestValue) + middle,
  );
  check(decodeRange(end, raw.length) === suffix + JSON.stringify(pin) + "}");
  const ranges = new Map<string, [number, number]>();
  const pages = new Map<string, string>();
  const quote = 0x22;
  const backslash = 0x5c;
  const scratch = new Uint8Array(
    manifest.members.reduce((max, member) => Math.max(max, member.bytes), 0),
  );
  for (const member of manifest.members) {
    const opening = pages.size === 0 ? '{"body":"' : ',{"body":"';
    const start = offset + opening.length;
    check(decodeRange(offset, start) === opening);
    const marker = raw.indexOf('","id":', start);
    check(marker >= start && marker < end);
    const closing = '","id":' + JSON.stringify(member.id) + "}";
    offset = marker + closing.length;
    check(offset <= end && decodeRange(marker, offset) === closing);
    let count = 0;
    let escaped = false;
    for (let at = start; at < marker; at++) {
      let byte = raw[at]!;
      check(byte >= 0x20 && byte !== quote);
      if (byte === backslash) {
        at++;
        check(at < marker);
        byte = raw[at]!;
        if (byte !== quote && byte !== backslash) {
          escaped = true;
          break;
        }
      }
      scratch[count++] = byte;
    }
    let body: unknown;
    if (escaped) {
      const token = decodeRange(start - 1, marker + 1);
      body = parse(token);
      check(JSON.stringify(body) === token);
    } else {
      check(count === member.bytes);
      try {
        body = decoder.decode(scratch.subarray(0, count));
      } catch {
        check(false);
      }
    }
    check(matches(body, member));
    if (member.id.startsWith("stream:"))
      ranges.set(member.id, [start - 1, marker + 1]);
    else pages.set(member.id, body);
  }
  check(offset === end);
  check(pages.size + ranges.size === manifest.members.length);
  return {
    r2Key,
    manifestHash: pin,
    pages,
    ...(ranges.size
      ? {
          streamReader: {
            count: () => pages.size + ranges.size,
            read(id: string) {
              const range = ranges.get(id);
              return range
                ? (parse(decodeRange(...range)) as string)
                : pages.get(id);
            },
          },
        }
      : {}),
    pins: new Map(
      manifest.members
        .filter(({ id }) => pages.has(id))
        .map(({ id, hash }) => [id, hash]),
    ),
    manifest,
    pin,
    bytes: bytes.length,
  };
}

export function restoreV3Object(
  db: SqlDatabase,
  seal: Seal,
  portable: ReturnType<typeof readPortableObject>,
  admit: AdmitLeaseRequest,
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
  project = seal.scope,
  storage: "local" | "portable" = "portable",
) {
  const existing = readPortableBacking(db);
  if (
    hasV3Root(db) &&
    readV3Root(db, seal).activationDigest !== undefined &&
    existing?.r2Key === portable.r2Key &&
    existing.manifestHash === portable.manifestHash
  )
    return { page: 0, verified: true };
  return db.transaction(() => {
    rejectOldCommits(db);
    check(!hasV3Restore(db), "RESTORE_TARGET_NOT_EMPTY");
    check(!hasPriorV3RestoreState(db), "RESTORE_TARGET_NOT_EMPTY");
    const { stats, image, transcripts, minReader } = verifyV3Portable(
      db,
      seal,
      portable.manifest,
      admit,
      () => portable.streamReader ?? portable.pages,
    );
    restoreStreams(db, portable.manifest.members, (id) =>
      portable.streamReader?.read(id),
    );
    if (portable.manifest.transcripts.length > transcriptPages)
      throw fail(
        "STORAGE_LIMIT_EXCEEDED",
        "The restored history is too large to activate",
      );
    const projection = streamingRoster(
      stats,
      image.head,
      portable.manifest.members,
      transcripts,
      transcriptPages,
    );
    if (minReader > 2) stampFormat(db, minReader);
    if (portable.manifest.projectIdentity !== undefined)
      bindProjectIdentity(db, seal, project, portable.manifest.projectIdentity);
    const sql = watch(db);
    try {
      activateV3(
        sql,
        seal,
        image,
        projection,
        portable.pages,
        portable.manifest.publicDigest,
        true,
        storage === "local"
          ? undefined
          : {
              r2Key: portable.r2Key,
              manifestHash: portable.manifestHash,
              pins: portable.pins,
            },
      );
    } catch (error) {
      if (!sql.called && error instanceof ForgeFailure) throw error;
      throw error;
    }
    const backing = {
      r2Key: portable.r2Key,
      manifestHash: portable.manifestHash,
      pages: portable.pages,
      pins: portable.pins,
    };
    releaseV3ImageMemory(image);
    const { usage } = recoverV3(
      db,
      seal,
      archivedCheck(db, {
        admit,
        failure: refused,
        ...(storage === "local" ? {} : { backing }),
        transcriptPages,
        bucketFillBytes,
      }),
    );
    if (
      usage.transcript > transcriptAdmissionBytes(transcriptPages) ||
      usage.snapshot >
        bucketAdmissionBytes(
          bucketFillBytes,
          Math.max(
            MINIMUM_SNAPSHOT_BUCKETS,
            portable.manifest.members.filter(({ id }) =>
              id.startsWith("directory:"),
            ).length,
          ),
        ) ||
      usage.directory >
        directoryAdmissionBytes(
          Math.max(
            MINIMUM_SNAPSHOT_BUCKETS,
            portable.manifest.members.filter(({ id }) =>
              id.startsWith("directory:"),
            ).length,
          ),
        )
    )
      throw fail(
        "STORAGE_LIMIT_EXCEEDED",
        "The restored history is too large to activate",
      );
    return { page: 0, verified: true };
  });
}

const GROUP_SIZE = 64;
const GROUP_PURPOSE = "forge/v3/restore-group/1";
const GROUP_BYTES = 32 * 1024;
const isGroupAnchor = (page: number) =>
  page === 1 || (page > 0 && page % GROUP_SIZE === 0);

function sealRestoreGroup(
  seal: Seal,
  project: string,
  pin: unknown,
  page: number,
  manifest: VerifiedManifest,
) {
  check(typeof pin === "string");
  const group = Math.floor(page / GROUP_SIZE);
  const start = group ? group * GROUP_SIZE : 1;
  const payload = {
    purpose: GROUP_PURPOSE,
    project,
    pin,
    group,
    total: manifest.members.length,
    members: manifest.members
      .slice(start, (group + 1) * GROUP_SIZE)
      .map(({ id, bytes, hash }, i) => ({ page: start + i, id, bytes, hash })),
  };
  return canonicalJson({
    ...payload,
    mac: signRestoreGroup(seal, canonicalJson(payload)),
  });
}

function fastRestoreMember(
  db: SqlDatabase,
  seal: Seal,
  project: string,
  page: number,
  id: string,
  pin: string | null,
) {
  const idMatch = /^(directory|snapshot|transcript):(0|[1-9][0-9]*)$/.exec(id);
  check(idMatch !== null && page < ROSTER_PAGES);
  const [kind, ord] = [idMatch[1], Number(idMatch[2])];
  let b = kind === "snapshot" ? page - ord : 0;
  if (kind === "directory" && ord === page && page < DIRECTORY_PAGES)
    b = DIRECTORY_PAGES;
  if (kind === "transcript" && (page - ord) % 2 === 0) b = (page - ord) / 2;
  check(b >= 1 && b <= DIRECTORY_PAGES && (b & (b - 1)) === 0);
  check(kind !== "snapshot" || ord < b);
  const group = Math.floor(page / GROUP_SIZE);
  const start = group ? group * GROUP_SIZE : 1;
  const at = (i: number) =>
    i < b
      ? `directory:${i}`
      : i < 2 * b
        ? `snapshot:${i - b}`
        : `transcript:${i - 2 * b}`;
  const [prevId, anchorId] = [at(page - 1), at(start)];
  const rows = db.all(
    `SELECT id, CASE WHEN id=? THEN manifest END AS manifest, CASE WHEN id='directory:0' THEN pin END AS pin FROM ${STAGE} WHERE id IN (?, ?, ?, 'directory:0')`,
    [anchorId, id, prevId, anchorId],
  );
  const byId = (k: string) => rows.find((r) => r.id === k);
  if (byId(id) !== undefined) return undefined;
  const stagePin = byId("directory:0")?.pin;
  const anchor = byId(anchorId);
  check(
    typeof stagePin === "string" &&
      byId(prevId) !== undefined &&
      anchor !== undefined &&
      (pin === null || pin === stagePin),
  );
  const raw = anchor.manifest;
  if (raw === null) return undefined;
  check(
    typeof raw === "string" &&
      Buffer.byteLength(raw) <= GROUP_BYTES &&
      withinRestoreBudget(raw),
  );
  const value = parse(raw);
  check(isObject(value) && Object.keys(value).length === 7);
  const { mac, ...payload } = value;
  const { total, members } = payload;
  check(
    typeof mac === "string" &&
      payload.purpose === GROUP_PURPOSE &&
      payload.project === project &&
      payload.pin === stagePin &&
      payload.group === group &&
      isNat(total) &&
      total >= MIN_MEMBERS &&
      total <= ROSTER_PAGES &&
      Array.isArray(members) &&
      members.length > 0 &&
      members.length === Math.min(total, (group + 1) * GROUP_SIZE) - start &&
      verifyRestoreGroup(seal, canonicalJson(payload), mac),
  );
  if (page === total - 1) return undefined;
  const m: unknown = members[page - start];
  check(
    page >= start &&
      page < total &&
      isObject(m) &&
      Object.keys(m).length === 4 &&
      m.page === page &&
      m.id === id &&
      isNat(m.bytes) &&
      m.bytes <= PAGE_BYTES &&
      isDigest(m.hash),
  );
  return { id: m.id, bytes: m.bytes, hash: m.hash };
}

export function restoreV3Page(
  db: SqlDatabase,
  seal: Seal,
  text: string,
  pin: string | null,
  legacy: boolean,
  admit: AdmitLeaseRequest,
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
  project = seal.scope,
) {
  const input = decode(text);
  check(isObject(input));
  const { page, id, body } = input;
  check(
    isNat(page) &&
      typeof id === "string" &&
      /^(directory|snapshot|transcript|stream):[0-9]+$/.test(id),
  );
  check(Object.keys(input).length === (page === 0 ? 4 : 3));
  const request = digestBytes(text);
  let eligible: unknown;
  const restore = () => {
    rejectOldCommits(db);
    const restored =
      hasV3Root(db) && readV3Root(db, seal).activationDigest !== undefined;
    check(
      !legacy && (restored || !hasPriorV3RestoreState(db)),
      "RESTORE_TARGET_NOT_EMPTY",
    );
    const table =
      restored && db.get(TABLE_PROBE, ["stream_home"])
        ? `(SELECT id,body FROM ${PAGES} UNION ALL SELECT id,body FROM ${STAGE} WHERE id LIKE 'stream:%')`
        : restored
          ? PAGES
          : STAGE;
    const hasStage = hasV3Restore(db);
    if (
      !id.startsWith("stream:") &&
      !restored &&
      hasStage &&
      page > 1 &&
      !isGroupAnchor(page)
    ) {
      const member = fastRestoreMember(db, seal, project, page, id, pin);
      if (member !== undefined) {
        check(matches(body, member));
        db.run(`INSERT INTO ${STAGE} VALUES (?, ?, ?, ?, ?, ?)`, [
          id,
          sealBody(db, "page", id, body),
          request,
          null,
          pin,
          0,
        ]);
        return { page, verified: false };
      }
    }
    const staged = hasStage
      ? db.all(`SELECT id, request, manifest, pin, verified FROM ${STAGE}`)
      : [];
    const first = staged.find((row) => row.id === "directory:0");
    const manifest = first
      ? manifestOf(seal, decode(first.manifest, true), first.pin)
      : manifestOf(seal, input.manifest, pin);
    check(page === 0 || pin === null || pin === first?.pin);
    check(page < manifest.members.length && id === manifest.members[page]!.id);
    const prior = staged.find((row) => row.id === id);
    if (restored) check(staged.length === manifest.members.length);
    check(prior || (!restored && page === staged.length));
    if (id.startsWith("stream:") && !matches(body, manifest.members[page]!))
      throw (eligible = invalidStream());
    check(matches(body, manifest.members[page]!));
    const verified = page === manifest.members.length - 1;
    const finish = () => {
      if (verified) {
        if (manifest.projectIdentity !== undefined)
          bindProjectIdentity(db, seal, project, manifest.projectIdentity);
        const reader = tablePageReader(db, table);
        const { stats, image, transcripts, minReader } = verify(
          db,
          seal,
          manifest,
          admit,
          reader,
          restored ? undefined : (error) => (eligible = error),
        );
        if (!restored) {
          try {
            restoreStreams(db, manifest.members, (id) => reader.read(id));
          } catch (error) {
            if (
              error instanceof ForgeFailure &&
              error.error.code === "RESTORE_INVALID_ROW"
            )
              eligible = error;
            throw error;
          }
          if (minReader > 2) stampFormat(db, minReader);
          if (manifest.transcripts.length > transcriptPages)
            throw (eligible = fail(
              "STORAGE_LIMIT_EXCEEDED",
              "The restored history is too large to activate",
            ));
          const projection = streamingRoster(
            stats,
            image.head,
            manifest.members,
            transcripts,
            transcriptPages,
          );
          const sql = watch(db);
          const { publicDigest } = manifest;
          try {
            activateV3(
              sql,
              seal,
              image,
              projection,
              { stageTable: STAGE },
              publicDigest,
              true,
            );
          } catch (error) {
            const code = error instanceof ForgeFailure && error.error.code;
            if (!sql.called && code === "RESTORE_TOO_LARGE") eligible = error;
            throw error;
          }
          releaseV3ImageMemory(image);
          db.run(`UPDATE ${STAGE} SET body='' WHERE id NOT LIKE 'stream:%'`);
        }
        releaseV3ImageMemory(image);
      }
      if (restored || verified) {
        const { usage } = recoverV3(
          db,
          seal,
          archivedCheck(db, {
            admit,
            failure: refused,
            transcriptPages,
            bucketFillBytes,
          }),
        );
        if (
          !restored &&
          (usage.transcript > transcriptAdmissionBytes(transcriptPages) ||
            usage.snapshot >
              bucketAdmissionBytes(
                bucketFillBytes,
                Math.max(
                  MINIMUM_SNAPSHOT_BUCKETS,
                  manifest.members.filter(({ id }) =>
                    id.startsWith("directory:"),
                  ).length,
                ),
              ) ||
            usage.directory >
              directoryAdmissionBytes(
                Math.max(
                  MINIMUM_SNAPSHOT_BUCKETS,
                  manifest.members.filter(({ id }) =>
                    id.startsWith("directory:"),
                  ).length,
                ),
              ))
        )
          throw (eligible = fail(
            "STORAGE_LIMIT_EXCEEDED",
            "The restored history is too large to activate",
          ));
      }
    };
    if (prior) {
      check(prior.id === id && prior.request === request && prior.pin === pin);
      const saved = db.get(
        `SELECT body FROM ${table} WHERE id=? AND ${PLAINTEXT_BODY_BYTES}<=${PAGE_BYTES}`,
        [id],
      );
      const stored = saved?.body;
      check(
        (typeof stored === "string" || stored instanceof Uint8Array) &&
          openBody(db, "page", id, stored) === body &&
          prior.verified === Number(verified),
      );
      finish();
      return { page, verified: prior.verified === 1 };
    }
    if (page === 0)
      db.exec(
        `CREATE TABLE ${STAGE} (id TEXT PRIMARY KEY, body TEXT NOT NULL, request TEXT NOT NULL, manifest TEXT, pin TEXT, verified INTEGER NOT NULL) WITHOUT ROWID`,
      );
    const anchorRecord =
      !verified && isGroupAnchor(page) && page + 1 < manifest.members.length - 1
        ? sealRestoreGroup(seal, project, first?.pin, page, manifest)
        : null;
    db.run(`INSERT INTO ${STAGE} VALUES (?, ?, ?, ?, ?, ?)`, [
      id,
      sealBody(db, "page", id, body),
      request,
      page === 0 ? canonicalJson(input.manifest) : anchorRecord,
      pin,
      Number(verified),
    ]);
    finish();
    return { page, verified };
  };
  try {
    return db.transaction(restore);
  } catch (error) {
    if (eligible === undefined || error !== eligible) throw error;
    try {
      db.transaction(() => {
        if (!hasV3Root(db)) db.exec("DROP TABLE IF EXISTS " + STAGE);
      });
    } catch {
      throw error;
    }
    throw error;
  }
}
