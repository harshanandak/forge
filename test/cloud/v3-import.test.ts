import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { AdmitLeaseRequest } from "../../cloud/src/lease-command.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { archivedCheck } from "../../cloud/src/v3-checkpoint.ts";
import {
  readPortableObject,
  restoreV3Object,
} from "../../cloud/src/v3-restore.ts";
import { importV3, type V3ImportBundle } from "../../cloud/src/v3-import.ts";
import {
  readV3Value,
  recoverV3,
  unavailable,
} from "../../cloud/src/v3-store.ts";
import { convertV3 } from "../../tools/import-v3.ts";
import { compareV3Import } from "../../tools/import-v3-compare.ts";
import * as f from "./import-current-state.fixture.ts";
import { guardFixture, newKey } from "./v3-project.fixture.ts";

setDefaultTimeout(120_000);

const refuseAdmit: AdmitLeaseRequest = () => {
  throw unavailable();
};

interface SeedEdit {
  lease?: boolean;
  unknownTable?: boolean;
  count?: number;
  titlePrefix?: string;
}

function seed(edit: SeedEdit = {}) {
  const count = edit.count ?? 300;
  const directory = mkdtempSync(join(tmpdir(), "forge-v3-import-seed-"));
  const path = join(directory, "standalone.sqlite");
  const db = f.database(path);
  const state = f.owner(db);
  state.initialize();
  const iso = (n: number) => new Date(f.at + n * 1000).toISOString();
  db.transaction(() => {
    for (let n = 1; n <= count; n++) {
      if (n === 150 && count >= 150) continue;
      const closed = n % 50 === 0;
      state.put(
        f.ns,
        `issue:work-${n}`,
        {
          id: `work-${n}`,
          prefix: "forge",
          title: `${edit.titlePrefix ?? "Issue"} ${n}`,
          body: `Body ${n}`,
          kind: "task",
          status: closed ? "closed" : "open",
          labels: n % 10 === 0 ? ["seeded"] : [],
          dependsOn: n > 2 && n % 25 === 0 ? [`work-${n - 1}`] : [],
          ...(n % 25 === 0 && n > 1 ? { parent: "work-1" } : {}),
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
    if (edit.lease)
      state.acquire(f.ns, "issue:work-1", f.holder, 60_000, "live-claim");
    if (edit.unknownTable) db.exec("CREATE TABLE bogus_probe (id INTEGER)");
  });
  db.exec("PRAGMA journal_mode=DELETE");
  const manifestPath = join(directory, "source.json");
  const manifest = {
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    eventHighWaterMark: Number(
      db.get("SELECT COALESCE(MAX(sequence),0) AS n FROM state_events")!.n,
    ),
    records: Number(db.get("SELECT COUNT(*) AS n FROM state_records")!.n),
    at: new Date(f.at).toISOString(),
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return {
    directory,
    backup: path,
    manifest: manifestPath,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

function outDir(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `forge-v3-import-${label}-`));
  rmSync(directory, { recursive: true, force: true });
  return directory;
}

async function bundleFor(s: ReturnType<typeof seed>, label: string) {
  const refusedOut = outDir(label);
  let sha = "";
  try {
    await convertV3({
      backup: s.backup,
      manifest: s.manifest,
      out: refusedOut,
    });
    throw new Error("expected the left-behind acknowledgement refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    const failure = error as ForgeFailure;
    expect(failure.error.code).toBe("INPUT_INVALID");
    sha =
      (failure.error.observed as { reason?: string } | undefined)?.reason ?? "";
  }
  expect(sha).toMatch(/^[a-f0-9]{64}$/);
  expect(existsSync(join(refusedOut, "left-behind.json"))).toBe(true);
  expect(existsSync(join(refusedOut, "bundle.json"))).toBe(false);
  const acceptedOut = outDir(`${label}-ack`);
  const { bundle, summary } = await convertV3({
    backup: s.backup,
    manifest: s.manifest,
    out: acceptedOut,
    acknowledgeLeftBehind: sha,
  });
  return { bundle, summary, sha, acceptedOut };
}

function restoredTarget(imported: ReturnType<typeof importV3>, key: string) {
  const source = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  const sourceDb = writableStore(source.storage);
  const portable = readPortableObject(
    source.seal(),
    imported.r2Key,
    imported.portable,
  );
  const target = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  const targetDb = writableStore(target.storage);
  return { source, sourceDb, target, targetDb, portable };
}

test("a 300-issue local store round trips tool to library to stopped restore with zero parity diffs", async () => {
  const s = seed();
  const { bundle, summary } = await bundleFor(s, "main");
  expect(summary.counts.issues).toBe(299);
  expect(summary.counts.placeholders).toBe(1);
  expect(summary.counts.comments).toBe(2);
  expect(summary.counts.links).toBe(1);
  expect(summary.counts.closes).toBe(5);
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const imported = importV3(writableStore(fold.storage), fold.seal(), bundle);
  expect(imported.recordFloor).toBe(300);
  expect(imported.bucketCount).toBeGreaterThanOrEqual(1);
  const { target, targetDb, portable } = restoredTarget(imported, key);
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
  const read = (collection: "record" | "comment" | "link", key: string) =>
    readV3Value(targetDb, restored, collection, key);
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
});

test("a live lease refuses the local tool before any bundle is written", async () => {
  const s = seed({ lease: true, count: 3 });
  const out = outDir("lease");
  await expect(
    convertV3({ backup: s.backup, manifest: s.manifest, out }),
  ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
  expect(existsSync(join(out, "bundle.json"))).toBe(false);
});

test("an unknown table refuses the local tool", async () => {
  const s = seed({ unknownTable: true, count: 3 });
  const out = outDir("schema");
  await expect(
    convertV3({ backup: s.backup, manifest: s.manifest, out }),
  ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
  expect(existsSync(join(out, "bundle.json"))).toBe(false);
});

test("a tampered bundle page or bundle digest is refused by the library", async () => {
  const s = seed({ count: 3 });
  const { bundle } = await bundleFor(s, "tamper");
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const db = writableStore(fold.storage);
  const tamperedPage: V3ImportBundle = {
    ...bundle,
    pages: bundle.pages.map((page, index) =>
      index === 0 ? page.replace("Issue", "Issuf") : page,
    ),
  };
  expect(() => importV3(db, fold.seal(), tamperedPage)).toThrow(
    expect.objectContaining({
      error: expect.objectContaining({ code: "INPUT_INVALID" }),
    }),
  );
  const tamperedDigest: V3ImportBundle = {
    ...bundle,
    bundleSha256: "0".repeat(64),
  };
  expect(() => importV3(db, fold.seal(), tamperedDigest)).toThrow(
    expect.objectContaining({
      error: expect.objectContaining({ code: "INPUT_INVALID" }),
    }),
  );
});

test("restoring a second different import into a restored target refuses RESTORE_TARGET_NOT_EMPTY", async () => {
  const first = seed({ count: 3 });
  const second = seed({ count: 3, titlePrefix: "Other" });
  const key = newKey();
  const fold = guardFixture(
    { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" },
    { key },
  );
  using _foldDb = fold.db;
  const db = writableStore(fold.storage);
  const firstBundle = (await bundleFor(first, "first")).bundle;
  const secondBundle = (await bundleFor(second, "second")).bundle;
  const firstImported = importV3(db, fold.seal(), firstBundle);
  const secondImported = importV3(db, fold.seal(), secondBundle);
  const { target, targetDb, portable } = restoredTarget(firstImported, key);
  using _targetDb = target.db;
  restoreV3Object(targetDb, target.seal(), portable, refuseAdmit);
  const secondPortable = readPortableObject(
    fold.seal(),
    secondImported.r2Key,
    secondImported.portable,
  );
  expect(() =>
    restoreV3Object(targetDb, target.seal(), secondPortable, refuseAdmit),
  ).toThrow(
    expect.objectContaining({
      error: expect.objectContaining({ code: "RESTORE_TARGET_NOT_EMPTY" }),
    }),
  );
});

test("the seeded store file stays byte-identical after conversion", async () => {
  const s = seed({ count: 3 });
  const before = createHash("sha256")
    .update(readFileSync(s.backup))
    .digest("hex");
  await bundleFor(s, "pin");
  const after = createHash("sha256")
    .update(readFileSync(s.backup))
    .digest("hex");
  expect(after).toBe(before);
  expect(
    new Database(s.backup, { readonly: true }).prepare("SELECT 1").get(),
  ).toBeTruthy();
});
