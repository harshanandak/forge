import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { projectTemp } from "../support/project-temp.ts";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  canonicalJson,
  digestBytes,
  digestValue,
  isObject,
} from "../../src/core/config/pointer.ts";
import type { AdmitLeaseRequest } from "../../cloud/src/lease-command.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { archivedCheck } from "../../cloud/src/v3-checkpoint.ts";
import {
  readPortableObject,
  restoreV3Object,
  restoreV3Page,
} from "../../cloud/src/v3-restore.ts";
import {
  importV3,
  v3ImportFit,
  V3_IMPORT_FORMAT,
  v3ImportBundleSha256,
  type V3ImportBundle,
} from "../../cloud/src/v3-import.ts";
import { scanV3Records } from "../../cloud/src/v3-reads.ts";
import { verifyRecordFrame } from "../../cloud/src/v3-record-transitions.ts";
import { signManifest, type Seal } from "../../cloud/src/v3-seal.ts";
import {
  bucketAdmissionBytes,
  BUCKET_FILL_BYTES,
  MINIMUM_SNAPSHOT_BUCKETS,
  PAGE_BYTES,
  readV3Value,
  recoverPortableTranscript,
  recoverV3,
  unavailable,
  VALUE_CACHE_BYTES_MAX,
} from "../../cloud/src/v3-store.ts";
import {
  buildFrames,
  convertV3,
  type V3LocalProjection,
} from "../../tools/import-v3.ts";
import * as importSource from "../../tools/import-source.ts";
import { compareV3Import } from "../../tools/import-v3-compare.ts";
import * as f from "./local-import.fixture.ts";
import { guardFixture, newKey } from "./v3-project.fixture.ts";

setDefaultTimeout(120_000);

const refuseAdmit: AdmitLeaseRequest = () => {
  throw unavailable();
};

const refusalOf = async (run: Promise<unknown>): Promise<ForgeFailure> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof ForgeFailure) return error;
    throw error;
  }
  throw new Error("expected the operation to refuse");
};

const refusalCode = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  throw new Error("expected the operation to refuse");
};

interface SeedEdit {
  lease?: boolean;
  tamperLease?: boolean;
  hugeIssue?: boolean;
  unknownTable?: boolean;
  count?: number;
  titlePrefix?: string;
  forwardLinks?: boolean;
  prefix?: (n: number) => string | undefined;
}

function seed(edit: SeedEdit = {}) {
  const count = edit.count ?? 300;
  const directory = mkdtempSync(join(projectTemp(), "forge-v3-import-seed-"));
  const path = join(directory, "standalone.sqlite");
  const db = f.database(path);
  const state = f.owner(db);
  state.initialize();
  const iso = (n: number) => new Date(f.at + n * 1000).toISOString();
  db.transaction(() => {
    for (let n = 1; n <= count; n++) {
      if (n === 150 && count >= 150) continue;
      const closed = n % 50 === 0;
      const prefix = edit.prefix === undefined ? "forge" : edit.prefix(n);
      state.put(
        f.ns,
        `issue:work-${n}`,
        {
          id: `work-${n}`,
          ...(prefix === undefined ? {} : { prefix }),
          title: `${edit.titlePrefix ?? "Issue"} ${n}`,
          body: `Body ${n}`,
          kind: "task",
          status: closed ? "closed" : "open",
          labels: n % 10 === 0 ? ["seeded"] : [],
          dependsOn:
            edit.forwardLinks && n === 1
              ? ["work-2"]
              : n > 2 && n % 25 === 0
                ? [`work-${n - 1}`]
                : [],
          ...(edit.forwardLinks && n === 1
            ? { parent: "work-3" }
            : n % 25 === 0 && n > 1
              ? { parent: "work-1" }
              : {}),
          ...(n === count && closed ? { receipt: "receipt-300" } : {}),
          createdAt: iso(n),
        },
        f.actor,
        { expectRevision: 0 },
      );
    }
    state.put(
      f.ns,
      "allocation:issue:work-",
      {
        prefix: "issue:work-",
        number: count,
      },
      f.actor,
      { expectRevision: 0 },
    );
    state.put(
      f.ns,
      "comment:work-1:1",
      { id: "work-1", body: "first" },
      f.actor,
      {
        expectRevision: 0,
      },
    );
    state.put(
      f.ns,
      "comment:work-1:2",
      { id: "work-1", body: "second" },
      f.actor,
      {
        expectRevision: 0,
      },
    );
    state.put(
      f.ns,
      "link:work-1:1",
      { id: "work-1", relation: "see-also", url: "https://example.com/spec" },
      f.actor,
      { expectRevision: 0 },
    );
    state.put(
      f.ns,
      "landing:work-1:1",
      {
        id: "work-1",
        pr: 1,
        receipt: "landing-receipt",
        branch: "feature-x",
        worktree: "wt-x",
        generation: 1,
        head: "a".repeat(40),
        mergeCommit: "b".repeat(40),
        note: "landed",
      },
      f.actor,
      { expectRevision: 0 },
    );
    if (edit.lease || edit.tamperLease)
      state.acquire(f.ns, "issue:work-1", f.holder, 60_000, "live-claim");
    if (edit.tamperLease)
      db.run("UPDATE state_leases SET generation=generation+1");
    if (edit.hugeIssue)
      state.put(
        f.ns,
        "issue:work-100000000000000000000",
        {
          id: "work-100000000000000000000",
          prefix: "forge",
          title: "Huge",
          status: "open",
          labels: [],
          dependsOn: [],
          createdAt: iso(1),
        },
        f.actor,
        { expectRevision: 0 },
      );
    if (edit.unknownTable) db.exec("CREATE TABLE bogus_probe (id INTEGER)");
  });
  db.exec("PRAGMA journal_mode=DELETE");
  const manifestPath = join(directory, "source.json");
  const eventHighWaterMark = Number(
    db.get("SELECT COALESCE(MAX(sequence),0) AS n FROM state_events")!.n,
  );
  const records = Number(db.get("SELECT COUNT(*) AS n FROM state_records")!.n);
  f.cleanup();
  const manifest = {
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    eventHighWaterMark,
    records,
    at: new Date(f.at).toISOString(),
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return {
    directory,
    backup: path,
    manifest: manifestPath,
    cleanup: () =>
      rmSync(directory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      }),
  };
}

function outDir(label: string) {
  const directory = mkdtempSync(
    join(projectTemp(), `forge-v3-import-${label}-`),
  );
  rmSync(directory, { recursive: true, force: true });
  return directory;
}

async function bundleFor(s: ReturnType<typeof seed>, label: string) {
  const refusedOut = outDir(label);
  let sha: string;
  try {
    await convertV3({
      backup: s.backup,
      manifest: s.manifest,
      out: refusedOut,
    });
    throw new Error("expected the left-behind acknowledgement refusal");
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    expect(error.error.code).toBe("INPUT_INVALID");
    sha =
      (error.error.observed as { reason?: string } | undefined)?.reason ?? "";
  }
  expect(sha).toMatch(/^[a-f0-9]{64}$/);
  expect(existsSync(join(refusedOut, "left-behind.json"))).toBe(true);
  expect(existsSync(join(refusedOut, "bundle.json"))).toBe(false);
  const { bundle, summary } = await convertV3({
    backup: s.backup,
    manifest: s.manifest,
    out: refusedOut,
    acknowledgeLeftBehind: sha,
  });
  return { bundle, summary, sha, acceptedOut: refusedOut };
}

function restoredTarget(
  imported: ReturnType<typeof importV3>,
  key: string,
  prefix = "forge",
) {
  const source = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: prefix },
    { key },
  );
  const sourceDb = writableStore(source.storage);
  const portable = readPortableObject(
    source.seal(),
    imported.r2Key,
    imported.portable,
  );
  source.db.close();
  const target = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: prefix },
    { key },
  );
  const targetDb = writableStore(target.storage);
  return { source, sourceDb, target, targetDb, portable };
}

function signedImportManifest(
  seal: Seal,
  portable: ReturnType<typeof readPortableObject>,
  sourceSha256: string,
) {
  const unsigned = {
    format: "forge-cloud-portable/5" as const,
    head: portable.manifest.head,
    eventWatermark: portable.manifest.eventWatermark,
    recordFloor: portable.manifest.recordFloor,
    publicDigest: portable.manifest.publicDigest,
    pages: portable.manifest.members,
    source: `local-import:${sourceSha256}`,
  };
  const manifest = signManifest(seal, unsigned);
  expect(digestBytes(canonicalJson(manifest))).toBe(portable.pin);
  return manifest;
}

function restoreImportByPage(
  db: Parameters<typeof restoreV3Page>[0],
  seal: Seal,
  portable: ReturnType<typeof readPortableObject>,
  manifest: ReturnType<typeof signManifest>,
) {
  let last: { page: number; verified: boolean } | undefined;
  for (const [page, member] of portable.manifest.members.entries()) {
    const body = portable.pages.get(member.id);
    if (body === undefined) throw new Error(`missing page ${member.id}`);
    last = restoreV3Page(
      db,
      seal,
      JSON.stringify(
        page === 0
          ? { page, id: member.id, body, manifest }
          : { page, id: member.id, body },
      ),
      page === 0 ? portable.pin : null,
      false,
      refuseAdmit,
    );
  }
  return last;
}

function chunkImportFrames(frames: readonly Record<string, unknown>[]) {
  const pages: string[] = [];
  let current: Record<string, unknown>[] = [];
  for (const frame of frames) {
    const trial = [...current, frame];
    if (Buffer.byteLength(canonicalJson(trial)) > PAGE_BYTES) {
      if (current.length === 0) throw new Error("a frame exceeds the page cap");
      pages.push(canonicalJson(current));
      current = [frame];
    } else {
      current = trial;
    }
  }
  if (current.length > 0) pages.push(canonicalJson(current));
  return pages;
}

function bundleForFrames(
  frames: readonly Record<string, unknown>[],
  issues: number,
): V3ImportBundle {
  const source = {
    sha256: "1".repeat(64),
    eventHighWaterMark: frames.length,
    records: issues,
    at: "2026-01-01T00:00:00.000Z",
  };
  const report = {
    format: "forge-current-left-behind/1",
    source,
    records: [],
    liveLeases: 0,
  };
  const pages = chunkImportFrames(frames);
  const unsigned: Omit<V3ImportBundle, "bundleSha256"> = {
    format: V3_IMPORT_FORMAT,
    source,
    prefix: "forge",
    pages,
    pageSha256: pages.map((page) => digestBytes(page).slice("sha256:".length)),
    counts: {
      issues,
      placeholders: 0,
      comments: 0,
      links: 0,
      closes: 0,
      frames: frames.length,
    },
    leftBehind: {
      report,
      sha256: createHash("sha256").update(canonicalJson(report)).digest("hex"),
    },
  };
  return { ...unsigned, bundleSha256: v3ImportBundleSha256(unsigned) };
}

function admissionFrames(
  count: number,
  bodyBytes: number,
  lastBodyBytes = bodyBytes,
  links: Record<number, { dependsOn: string[]; parent?: string }> = {},
) {
  const at = new Date(f.at).toISOString();
  const source = {
    sha256: "1".repeat(64),
    eventHighWaterMark: 0,
    records: count,
    at,
  };
  const report = {
    format: "forge-current-left-behind/1",
    source,
    records: [],
    liveLeases: 0,
  };
  const projection: V3LocalProjection = {
    manifest: source,
    prefix: "forge",
    repaired: { records: 0, historicalUpdates: 0 },
    issues: Array.from({ length: count }, (_value, index) => {
      const number = index + 1;
      return {
        number,
        value: {
          id: `work-${number}`,
          prefix: "forge",
          title: `Admission ${number}`,
          body: "x".repeat(number === count ? lastBodyBytes : bodyBytes),
          kind: "task",
          status: "open",
          labels: [],
          ...(links[number] ?? { dependsOn: [] }),
          createdAt: at,
        },
        updatedAt: at,
        updatedBy: f.actor,
      };
    }),
    comments: [],
    links: [],
    issueFloor: count,
    commentFloors: new Map(),
    linkFloors: new Map(),
    leftBehind: {
      report,
      bytes: canonicalJson(report),
      sha256: createHash("sha256").update(canonicalJson(report)).digest("hex"),
    },
  };
  const { frames } = buildFrames(projection);
  for (let start = 0; start < count; start += 1000) {
    const events = Array.from(
      { length: Math.min(1000, count - start) },
      (_value, index) => ({ key: `r${start + index + 1}`, revision: 2 }),
    );
    frames.push({
      format: "forge-cloud-commit/3",
      operation: "fixture.delete",
      sequence: frames.length + 1,
      time: f.at + 1,
      events,
      changes: events.map(({ key, revision }) => ({
        key,
        value: { revision, deleted: true },
      })),
    });
  }
  return frames;
}

function bundleAtSnapshotBytes(
  db: Parameters<typeof recoverPortableTranscript>[0],
  targetBytes: number,
) {
  const measured = recoverPortableTranscript(
    db,
    bundleForFrames(admissionFrames(100, 1800), 100).pages,
    refuseAdmit,
  );
  const adjustment = targetBytes - measured.usage.snapshot;
  if (adjustment < 0)
    throw new Error("the admission fixture exceeds its target");
  const bundle = bundleForFrames(
    admissionFrames(100, 1800, 1800 + adjustment),
    100,
  );
  expect(
    recoverPortableTranscript(db, bundle.pages, refuseAdmit).usage.snapshot,
  ).toBe(targetBytes);
  return bundle;
}

function expectImportedPortableActivation(
  imported: ReturnType<typeof importV3>,
  key: string,
  sourceSha256: string,
) {
  const restored = restoredTarget(imported, key);
  using _targetDb = restored.target.db;
  const manifest = signedImportManifest(
    restored.target.seal(),
    restored.portable,
    sourceSha256,
  );
  expect(
    restoreImportByPage(
      restored.targetDb,
      restored.target.seal(),
      restored.portable,
      manifest,
    ),
  ).toEqual({
    page: restored.portable.manifest.members.length - 1,
    verified: true,
  });
}

const activationPageWorkingBytes = 261_944;

test("imports at the activation snapshot page boundary either refuse before export or restore and activate", () => {
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const db = writableStore(fold.storage);
  for (const targetBytes of [261_944, 262_044, 262_144]) {
    const bundle = bundleAtSnapshotBytes(db, targetBytes);
    let imported: ReturnType<typeof importV3> | undefined;
    try {
      imported = importV3(db, fold.seal(), bundle, bundle.leftBehind.sha256);
    } catch (error) {
      if (!(error instanceof ForgeFailure)) throw error;
      expect(error.error.code).toBe("STORAGE_LIMIT_EXCEEDED");
      expect(targetBytes).not.toBe(activationPageWorkingBytes);
    }
    if (imported !== undefined) {
      if (targetBytes === activationPageWorkingBytes)
        expect(imported.bucketCount).toBe(1);
      else expect(imported.bucketCount).toBeGreaterThan(1);
      expectImportedPortableActivation(imported, key, bundle.source.sha256);
    }
  }
});

test("an import whose page-fit bucket count is refused at restore uses an admissible count and activates page by page", () => {
  const bundle = bundleForFrames(admissionFrames(3000, 5300), 3000);
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const imported = importV3(
    writableStore(fold.storage),
    fold.seal(),
    bundle,
    bundle.leftBehind.sha256,
  );
  expect(imported.bucketCount).toBe(256);
  const { target, targetDb, portable } = restoredTarget(imported, key);
  using _targetDb = target.db;
  const manifest = signedImportManifest(
    target.seal(),
    portable,
    bundle.source.sha256,
  );
  expect(
    restoreImportByPage(targetDb, target.seal(), portable, manifest),
  ).toEqual({
    page: portable.manifest.members.length - 1,
    verified: true,
  });
});

test("an import whose snapshot is within the activation write of the minimum bucket cap chooses the next bucket count and activates page by page", () => {
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const db = writableStore(fold.storage);
  const cap = bucketAdmissionBytes(BUCKET_FILL_BYTES, MINIMUM_SNAPSHOT_BUCKETS);
  const target = cap - 66;
  const measured = recoverPortableTranscript(
    db,
    bundleForFrames(admissionFrames(698, 5300), 698).pages,
    refuseAdmit,
  );
  const bundle = bundleForFrames(
    admissionFrames(698, 5300, 5300 + (target - measured.usage.snapshot)),
    698,
  );
  expect(
    recoverPortableTranscript(db, bundle.pages, refuseAdmit).usage.snapshot,
  ).toBe(target);
  const imported = importV3(db, fold.seal(), bundle, bundle.leftBehind.sha256);
  expect(imported.bucketCount).toBe(64);
  const restored = restoredTarget(imported, key);
  using _targetDb = restored.target.db;
  const manifest = signedImportManifest(
    restored.target.seal(),
    restored.portable,
    bundle.source.sha256,
  );
  expect(
    restoreImportByPage(
      restored.targetDb,
      restored.target.seal(),
      restored.portable,
      manifest,
    ),
  ).toEqual({
    page: restored.portable.manifest.members.length - 1,
    verified: true,
  });
});

test("an import with more transcript pages than restore admits is refused by importV3", () => {
  const source = {
    sha256: "0".repeat(64),
    eventHighWaterMark: 0,
    records: 0,
    at: "2026-01-01T00:00:00.000Z",
  };
  const report = {
    format: "forge-current-left-behind/1",
    source,
    records: [],
    liveLeases: 0,
  };
  const pages = Array.from({ length: 577 }, () => "[]");
  const unsigned: Omit<V3ImportBundle, "bundleSha256"> = {
    format: V3_IMPORT_FORMAT,
    source,
    prefix: "forge",
    pages,
    pageSha256: pages.map((page) => digestBytes(page).slice("sha256:".length)),
    counts: {
      issues: 0,
      placeholders: 0,
      comments: 0,
      links: 0,
      closes: 0,
      frames: 0,
    },
    leftBehind: {
      report,
      sha256: createHash("sha256").update(canonicalJson(report)).digest("hex"),
    },
  };
  const bundle: V3ImportBundle = {
    ...unsigned,
    bundleSha256: v3ImportBundleSha256(unsigned),
  };
  const fold = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  using _foldDb = fold.db;
  expect(
    refusalCode(() =>
      importV3(writableStore(fold.storage), fold.seal(), bundle),
    ),
  ).toBe("STORAGE_LIMIT_EXCEEDED");
});

type RestoreRead = (
  collection: "record" | "comment" | "link",
  key: string,
) => unknown;

async function expectRoundTripParity(
  s: ReturnType<typeof seed>,
  bundle: V3ImportBundle,
  prefix: string,
  inspect?: (read: RestoreRead, revision: number) => void,
) {
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: prefix },
    { key },
  );
  using _foldDb = fold.db;
  const imported = importV3(
    writableStore(fold.storage),
    fold.seal(),
    bundle,
    bundle.leftBehind.sha256,
  );
  expect(imported.recordFloor).toBe(
    bundle.counts.issues + bundle.counts.placeholders,
  );
  expect(imported.bucketCount).toBeGreaterThanOrEqual(1);
  const { target, targetDb, portable } = restoredTarget(imported, key, prefix);
  using _targetDb = target.db;
  expect(
    restoreV3Object(targetDb, target.seal(), portable, refuseAdmit),
  ).toEqual({
    page: 0,
    verified: true,
  });
  const restored = recoverV3(
    targetDb,
    target.seal(),
    archivedCheck(targetDb, {
      admit: refuseAdmit,
      failure: unavailable,
      backing: portable,
    }),
  );
  const control = readV3Value(targetDb, restored, "control", "global") as {
    stopAll: unknown;
  };
  expect(typeof control.stopAll).toBe("string");
  expect(Number.isNaN(Date.parse(String(control.stopAll)))).toBe(false);
  const read: RestoreRead = (collection, entry) =>
    readV3Value(targetDb, restored, collection, entry);
  const record50 = read("record", "r50");
  expect(isObject(record50)).toBe(true);
  if (isObject(record50)) {
    expect(record50.body).toBe("Body 50");
    expect(record50.labels).toEqual(["seeded"]);
    expect(record50.dependsOn).toEqual(["work-49"]);
    expect(record50.parent).toBe("work-1");
  }
  inspect?.(read, restored.entries.record.get("r50")!.revision!);
  const report = await compareV3Import({
    backup: s.backup,
    manifest: s.manifest,
    target: {
      recordFloor: restored.recordFloor,
      read,
      keys: (collection) =>
        [...restored.entries[collection].keys()].filter(
          (entry) => read(collection, entry) !== undefined,
        ),
      counts: {
        lease: restored.entries.lease.size,
        witness: restored.entries.witness.size,
        evidence: restored.entries.evidence.size,
        outcome: restored.entries.outcome.size,
      },
    },
  });
  expect(report.diffs).toEqual([]);
  expect(report.ok).toBe(true);
  expect(report.counts.lease).toBe(0);
  expect(report.counts.witness).toBe(0);
  expect(report.counts.evidence).toBe(0);
  expect(report.counts.outcome).toBe(
    bundle.counts.issues +
      bundle.counts.placeholders +
      bundle.counts.comments +
      bundle.counts.links +
      bundle.counts.closes,
  );
  return report;
}

const expectRepairedClose = (read: RestoreRead) => {
  const closed = read("record", "r50");
  expect(isObject(closed)).toBe(true);
  if (isObject(closed))
    expect(closed.withoutReceipt).toBe(
      "Imported: closed before Forge required close evidence",
    );
};

test("a 300-issue local store round trips tool to library to stopped restore with zero parity diffs", async () => {
  const s = seed();
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const { bundle, summary } = await bundleFor(s, "main");
  expect(summary.counts.issues).toBe(299);
  expect(summary.counts.placeholders).toBe(1);
  expect(summary.counts.comments).toBe(2);
  expect(summary.counts.links).toBe(1);
  expect(summary.counts.closes).toBe(5);
  const report = await expectRoundTripParity(s, bundle, "forge");
  expect(report.counts.outcome).toBe(308);
});

async function expectMixedPrefixRoundTrip(explicit: number, label: string) {
  const s = seed({
    count: 51,
    prefix: (n) => (n === explicit ? "forge" : undefined),
  });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const { bundle, summary } = await bundleFor(s, label);
  expect(summary.prefix).toBe("forge");
  expect(bundle.prefix).toBe("forge");
  expect(summary.counts.issues).toBe(51);
  expect(summary.counts.placeholders).toBe(0);
  expect(summary.repaired).toEqual({ records: 1, historicalUpdates: 1 });
  const report = await expectRoundTripParity(
    s,
    bundle,
    "forge",
    expectRepairedClose,
  );
  expect(report.counts.records).toBe(51);
}

test("mixed unprefixed and single-prefix issues round trip when the explicit prefix is first", async () => {
  await expectMixedPrefixRoundTrip(1, "mixed-prefix-first");
});

test("mixed unprefixed and single-prefix issues round trip when the explicit prefix is later", async () => {
  await expectMixedPrefixRoundTrip(2, "mixed-prefix-later");
});

test("unprefixed issues round trip with the work prefix when no explicit prefix exists", async () => {
  const s = seed({ count: 51, prefix: () => undefined });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const { bundle, summary } = await bundleFor(s, "unprefixed");
  expect(summary.prefix).toBe("work");
  expect(bundle.prefix).toBe("work");
  expect(summary.counts.issues).toBe(51);
  expect(summary.counts.placeholders).toBe(0);
  expect(summary.repaired).toEqual({ records: 1, historicalUpdates: 1 });
  const report = await expectRoundTripParity(
    s,
    bundle,
    "work",
    expectRepairedClose,
  );
  expect(report.counts.records).toBe(51);
});

test("two explicit issue prefixes still refuse before any output", async () => {
  const s = seed({
    count: 3,
    prefix: (n) => (n === 1 ? "forge" : "work"),
  });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const out = outDir("split-prefix");
  const failure = await refusalOf(
    convertV3({
      backup: s.backup,
      manifest: s.manifest,
      out,
    }),
  );
  expect(failure.error.code).toBe("INPUT_INVALID");
  expect(failure.error.message).toMatch(/mixed issue prefixes/);
  expect(existsSync(join(out, "left-behind.json"))).toBe(false);
  expect(existsSync(join(out, "bundle.json"))).toBe(false);
});

test("a live lease refuses the local tool with a lease-specific refusal before any output", async () => {
  const s = seed({ lease: true, count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const out = outDir("lease");
  const failure = await refusalOf(
    convertV3({
      backup: s.backup,
      manifest: s.manifest,
      out,
      acknowledgeLeftBehind: "0".repeat(64),
    }),
  );
  expect(failure.error.code).toBe("INPUT_INVALID");
  expect(failure.error.message).toMatch(/live lease/i);
  expect(failure.error.message).toMatch(/\(1 live\)/);
  expect(failure.error.observed).toBeUndefined();
  expect(existsSync(join(out, "left-behind.json"))).toBe(false);
  expect(existsSync(join(out, "bundle.json"))).toBe(false);
});

test("an unknown table refuses the local tool through schema validation before any output", async () => {
  const s = seed({ unknownTable: true, count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const out = outDir("schema");
  const failure = await refusalOf(
    convertV3({
      backup: s.backup,
      manifest: s.manifest,
      out,
      acknowledgeLeftBehind: "0".repeat(64),
    }),
  );
  expect(failure.error.code).toBe("INPUT_INVALID");
  expect(failure.error.message).toMatch(/bogus_probe/);
  expect((failure.error.observed as { id?: string } | undefined)?.id).toMatch(
    /bogus_probe/,
  );
  expect(existsSync(join(out, "left-behind.json"))).toBe(false);
  expect(existsSync(join(out, "bundle.json"))).toBe(false);
});

test("a tampered bundle page or bundle digest is refused by the library", async () => {
  const s = seed({ count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const { bundle } = await bundleFor(s, "tamper");
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const db = writableStore(fold.storage);
  expect(refusalCode(() => importV3(db, fold.seal(), bundle))).toBe(
    "INPUT_INVALID",
  );
  expect(
    importV3(db, fold.seal(), bundle, bundle.leftBehind.sha256).recordFloor,
  ).toBe(3);
  const tamperedPage: V3ImportBundle = {
    ...bundle,
    pages: bundle.pages.map((page, index) =>
      index === 0 ? page.replace("Issue", "Issuf") : page,
    ),
  };
  expect(
    refusalCode(() =>
      importV3(db, fold.seal(), tamperedPage, bundle.leftBehind.sha256),
    ),
  ).toBe("INPUT_INVALID");
  const tamperedDigest: V3ImportBundle = {
    ...bundle,
    bundleSha256: "0".repeat(64),
  };
  expect(
    refusalCode(() =>
      importV3(db, fold.seal(), tamperedDigest, bundle.leftBehind.sha256),
    ),
  ).toBe("INPUT_INVALID");
});

test("restoring a second different import into a restored target refuses RESTORE_TARGET_NOT_EMPTY", async () => {
  const first = seed({ count: 3 });
  using _first = { [Symbol.dispose]: () => first.cleanup() };
  const second = seed({ count: 3, titlePrefix: "Other" });
  using _second = { [Symbol.dispose]: () => second.cleanup() };
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const db = writableStore(fold.storage);
  const firstBundle = (await bundleFor(first, "first")).bundle;
  const secondBundle = (await bundleFor(second, "second")).bundle;
  const firstImported = importV3(
    db,
    fold.seal(),
    firstBundle,
    firstBundle.leftBehind.sha256,
  );
  const secondImported = importV3(
    db,
    fold.seal(),
    secondBundle,
    secondBundle.leftBehind.sha256,
  );
  const { target, targetDb, portable } = restoredTarget(firstImported, key);
  using _targetDb = target.db;
  restoreV3Object(targetDb, target.seal(), portable, refuseAdmit);
  const secondPortable = readPortableObject(
    fold.seal(),
    secondImported.r2Key,
    secondImported.portable,
  );
  expect(
    refusalCode(() =>
      restoreV3Object(targetDb, target.seal(), secondPortable, refuseAdmit),
    ),
  ).toBe("RESTORE_TARGET_NOT_EMPTY");
});

test("the seeded store file stays byte-identical after conversion", async () => {
  const s = seed({ count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const before = createHash("sha256")
    .update(readFileSync(s.backup))
    .digest("hex");
  await bundleFor(s, "pin");
  const after = createHash("sha256")
    .update(readFileSync(s.backup))
    .digest("hex");
  expect(after).toBe(before);
});

for (const removalFails of [false, true])
  test(`a failed handle close is reported and leaves no copy of the source${removalFails ? ", even when removing the copy fails" : ""}`, async () => {
    const s = seed({ count: 3 });
    const closeError = new Error("synthetic close failure");
    let copyDirectory = "";
    const { opened } = importSource;
    const spy = spyOn(importSource, "opened").mockImplementation(
      async (path, readOnly, handles, security) => {
        const db = await opened(path, readOnly, handles, security);
        if (path === ":memory:") return db;
        copyDirectory = dirname(path);
        const handle = handles.pop()!;
        handles.push({
          ...handle,
          close: async () => {
            await handle.close();
            if (removalFails) rmSync(copyDirectory, { recursive: true });
            throw closeError;
          },
        });
        return db;
      },
    );
    try {
      const outcome: unknown = await convertV3(s).catch(
        (error: unknown) => error,
      );
      expect(copyDirectory).toContain(".forge-import-v3-");
      expect(outcome).toBe(closeError);
      expect(existsSync(copyDirectory)).toBe(false);
    } finally {
      spy.mockRestore();
      if (copyDirectory !== "")
        rmSync(copyDirectory, { recursive: true, force: true });
      s.cleanup();
    }
  });

test("parity reports a different diff when a restored field is mutated", async () => {
  const s = seed({ count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const { bundle } = await bundleFor(s, "parity-negative");
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const imported = importV3(
    writableStore(fold.storage),
    fold.seal(),
    bundle,
    bundle.leftBehind.sha256,
  );
  const { target, targetDb, portable } = restoredTarget(imported, key);
  using _targetDb = target.db;
  restoreV3Object(targetDb, target.seal(), portable, refuseAdmit);
  const restored = recoverV3(
    targetDb,
    target.seal(),
    archivedCheck(targetDb, {
      admit: refuseAdmit,
      failure: unavailable,
      backing: portable,
    }),
  );
  const read = (collection: "record" | "comment" | "link", entry: string) => {
    const value = readV3Value(targetDb, restored, collection, entry);
    return collection === "record" && entry === "r1" && isObject(value)
      ? { ...value, body: "tampered" }
      : value;
  };
  const report = await compareV3Import({
    backup: s.backup,
    manifest: s.manifest,
    target: {
      recordFloor: restored.recordFloor,
      read,
      keys: (collection) =>
        [...restored.entries[collection].keys()].filter(
          (entry) =>
            readV3Value(targetDb, restored, collection, entry) !== undefined,
        ),
      counts: {
        lease: restored.entries.lease.size,
        witness: restored.entries.witness.size,
        evidence: restored.entries.evidence.size,
        outcome: restored.entries.outcome.size,
      },
    },
  });
  expect(report.ok).toBe(false);
  expect(report.diffs).toContainEqual({ key: "r1", reason: "different" });
});

test("a refused run removes a stale bundle.json from the output directory", async () => {
  const s = seed({ count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const first = await bundleFor(s, "stale-first");
  expect(existsSync(join(first.acceptedOut, "bundle.json"))).toBe(true);
  const other = seed({ count: 3, titlePrefix: "Other" });
  using _other = { [Symbol.dispose]: () => other.cleanup() };
  const failure = await refusalOf(
    convertV3({
      backup: other.backup,
      manifest: other.manifest,
      out: first.acceptedOut,
    }),
  );
  expect(failure.error.code).toBe("INPUT_INVALID");
  expect(existsSync(join(first.acceptedOut, "bundle.json"))).toBe(false);
});
test("an inconsistent stored lease refuses with the table and key named", async () => {
  const s = seed({ tamperLease: true, count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const out = outDir("lease-tamper");
  const failure = await refusalOf(
    convertV3({ backup: s.backup, manifest: s.manifest, out }),
  );
  expect(failure.error.code).toBe("INPUT_INVALID");
  expect(failure.error.message).toMatch(/Inconsistent imported state_leases/);
  expect(failure.error.message).toMatch(/work-1/);
  expect(existsSync(join(out, "left-behind.json"))).toBe(false);
  expect(existsSync(join(out, "bundle.json"))).toBe(false);
});

test("an existing identical bundle survives a second run that fails", async () => {
  const s = seed({ count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const first = await bundleFor(s, "identical-first");
  const before = readFileSync(join(first.acceptedOut, "bundle.json"), "utf8");
  const failure = await refusalOf(
    convertV3({
      backup: s.backup,
      manifest: s.manifest,
      out: first.acceptedOut,
      acknowledgeLeftBehind: "0".repeat(64),
    }),
  );
  expect(failure.error.code).toBe("INPUT_INVALID");
  expect(existsSync(join(first.acceptedOut, "bundle.json"))).toBe(true);
  expect(readFileSync(join(first.acceptedOut, "bundle.json"), "utf8")).toBe(
    before,
  );
});

test("an issue number beyond the safe integer range refuses instead of looping", async () => {
  const s = seed({ hugeIssue: true, count: 3 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const failure = await refusalOf(
    convertV3({ backup: s.backup, manifest: s.manifest, out: outDir("huge") }),
  );
  expect(failure.error.code).toBe("INPUT_INVALID");
  expect(failure.error.message).toMatch(/100000000000000000000/);
});

const localProjection = (issueFloor: number): V3LocalProjection => {
  const source = {
    sha256: "0".repeat(64),
    eventHighWaterMark: 0,
    records: 0,
    at: "2026-01-01T00:00:00.000Z",
  };
  return {
    manifest: source,
    prefix: "forge",
    repaired: { records: 0, historicalUpdates: 0 },
    issues: [],
    comments: [],
    links: [],
    issueFloor,
    commentFloors: new Map(),
    linkFloors: new Map(),
    leftBehind: {
      report: {
        format: "forge-current-left-behind/1",
        source,
        records: [],
        liveLeases: 0,
      },
      bytes: "{}",
      sha256: "0".repeat(64),
    },
  };
};

async function importChunk() {
  const exposed = (await import(
    await f.moduleUrl("../../tools/import-v3.ts", [
      "function chunk(frames",
      "export function chunk(frames",
    ])
  )) as unknown as {
    chunk: (frames: readonly Record<string, unknown>[]) => string[];
  };
  return exposed.chunk;
}

const frameOfBytes = (bytes: number, fill = "x") => {
  const room = bytes - Buffer.byteLength(canonicalJson({ body: "" }));
  const width = Buffer.byteLength(fill);
  const frame = {
    body: fill.repeat(Math.floor(room / width)) + "x".repeat(room % width),
  };
  expect(Buffer.byteLength(canonicalJson(frame))).toBe(bytes);
  return frame;
};

function countSerialised(frames: readonly Record<string, unknown>[]) {
  const reads = frames.map(() => 0);
  const counted = frames.map((frame, index) =>
    Object.defineProperty({ ...frame }, "time", {
      enumerable: true,
      get: () => {
        reads[index] = (reads[index] ?? 0) + 1;
        return frame.time;
      },
    }),
  );
  return {
    counted,
    most: () => reads.reduce((most, count) => Math.max(most, count), 0),
  };
}

const MAX_SERIALISATIONS_PER_FRAME = 2;

test("import pages equal the page-by-page reference for mixed sizes and multi-byte text", async () => {
  const chunk = await importChunk();
  const fills = ["x", "é", "漢", "😀", '"\\\n', "\ud800"];
  const frames = Array.from({ length: 900 }, (_value, index) => ({
    sequence: index + 1,
    body: fills[index % fills.length]!.repeat((index * 37) % 700),
  }));
  const pages = chunk(frames);
  expect(pages.length).toBeGreaterThan(2);
  expect(pages).toEqual(chunkImportFrames(frames));
  expect(chunk([])).toEqual(["[]"]);
});

test("an import page fills to exactly the cap in UTF-8 bytes and splits one byte over", async () => {
  const chunk = await importChunk();
  const brackets = 2;
  const comma = 1;
  const first = frameOfBytes(100);
  const room = PAGE_BYTES - brackets - comma - 100;
  for (const fill of ["x", "é", "漢", "😀"]) {
    const exact = [first, frameOfBytes(room, fill)];
    const over = [first, frameOfBytes(room + 1, fill)];
    expect(chunk(exact).map((page) => Buffer.byteLength(page))).toEqual([
      PAGE_BYTES,
    ]);
    expect(chunk(exact)).toEqual(chunkImportFrames(exact));
    expect(chunk(over)).toHaveLength(2);
    expect(chunk(over)).toEqual(chunkImportFrames(over));
  }
});

test("a single import frame fits at the cap and refuses one byte over in any position", async () => {
  const chunk = await importChunk();
  const largest = frameOfBytes(PAGE_BYTES - 2, "é");
  const oversized = frameOfBytes(PAGE_BYTES - 1, "é");
  const small = frameOfBytes(100);
  expect(chunk([largest])).toEqual([canonicalJson([largest])]);
  expect(chunk([small, largest, small])).toHaveLength(3);
  for (const frames of [[oversized], [small, oversized], [oversized, small]]) {
    expect(refusalCode(() => chunk(frames))).toBe("INPUT_INVALID");
    expect(() => chunk(frames)).toThrow(
      "a single import frame exceeds the page cap",
    );
  }
});

test("each import frame is serialised a fixed number of times however many share a page", async () => {
  const chunk = await importChunk();
  for (const length of [10, 100, 1000]) {
    const { counted, most } = countSerialised(
      Array.from({ length }, (_value, index) => ({ time: index })),
    );
    expect(chunk(counted)).toHaveLength(1);
    expect(most()).toBeGreaterThan(0);
    expect(most()).toBeLessThanOrEqual(MAX_SERIALISATIONS_PER_FRAME);
  }
});

test("a 12,500-issue project pages every frame in order with a fixed number of serialisations", async () => {
  const chunk = await importChunk();
  const frames = admissionFrames(12_500, 200);
  const { counted, most } = countSerialised(frames);
  const pages = chunk(counted);
  expect(most()).toBeLessThanOrEqual(MAX_SERIALISATIONS_PER_FRAME);
  const parsed = pages.map(
    (page) => JSON.parse(page) as Record<string, unknown>[],
  );
  expect(digestValue(parsed.flat())).toBe(digestValue(frames));
  for (const [index, page] of pages.entries()) {
    const bytes = Buffer.byteLength(page);
    expect(bytes).toBeLessThanOrEqual(PAGE_BYTES);
    const next = parsed[index + 1]?.[0];
    if (next !== undefined)
      expect(
        bytes + 1 + Buffer.byteLength(canonicalJson(next)),
      ).toBeGreaterThan(PAGE_BYTES);
  }
});

test("buildFrames refuses total frames beyond transcript capacity", async () => {
  const mutated = (await import(
    await f.moduleUrl("../../tools/import-v3.ts", [
      "TRANSCRIPT_PAGES * Math.floor(PAGE_BYTES / MIN_FRAME_BYTES)",
      "2",
    ])
  )) as typeof import("../../tools/import-v3.ts");
  let failure: ForgeFailure | undefined;
  try {
    mutated.buildFrames(localProjection(2));
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    failure = error;
  }
  expect(failure?.error.code).toBe("INPUT_INVALID");
  expect(failure?.error.message).toMatch(/transcript capacity/);
});

test("conversion refuses transcript pages beyond capacity before writing output", async () => {
  const s = seed();
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const mutated = (await import(
    await f.moduleUrl("../../tools/import-v3.ts", [
      'import { PAGE_BYTES, TRANSCRIPT_PAGES } from "../cloud/src/v3-store.ts";',
      'import { PAGE_BYTES } from "../cloud/src/v3-store.ts"; const TRANSCRIPT_PAGES = 1;',
    ])
  )) as typeof import("../../tools/import-v3.ts");
  const out = outDir("page-capacity");
  const failure = await refusalOf(
    mutated.convertV3({ backup: s.backup, manifest: s.manifest, out }),
  );
  expect(failure.error.code).toBe("INPUT_INVALID");
  expect(failure.error.message).toMatch(/transcript capacity/);
  expect(existsSync(join(out, "left-behind.json"))).toBe(false);
  expect(existsSync(join(out, "bundle.json"))).toBe(false);
});

test("buildFrames refuses an issue floor beyond transcript capacity", () => {
  let message = "";
  try {
    buildFrames(localProjection(10_000_000));
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    message = error.error.message;
  }
  expect(message).toMatch(/transcript capacity/);
});

function legacyCreatePages(pages: readonly string[]) {
  return pages.map((page) => {
    const frames = JSON.parse(page) as Record<string, unknown>[];
    for (const frame of frames) {
      if (frame.operation !== "issue.create") continue;
      const [event] = frame.events as [
        { key: string; value: Record<string, unknown> },
      ];
      const { id: _id, prefix, ...item } = event.value;
      const number = Number(event.key.slice(1));
      const legacyShown = {
        ...item,
        id: `${String(prefix)}-${number}`,
        revision: 1,
        updatedAt: new Date(Number(frame.time)).toISOString(),
      };
      (frame.outcome as Record<string, unknown>).resultDigest =
        digestValue(legacyShown);
    }
    return canonicalJson(frames);
  });
}

test("replays previously imported create frames whose outcome digest kept internal work ids", async () => {
  const s = seed({ count: 51 });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const { bundle } = await bundleFor(s, "legacy-outcome-links");
  const pages = legacyCreatePages(bundle.pages);
  const unsigned = {
    format: bundle.format,
    source: bundle.source,
    prefix: bundle.prefix,
    pages,
    pageSha256: pages.map((page) => digestBytes(page).slice("sha256:".length)),
    counts: bundle.counts,
    leftBehind: bundle.leftBehind,
  };
  const legacyBundle: V3ImportBundle = {
    ...unsigned,
    bundleSha256: v3ImportBundleSha256(unsigned),
  };
  await expectRoundTripParity(s, legacyBundle, "forge");
});

test("forward dependencies in local state round trip through import while live creates still refuse them", async () => {
  const s = seed({ count: 51, forwardLinks: true });
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const { bundle } = await bundleFor(s, "forward-links");
  await expectRoundTripParity(s, bundle, "forge", (read) => {
    const r1 = read("record", "r1");
    expect(isObject(r1)).toBe(true);
    if (isObject(r1)) {
      expect(r1.dependsOn).toEqual(["work-2"]);
      expect(r1.parent).toBe("work-3");
    }
  });
  const firstFrame = (
    JSON.parse(bundle.pages[0]!) as Record<string, unknown>[]
  )[0]!;
  const liveFrame = {
    ...firstFrame,
    outcome: {
      ...(firstFrame.outcome as Record<string, unknown>),
      id: "c2:" + "a".repeat(64),
    },
  };
  expect(() =>
    verifyRecordFrame(
      liveFrame as never,
      0,
      () => undefined,
      unavailable,
      () => undefined,
    ),
  ).toThrow("Cloud v3 root is unavailable");
});

function countPageReads(pages: readonly string[]) {
  const reads = pages.map(() => 0);
  const counted = new Proxy(pages, {
    get: (target, property, receiver) => {
      const ordinal = typeof property === "string" ? Number(property) : NaN;
      if (reads[ordinal] !== undefined) reads[ordinal]++;
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  return { counted, reads };
}

test("fitting an import larger than the value cache reads each transcript page at most once", () => {
  const issues = 3_000;
  const frames = admissionFrames(issues, 2_000).slice(0, issues);
  const { pages } = bundleForFrames(frames, issues);
  const { counted, reads } = countPageReads(pages);
  const host = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key: newKey() },
  );
  using _db = host.db;
  const db = writableStore(host.storage);
  const image = recoverPortableTranscript(db, counted, refuseAdmit);
  expect(image.usage.snapshot).toBeGreaterThan(VALUE_CACHE_BYTES_MAX);
  reads.fill(0);
  const { items, chosen } = v3ImportFit(db, image, { pages });
  expect(chosen).toBeDefined();
  expect(items.length).toBeGreaterThanOrEqual(2 * issues);
  expect(scanV3Records(db, image)).toHaveLength(issues);
  expect(Math.max(...reads)).toBe(1);
});

for (const prefix of ["forge", "work"]) {
  test(`import fitting reloads create outcomes with ${prefix} links from digest-only frames`, () => {
    const frames = admissionFrames(4, 10, 10, {
      2: { dependsOn: [], parent: "work-1" },
      3: { dependsOn: ["work-1"] },
      4: { dependsOn: ["work-3"], parent: "work-2" },
    }).slice(0, 4);
    const bundle = bundleForFrames(frames, 4);
    const pages =
      prefix === "work" ? legacyCreatePages(bundle.pages) : bundle.pages;
    const host = guardFixture(
      { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
      { key: newKey() },
    );
    using _db = host.db;
    const db = writableStore(host.storage);
    const { counted, reads } = countPageReads(pages);
    const image = recoverPortableTranscript(db, counted, refuseAdmit);
    reads.fill(0);
    image.values.clear();
    image.valueCacheBytes = 0;
    v3ImportFit(db, image, { pages });
    expect(reads).toContain(1);
    const results = Array.from(
      image.entries.outcome.keys(),
      (key) => readV3Value(db, image, "outcome", key)?.outcome.result,
    );
    expect(results).toHaveLength(4);
    const expected = expect.arrayContaining([
      expect.objectContaining({ id: "forge-1", dependsOn: [] }),
      expect.objectContaining({
        id: "forge-2",
        parent: `${prefix}-1`,
        dependsOn: [],
      }),
      expect.objectContaining({ id: "forge-3", dependsOn: [`${prefix}-1`] }),
      expect.objectContaining({
        id: "forge-4",
        parent: `${prefix}-2`,
        dependsOn: [`${prefix}-3`],
      }),
    ]) as unknown[];
    expect(results).toEqual(expected);
  }, 10_000);
}

test("import fit reloads every create across pages and refuses a damaged outcome digest", () => {
  const issues = 400;
  const links = Object.fromEntries(
    Array.from({ length: issues }, (_, index) => [
      index + 1,
      {
        dependsOn: index % 4 >= 2 ? ["work-1"] : [],
        ...(index % 2 ? { parent: "work-1" } : {}),
      },
    ]),
  );
  const frames = admissionFrames(issues, 2048, 2048, links).slice(0, issues);
  const { pages } = bundleForFrames(frames, issues);
  expect(pages.length).toBeGreaterThan(1);
  const host = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key: newKey() },
  );
  using _db = host.db;
  const db = writableStore(host.storage);
  const image = recoverPortableTranscript(db, pages, refuseAdmit);
  image.values.clear();
  image.valueCacheBytes = 0;
  const outcomes = image.entries.outcome;
  expect(outcomes.size).toBe(issues);
  expect(v3ImportFit(db, image, { pages }).chosen).toBeDefined();
  for (const key of outcomes.keys())
    expect(readV3Value(db, image, "outcome", key)?.outcome.id).toBe(key);
  const [key, slot] = [...outcomes].at(-1)!;
  if (!("digest" in slot)) throw new Error("Expected a digest pointer");
  outcomes.set(key, { ...slot, digest: digestBytes("damaged") });
  expect(() => v3ImportFit(db, image, { pages })).toThrow(
    /^UNAVAILABLE: Cannot load import outcome for issue\.create$/,
  );
});

test("source digest survives import with a different hosted revision", async () => {
  const { issueDigest } =
    await import("../../src/blocks/work/v3-issue-digest.ts");
  const s = seed();
  using _s = { [Symbol.dispose]: () => s.cleanup() };
  const { bundle } = await bundleFor(s, "digest");
  const { loadProjection } = await import("../../tools/import-v3.ts");
  const local = (await loadProjection(s)).issues.find(
    (row) => row.number === 50,
  )!;
  await expectRoundTripParity(s, bundle, "forge", (read, revision) => {
    expect(revision).toBe(2);
    expect(issueDigest({ ...local.value, revision: 1 }, "forge")).toBe(
      issueDigest({ ...(read("record", "r50") as object), revision }, "forge"),
    );
  });
});
