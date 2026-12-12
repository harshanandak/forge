import { createHash } from "node:crypto";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  isObject,
  matchesCanonicalJson,
} from "../../src/core/config/pointer.ts";
import {
  parseRestoreJson,
  withinRestoreBudget,
} from "../../src/core/state/restore-json.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import type { AdmitLeaseRequest } from "./lease-command.ts";
import { storageFailure } from "./storage-failure.ts";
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
export const PORTABLE_MAX_BYTES = 256 * 1024 * 1024;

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
        /^(directory|snapshot|transcript):(0|[1-9][0-9]*)$/.test(member.id) &&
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
  const ordered = [...directories, ...snapshots, ...transcripts];
  return (
    rows.length >= MIN_MEMBERS &&
    rows.length <= ROSTER_PAGES &&
    contiguous("directory", directories) &&
    contiguous("snapshot", snapshots) &&
    contiguous("transcript", transcripts) &&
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
        `SELECT id, CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN length(CAST(body AS BLOB)) END AS bytes FROM ${table} LIMIT ${ROSTER_PAGES + 1}`,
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
        `SELECT id, CASE WHEN length(CAST(body AS BLOB))<=${PAGE_BYTES} THEN body END AS body FROM ${table} WHERE id=?`,
        [id],
      );
      check(row?.id === id && typeof row.body === "string");
      return row.body;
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
    const inspectTranscript = (_body: string, frames: readonly unknown[]) => {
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
        const body = reader.read(id);
        check(member !== undefined && matches(body, member));
        check(matchesCanonicalJson(entries, body!));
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
    return { stats, image, transcripts };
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

function jsonStringBytes(value: string): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) bytes += 2;
    else if (code < 0x20)
      bytes +=
        code === 0x08 ||
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0c ||
        code === 0x0d
          ? 2
          : 6;
    else if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
}

export function portableBytes(
  manifest: unknown,
  pages: Iterable<PortablePage>,
  pin: string,
): number {
  let total = Buffer.byteLength(
    `{"manifest":${canonicalJson(manifest)},"pages":[`,
  );
  let index = 0;
  for (const { id, body } of pages) {
    total +=
      (index === 0 ? 0 : 1) +
      '{"body":'.length +
      jsonStringBytes(body) +
      ',"id":'.length +
      jsonStringBytes(id) +
      "}".length;
    index += 1;
  }
  return total + Buffer.byteLength(`],"pin":${JSON.stringify(pin)}}`);
}

export function encodePortable(
  manifest: unknown,
  pages: Iterable<PortablePage>,
  pin: string,
): Uint8Array {
  const encoder = new TextEncoder();
  if (Array.isArray(pages)) {
    const bytes = new Uint8Array(portableBytes(manifest, pages, pin));
    let at = 0;
    for (const piece of portablePieces(manifest, pages, pin))
      at += encoder.encodeInto(piece, bytes.subarray(at)).written;
    return bytes;
  }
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

export const OBJECT_KEY = /^portable\/5\/[0-9a-f]{64}$/;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const scanCanonicalScratch = new Uint8Array(PAGE_BYTES);

function jsonStringEnd(bytes: Uint8Array, at: number): number | undefined {
  if (bytes[at] !== QUOTE) return undefined;
  for (let index = at + 1; index < bytes.length; index += 1) {
    const code = bytes[index]!;
    if (code === BACKSLASH) {
      index += 1;
      if (index >= bytes.length) return undefined;
    } else if (code === QUOTE) return index + 1;
  }
  return undefined;
}

function jsonValueEnd(bytes: Uint8Array, at: number): number | undefined {
  const first = bytes[at];
  if (first === QUOTE) return jsonStringEnd(bytes, at);
  if (first !== 0x7b && first !== 0x5b) return undefined;
  let depth = 0;
  let literal = false;
  let escaped = false;
  for (let index = at; index < bytes.length; index += 1) {
    const code = bytes[index]!;
    if (literal) {
      if (escaped) escaped = false;
      else if (code === BACKSLASH) escaped = true;
      else if (code === QUOTE) literal = false;
      continue;
    }
    if (code === QUOTE) literal = true;
    else if (code === 0x7b || code === 0x5b) depth += 1;
    else if (code === 0x7d || code === 0x5d) {
      depth -= 1;
      if (depth === 0) return index + 1;
      if (depth < 0) return undefined;
    }
  }
  return undefined;
}

function canonicalBytesText(
  bytes: Uint8Array,
  start: number,
  end: number,
): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(start, end),
    );
  } catch {
    check(false);
  }
}

function utf8Width(bytes: Uint8Array, at: number, end: number) {
  const first = bytes[at]!;
  const continuation = (index: number) =>
    index < end && bytes[index]! >= 0x80 && bytes[index]! <= 0xbf;
  if (first >= 0xc2 && first <= 0xdf)
    return continuation(at + 1) ? 2 : undefined;
  if (first >= 0xe0 && first <= 0xef) {
    if (!continuation(at + 1) || !continuation(at + 2)) return undefined;
    if (first === 0xe0 && bytes[at + 1]! < 0xa0) return undefined;
    if (first === 0xed && bytes[at + 1]! > 0x9f) return undefined;
    return 3;
  }
  if (first >= 0xf0 && first <= 0xf4) {
    if (!continuation(at + 1) || !continuation(at + 2) || !continuation(at + 3))
      return undefined;
    if (first === 0xf0 && bytes[at + 1]! < 0x90) return undefined;
    if (first === 0xf4 && bytes[at + 1]! > 0x8f) return undefined;
    return 4;
  }
  return undefined;
}

function canonicalHex(bytes: Uint8Array, at: number) {
  let value = 0;
  for (let index = at; index < at + 4; index += 1) {
    const code = bytes[index];
    if (code === undefined) return undefined;
    const digit =
      code >= 0x30 && code <= 0x39
        ? code - 0x30
        : code >= 0x61 && code <= 0x66
          ? code - 0x61 + 10
          : undefined;
    if (digit === undefined) return undefined;
    value = value * 16 + digit;
  }
  return value;
}

function scanCanonicalJsonString(
  bytes: Uint8Array,
  start: number,
  end: number,
): { bytes: number; digest: string } | undefined {
  if (bytes[start] !== QUOTE || bytes[end - 1] !== QUOTE) return undefined;
  const scratch = scanCanonicalScratch;
  const replacement = Uint8Array.of(0xef, 0xbf, 0xbd);
  let size = 0;
  let at = start + 1;
  let run = at;
  const flush = (until: number) => {
    const length = until - run;
    if (size + length > scratch.length) return false;
    if (length > 0) {
      scratch.set(bytes.subarray(run, until), size);
      size += length;
    }
    return true;
  };
  const simple = (code: number) =>
    code === 0x08 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d;
  while (at < end - 1) {
    const code = bytes[at]!;
    if (code === BACKSLASH) {
      if (!flush(at)) return undefined;
      const escaped = bytes[at + 1];
      let unit: number | undefined;
      let width = 2;
      if (escaped === QUOTE || escaped === BACKSLASH) unit = escaped;
      else if (escaped === 0x62) unit = 0x08;
      else if (escaped === 0x66) unit = 0x0c;
      else if (escaped === 0x6e) unit = 0x0a;
      else if (escaped === 0x72) unit = 0x0d;
      else if (escaped === 0x74) unit = 0x09;
      else if (escaped === 0x75) {
        unit = canonicalHex(bytes, at + 2);
        width = 6;
        if (unit === undefined) return undefined;
        if (unit < 0x20) {
          if (simple(unit)) return undefined;
        } else if (unit >= 0xd800 && unit <= 0xdbff) {
          const low =
            bytes[at + 6] === BACKSLASH && bytes[at + 7] === 0x75
              ? canonicalHex(bytes, at + 8)
              : undefined;
          if (low !== undefined && low >= 0xdc00 && low <= 0xdfff)
            return undefined;
        } else if (!(unit >= 0xdc00 && unit <= 0xdfff)) return undefined;
      } else return undefined;
      if (unit === undefined || at + width > end - 1) return undefined;
      if (unit < 0x20 || unit === QUOTE || unit === BACKSLASH) {
        if (size + 1 > scratch.length) return undefined;
        scratch[size] = unit;
        size += 1;
      } else {
        if (size + replacement.length > scratch.length) return undefined;
        scratch.set(replacement, size);
        size += replacement.length;
      }
      at += width;
      run = at;
      continue;
    }
    if (code === QUOTE || code < 0x20) return undefined;
    const width = code < 0x80 ? 1 : utf8Width(bytes, at, end - 1);
    if (width === undefined) return undefined;
    at += width;
  }
  if (!flush(end - 1)) return undefined;
  const hash = createHash("sha256").update(scratch.subarray(0, size));
  return { bytes: size, digest: `sha256:${hash.digest("hex")}` };
}

function readCanonicalString(
  bytes: Uint8Array,
  start: number,
  end: number,
): string {
  const raw = canonicalBytesText(bytes, start, end);
  const value = parse(raw);
  if (typeof value !== "string") check(false);
  if (JSON.stringify(value) !== raw) check(false);
  return value as string;
}

interface PortablePageLocation {
  readonly idStart: number;
  readonly idEnd: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

function expectLiteral(bytes: Uint8Array, literal: string, at: number): number {
  for (let index = 0; index < literal.length; index += 1)
    if (bytes[at + index] !== literal.charCodeAt(index)) check(false);
  return at + literal.length;
}

function portableLayout(bytes: Uint8Array) {
  let at = expectLiteral(bytes, '{"manifest":', 0);
  const manifestStart = at;
  const manifestEnd = jsonValueEnd(bytes, manifestStart);
  if (manifestEnd === undefined) check(false);
  at = expectLiteral(bytes, ',"pages":[', manifestEnd);
  const pageLocations: PortablePageLocation[] = [];
  if (bytes[at] === 0x5d) at += 1;
  else
    for (;;) {
      at = expectLiteral(bytes, '{"body":', at);
      const bodyStart = at;
      const bodyEnd = jsonStringEnd(bytes, bodyStart);
      if (bodyEnd === undefined) check(false);
      at = expectLiteral(bytes, ',"id":', bodyEnd);
      const idStart = at;
      const idEnd = jsonStringEnd(bytes, idStart);
      if (idEnd === undefined) check(false);
      at = expectLiteral(bytes, "}", idEnd);
      pageLocations.push({ idStart, idEnd, bodyStart, bodyEnd });
      if (bytes[at] === 0x2c) {
        at += 1;
        continue;
      }
      if (bytes[at] !== 0x5d) check(false);
      at += 1;
      break;
    }
  at = expectLiteral(bytes, ',"pin":', at);
  const pinStart = at;
  const pinEnd = jsonStringEnd(bytes, pinStart);
  if (pinEnd === undefined) check(false);
  at = expectLiteral(bytes, "}", pinEnd);
  if (at !== bytes.length) check(false);
  return {
    manifestStart,
    manifestEnd,
    pageLocations,
    pinStart,
    pinEnd,
  };
}

function lazyPortablePages(
  bytes: Uint8Array,
  entries: readonly (PortablePageLocation & { readonly id: string })[],
): ReadonlyMap<string, string> {
  const locations = new Map(
    entries.map(({ id, idStart: _idStart, idEnd: _idEnd, ...location }) => [
      id,
      location,
    ]),
  );
  let cached: { id: string; body: string } | undefined;
  const read = (id: string) => {
    const location = locations.get(id);
    if (location === undefined) return undefined;
    if (cached?.id === id) return cached.body;
    cached = {
      id,
      body: readCanonicalString(bytes, location.bodyStart, location.bodyEnd),
    };
    return cached.body;
  };
  const disposable = <T>(
    iterator: Generator<T, undefined, unknown>,
  ): MapIterator<T> =>
    Object.assign(iterator, {
      [Symbol.dispose]: () => undefined,
    }) as MapIterator<T>;
  function* keys(): Generator<string, undefined, unknown> {
    yield* locations.keys();
    return undefined;
  }
  function* values(): Generator<string, undefined, unknown> {
    for (const id of locations.keys()) yield read(id)!;
    return undefined;
  }
  function* iterateEntries(): Generator<[string, string], undefined, unknown> {
    for (const id of locations.keys()) yield [id, read(id)!];
    return undefined;
  }
  const map: ReadonlyMap<string, string> = {
    size: locations.size,
    get: read,
    has: (id) => locations.has(id),
    keys: () => disposable(keys()),
    values: () => disposable(values()),
    entries: () => disposable(iterateEntries()),
    forEach: (
      callback: (
        value: string,
        key: string,
        map: ReadonlyMap<string, string>,
      ) => void,
      thisArg?: unknown,
    ) => {
      for (const [key, value] of iterateEntries())
        callback.call(thisArg, value, key, map);
    },
    [Symbol.iterator]: () => disposable(iterateEntries()),
  };
  return map;
}

export function readPortableObject(
  seal: Seal,
  r2Key: string,
  bytes: Uint8Array,
  maxBytes = PORTABLE_MAX_BYTES,
): PortableBackingPages & {
  readonly manifest: VerifiedManifest;
  readonly pin: string;
  readonly bytes: number;
} {
  check(OBJECT_KEY.test(r2Key));
  check(bytes.length <= maxBytes);
  check(digestBytes(bytes) === `sha256:${r2Key.slice("portable/5/".length)}`);
  const layout = portableLayout(bytes);
  const manifestText = canonicalBytesText(
    bytes,
    layout.manifestStart,
    layout.manifestEnd,
  );
  const manifestValue = parse(manifestText);
  check(matchesCanonicalJson(manifestValue, manifestText));
  const pin = readCanonicalString(bytes, layout.pinStart, layout.pinEnd);
  const manifest = manifestOf(seal, manifestValue, pin);
  check(layout.pageLocations.length === manifest.members.length);
  const located: (PortablePageLocation & { readonly id: string })[] = [];
  const seen = new Set<string>();
  for (const [index, location] of layout.pageLocations.entries()) {
    const id = readCanonicalString(bytes, location.idStart, location.idEnd);
    const body = scanCanonicalJsonString(
      bytes,
      location.bodyStart,
      location.bodyEnd,
    );
    const member = manifest.members[index]!;
    check(
      id === member.id &&
        body !== undefined &&
        body.bytes === member.bytes &&
        body.digest === member.hash,
    );
    check(!seen.has(id));
    seen.add(id);
    located.push({ ...location, id });
  }
  const pages = lazyPortablePages(bytes, located);
  return {
    r2Key,
    manifestHash: pin,
    pages,
    pins: new Map(manifest.members.map(({ id, hash }) => [id, hash])),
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
    const { stats, image, transcripts } = verifyV3Portable(
      db,
      seal,
      portable.manifest,
      admit,
      () => portable.pages,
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
        {
          r2Key: portable.r2Key,
          manifestHash: portable.manifestHash,
          pins: portable.pins,
          validatedPages: true,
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
        backing,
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

export function restoreV3Page(
  db: SqlDatabase,
  seal: Seal,
  text: string,
  pin: string | null,
  legacy: boolean,
  admit: AdmitLeaseRequest,
  transcriptPages = TRANSCRIPT_PAGES,
  bucketFillBytes = BUCKET_FILL_BYTES,
) {
  const input = decode(text);
  check(isObject(input));
  const { page, id, body } = input;
  check(
    isNat(page) &&
      typeof id === "string" &&
      /^(directory|snapshot|transcript):[0-9]+$/.test(id),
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
    const table = restored ? PAGES : STAGE;
    const staged = hasV3Restore(db)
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
    check(matches(body, manifest.members[page]!));
    const verified = page === manifest.members.length - 1;
    const finish = () => {
      if (verified) {
        const reader = tablePageReader(db, table);
        const { stats, image, transcripts } = verify(
          db,
          seal,
          manifest,
          admit,
          reader,
          restored ? undefined : (error) => (eligible = error),
        );
        if (!restored) {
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
          db.run(`UPDATE ${STAGE} SET body=''`);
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
        `SELECT body FROM ${table} WHERE id=? AND length(CAST(body AS BLOB))<=${PAGE_BYTES}`,
        [id],
      );
      check(saved?.body === body && prior.verified === Number(verified));
      finish();
      return { page, verified: prior.verified === 1 };
    }
    if (page === 0)
      db.exec(
        `CREATE TABLE ${STAGE} (id TEXT PRIMARY KEY, body TEXT NOT NULL, request TEXT NOT NULL, manifest TEXT, pin TEXT, verified INTEGER NOT NULL) WITHOUT ROWID`,
      );
    db.run(`INSERT INTO ${STAGE} VALUES (?, ?, ?, ?, ?, ?)`, [
      id,
      body,
      request,
      page === 0 ? canonicalJson(input.manifest) : null,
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
