import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  isObject,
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
  digestProjection,
  inventory,
  PAGE_BYTES,
  reconcile,
  roster,
  storedPages,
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
  readPortableBacking,
  type PortableBackingPages,
} from "./v3-store.ts";

const STAGE = "cloud_v3_restore";
const MIN_MEMBERS = 3;

function check(value: unknown, code = "RESTORE_INVALID_ROW"): asserts value {
  if (!value)
    throw fail(code, "Cloud v3 portable restore could not be verified");
}

const refused = () =>
  fail(
    "RESTORE_INVALID_ROW",
    "Cloud v3 portable restore could not be verified",
  );

function decode(text: unknown): unknown {
  check(typeof text === "string" && withinRestoreBudget(text));
  return parse(text);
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

export function verifyV3Portable(
  db: SqlDatabase,
  seal: Seal,
  manifest: PortableVerification,
  admit: AdmitLeaseRequest,
  load: () => ReadonlyMap<string, string>,
  note?: (error: unknown) => void,
) {
  let sql: ReturnType<typeof watch> | undefined;
  try {
    const pages = load();
    sql = watch(db);
    check(pages.size === manifest.members.length);
    for (const member of manifest.members)
      check(matches(pages.get(member.id), member));
    const transcriptMembers = manifest.transcripts ?? [manifest.transcript];
    const portableTranscripts = transcriptMembers.map(({ id }) =>
      pages.get(id)!,
    );
    const image = isVerifiedManifest(manifest)
      ? recoverV3(sql, seal, {
          admit,
          manifest,
          portableTranscript: portableTranscripts,
        })
      : recoverPortableTranscript(sql, portableTranscripts, admit);
    const expected = inventory(image, new Map());
    reconcile(pages, expected);
    check(image.head === manifest.head);
    check(image.eventWatermark === manifest.eventWatermark);
    check(image.recordFloor === manifest.recordFloor);
    check(digestProjection(expected) === manifest.publicDigest);
    return { pages, expected, image };
  } catch (error) {
    let out = error;
    if (
      (error instanceof ForgeFailure && error.error.code === "UNAVAILABLE") ||
      ((error instanceof TypeError || error instanceof RangeError) &&
        !storageFailure(error))
    )
      out = refused();
    if (sql?.called === false && error instanceof ForgeFailure) note?.(out);
    throw out;
  }
}

function verify(
  db: SqlDatabase,
  seal: Seal,
  manifest: VerifiedManifest,
  admit: AdmitLeaseRequest,
  table: string,
  note?: (error: unknown) => void,
) {
  return verifyV3Portable(
    db,
    seal,
    manifest,
    admit,
    () => storedPages(db, table),
    note,
  );
}

export interface PortablePage {
  readonly id: string;
  readonly body: string;
}

export function* portablePieces(
  manifest: unknown,
  pages: readonly PortablePage[],
  pin: string,
): Generator<string> {
  yield `{"manifest":${canonicalJson(manifest)},"pages":[`;
  for (const [index, { id, body }] of pages.entries())
    yield `${index === 0 ? "" : ","}{"body":${JSON.stringify(body)},"id":${JSON.stringify(id)}}`;
  yield `],"pin":${JSON.stringify(pin)}}`;
}

export function portableBytes(
  manifest: unknown,
  pages: readonly PortablePage[],
  pin: string,
): number {
  let total = 0;
  for (const piece of portablePieces(manifest, pages, pin))
    total += Buffer.byteLength(piece);
  return total;
}

export function encodePortable(
  manifest: unknown,
  pages: readonly PortablePage[],
  pin: string,
): Uint8Array {
  const bytes = new Uint8Array(portableBytes(manifest, pages, pin));
  const encoder = new TextEncoder();
  let at = 0;
  for (const piece of portablePieces(manifest, pages, pin))
    at += encoder.encodeInto(piece, bytes.subarray(at)).written;
  return bytes;
}

export const OBJECT_KEY = /^portable\/5\/[0-9a-f]{64}$/;

export function readPortableObject(
  seal: Seal,
  r2Key: string,
  bytes: Uint8Array,
): PortableBackingPages & {
  readonly manifest: VerifiedManifest;
  readonly pin: string;
} {
  check(OBJECT_KEY.test(r2Key));
  check(bytes.length <= 2 * ROSTER_PAGES * PAGE_BYTES);
  check(digestBytes(bytes) === `sha256:${r2Key.slice("portable/5/".length)}`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    check(false);
  }
  const input = parse(text!);
  check(isObject(input) && Object.keys(input).length === 3);
  const { manifest: manifestValue, pin, pages: pageValues } = input;
  check(typeof pin === "string" && Array.isArray(pageValues));
  const manifest = manifestOf(seal, manifestValue, pin);
  check(pageValues.length === manifest.members.length);
  const pages = new Map<string, string>();
  const entries: PortablePage[] = [];
  for (const [index, value] of pageValues.entries()) {
    check(
      isObject(value) &&
        Object.keys(value).length === 2 &&
        typeof value.id === "string" &&
        typeof value.body === "string",
    );
    const member = manifest.members[index]!;
    check(value.id === member.id && matches(value.body, member));
    entries.push({ id: value.id, body: value.body });
    pages.set(value.id, value.body);
  }
  let offset = 0;
  for (const piece of portablePieces(manifestValue, entries, pin)) {
    check(text!.startsWith(piece, offset));
    offset += piece.length;
  }
  check(offset === text!.length);
  check(pages.size === manifest.members.length);
  return {
    r2Key,
    manifestHash: pin,
    pages,
    pins: new Map(manifest.members.map(({ id, hash }) => [id, hash])),
    manifest,
    pin,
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
    const { pages, expected, image } = verifyV3Portable(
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
    const projection = roster(
      pages,
      expected,
      image.head,
      undefined,
      transcriptPages,
    );
    const sql = watch(db);
    try {
      activateV3(
        sql,
        seal,
        image,
        projection,
        pages,
        portable.manifest.publicDigest,
        true,
        {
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
      ? manifestOf(seal, decode(first.manifest), first.pin)
      : manifestOf(seal, input.manifest, pin);
    check(page === 0 || pin === null || pin === first?.pin);
    check(page < manifest.members.length && id === manifest.members[page]!.id);
    const prior = staged.find((row) => row.id === id);
    if (restored) check(staged.length === manifest.members.length);
    check(prior || (!restored && page === staged.length));
    check(matches(body, manifest.members[page]!));
    const verified = page === manifest.members.length - 1;
    const finish = () => {
      let checked: ReadonlyMap<string, string> | undefined;
      if (verified) {
        const { pages, expected, image } = verify(
          db,
          seal,
          manifest,
          admit,
          table,
          restored ? undefined : (error) => (eligible = error),
        );
        checked = pages;
        if (!restored) {
          if (manifest.transcripts.length > transcriptPages)
            throw (eligible = fail(
              "STORAGE_LIMIT_EXCEEDED",
              "The restored history is too large to activate",
            ));
          const projection = roster(
            pages,
            expected,
            image.head,
            undefined,
            transcriptPages,
          );
          const sql = watch(db);
          const { publicDigest } = manifest;
          try {
            activateV3(sql, seal, image, projection, pages, publicDigest, true);
          } catch (error) {
            const code = error instanceof ForgeFailure && error.error.code;
            if (!sql.called && code === "RESTORE_TOO_LARGE") eligible = error;
            throw error;
          }
          db.run(`UPDATE ${STAGE} SET body=''`);
        }
      }
      if (restored || verified) {
        const { usage } = recoverV3(
          db,
          seal,
          archivedCheck(db, {
            admit,
            failure: refused,
            pages: checked,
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
