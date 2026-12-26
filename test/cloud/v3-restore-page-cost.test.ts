import { timingSafeEqual } from "node:crypto";
import { expect, test } from "bun:test";
import { canonicalJson, digestBytes } from "../../src/core/config/pointer.ts";
import type { Seal } from "../../cloud/src/v3-seal.ts";
import {
  fixture,
  guardFixture,
  newKey,
  noWrites,
  trustedManifest,
} from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const refusal = {
  status: 400,
  body: { ok: false, error: { code: "RESTORE_INVALID_ROW" } },
};

type Fixture = ReturnType<typeof fixture>;
type Page = { readonly id: string; readonly body: string };

function syntheticBackup(
  seal: Seal,
  buckets: number,
  transcripts: number,
  source = "restore-page-cost-fixture",
) {
  const pages: Page[] = [];
  for (let i = 0; i < buckets; i++)
    pages.push({ id: `directory:${i}`, body: "[]" });
  for (let i = 0; i < buckets; i++)
    pages.push({ id: `snapshot:${i}`, body: "" });
  for (let i = 0; i < transcripts; i++)
    pages.push({ id: `transcript:${i}`, body: "[]" });
  const manifest = trustedManifest(seal, {
    format: "forge-cloud-portable/5",
    head: 0,
    eventWatermark: 0,
    recordFloor: 0,
    publicDigest: digestBytes("[]"),
    pages: pages.map(({ id, body }) => ({
      id,
      bytes: Buffer.byteLength(body),
      hash: digestBytes(body),
    })),
    source,
  });
  const pin = digestBytes(canonicalJson(manifest));
  return { manifest, pin, pages };
}

type Backup = ReturnType<typeof syntheticBackup>;

function sendPage(
  target: Fixture,
  backup: Backup,
  page: number,
  overrides: {
    readonly id?: string;
    readonly body?: string;
    readonly headers?: Record<string, string>;
  } = {},
) {
  const member = backup.pages[page]!;
  const id = overrides.id ?? member.id;
  const body = overrides.body ?? member.body;
  const headers =
    overrides.headers ??
    (page === 0 ? { "X-Forge-Manifest-Digest": backup.pin } : {});
  return target.send(
    "restore",
    { page, id, body, ...(page === 0 ? { manifest: backup.manifest } : {}) },
    headers,
  );
}

async function stageRange(
  target: Fixture,
  backup: Backup,
  from: number,
  toExclusive: number,
) {
  for (let page = from; page < toExclusive; page++) {
    const reply = await sendPage(target, backup, page);
    expect(reply).toEqual({
      status: 200,
      body: {
        ok: true,
        value: { page, verified: page === backup.pages.length - 1 },
      },
    });
  }
}

function storedManifest(target: Fixture, id: string): string | null {
  const row = target.db
    .query<{ manifest: string | null }, [string]>(
      "SELECT manifest FROM cloud_v3_restore WHERE id=?",
    )
    .get(id);
  expect(row).toBeDefined();
  return row!.manifest;
}

test(
  "ordinary restore pages read the same rows and statements at small and large page counts",
  async () => {
    const smallStatements: string[] = [];
    const small = fixture((sql) => smallStatements.push(sql), env);
    const largeStatements: string[] = [];
    const large = fixture((sql) => largeStatements.push(sql), env);
    using _small = small.db;
    using _large = large.db;

    const smallBackup = syntheticBackup(small.seal(), 4, 12, "small");
    expect(smallBackup.pages).toHaveLength(20);
    await stageRange(small, smallBackup, 0, 10);
    small.reads.rows = 0;
    smallStatements.length = 0;
    expect(await sendPage(small, smallBackup, 10)).toEqual({
      status: 200,
      body: { ok: true, value: { page: 10, verified: false } },
    });
    const smallRows = small.reads.rows;
    const smallStageStatements = smallStatements.filter((sql) =>
      sql.includes("cloud_v3_restore"),
    );

    const largeBackup = syntheticBackup(large.seal(), 64, 72, "large");
    expect(largeBackup.pages).toHaveLength(200);
    await stageRange(large, largeBackup, 0, 150);
    large.reads.rows = 0;
    largeStatements.length = 0;
    expect(await sendPage(large, largeBackup, 150)).toEqual({
      status: 200,
      body: { ok: true, value: { page: 150, verified: false } },
    });
    const largeRows = large.reads.rows;
    const largeStageStatements = largeStatements.filter((sql) =>
      sql.includes("cloud_v3_restore"),
    );

    expect(largeRows).toBe(smallRows);
    expect(largeRows).toBeLessThanOrEqual(8);
    expect(largeStageStatements.length).toBe(smallStageStatements.length);
    expect(largeStatements.length).toBe(smallStatements.length);

    await stageRange(large, largeBackup, 151, largeBackup.pages.length);
    expect(await sendPage(large, largeBackup, 150)).toEqual({
      status: 200,
      body: { ok: true, value: { page: 150, verified: false } },
    });
  },
  timeout,
);

test(
  "restore refuses a changed or malformed group record without writing",
  async () => {
    const target = guardFixture(env);
    using _target = target.db;
    const backup = syntheticBackup(target.seal(), 4, 12);
    await stageRange(target, backup, 0, 2);
    const raw = storedManifest(target, "directory:1");
    expect(typeof raw).toBe("string");
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    const members = parsed.members as Record<string, unknown>[];
    members[1] = { ...members[1], hash: digestBytes("tampered") };
    target.db.run(
      "UPDATE cloud_v3_restore SET manifest=? WHERE id='directory:1'",
      [canonicalJson(parsed)],
    );
    const effects = target.observeEffects();
    expect(await sendPage(target, backup, 2)).toMatchObject(refusal);
    expect(effects()).toEqual(noWrites);

    target.db.run(
      "UPDATE cloud_v3_restore SET manifest=? WHERE id='directory:1'",
      ["not-json"],
    );
    const malformedEffects = target.observeEffects();
    expect(await sendPage(target, backup, 2)).toMatchObject(refusal);
    expect(malformedEffects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "restore refuses a group record copied from another group",
  async () => {
    const target = guardFixture(env);
    using _target = target.db;
    const backup = syntheticBackup(target.seal(), 8, 120);
    expect(backup.pages[1]!.id).toBe("directory:1");
    expect(backup.pages[64]!.id).toBe("transcript:48");
    await stageRange(target, backup, 0, 65);
    const groupZero = storedManifest(target, "directory:1");
    const groupOne = storedManifest(target, "transcript:48");
    expect(typeof groupZero).toBe("string");
    expect(typeof groupOne).toBe("string");

    target.db.run(
      "UPDATE cloud_v3_restore SET manifest=? WHERE id='transcript:48'",
      [groupZero],
    );
    const forwardEffects = target.observeEffects();
    expect(await sendPage(target, backup, 65)).toMatchObject(refusal);
    expect(forwardEffects()).toEqual(noWrites);

    const other = guardFixture(env, {
      key: target.env.V3_SEAL_KEY as string,
      id: String(target.context.id),
    });
    using _other = other.db;
    await stageRange(other, backup, 0, 2);
    other.db.run(
      "UPDATE cloud_v3_restore SET manifest=? WHERE id='directory:1'",
      [groupOne],
    );
    const reverseEffects = other.observeEffects();
    expect(await sendPage(other, backup, 2)).toMatchObject(refusal);
    expect(reverseEffects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "restore refuses a group record copied from another pin on the same project",
  async () => {
    const key = newKey();
    const id = "a".repeat(64);
    const first = guardFixture(env, { key, id });
    const second = guardFixture(env, { key, id });
    using _first = first.db;
    using _second = second.db;

    const backupA = syntheticBackup(first.seal(), 4, 12, "restore-pin-a");
    const backupB = syntheticBackup(second.seal(), 4, 12, "restore-pin-b");
    expect(backupA.pin).not.toBe(backupB.pin);

    await stageRange(first, backupA, 0, 2);
    const recordFromA = storedManifest(first, "directory:1");
    expect(typeof recordFromA).toBe("string");

    await stageRange(second, backupB, 0, 2);
    second.db.run(
      "UPDATE cloud_v3_restore SET manifest=? WHERE id='directory:1'",
      [recordFromA],
    );
    const effects = second.observeEffects();
    expect(await sendPage(second, backupB, 2, { headers: {} })).toMatchObject(
      refusal,
    );
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "restore refuses a group record copied from another project sharing the same seal key",
  async () => {
    const key = newKey();
    const projectA = guardFixture(env, { key, id: "a".repeat(64) });
    const projectB = guardFixture(env, { key, id: "b".repeat(64) });
    using _projectA = projectA.db;
    using _projectB = projectB.db;

    const backup = syntheticBackup(projectA.seal(), 4, 12, "shared-backup");
    await stageRange(projectB, backup, 0, 2);
    const recordFromB = storedManifest(projectB, "directory:1");
    expect(typeof recordFromB).toBe("string");

    await stageRange(projectA, backup, 0, 2);
    projectA.db.run(
      "UPDATE cloud_v3_restore SET manifest=? WHERE id='directory:1'",
      [recordFromB],
    );
    const effects = projectA.observeEffects();
    expect(await sendPage(projectA, backup, 2)).toMatchObject(refusal);
    expect(effects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "restore refuses a missing previous page and an earlier deleted row before activation",
  async () => {
    const skipped = guardFixture(env);
    using _skipped = skipped.db;
    const backup = syntheticBackup(skipped.seal(), 4, 12);
    await stageRange(skipped, backup, 0, 2);
    const skipEffects = skipped.observeEffects();
    expect(await sendPage(skipped, backup, 3)).toMatchObject(refusal);
    expect(skipEffects()).toEqual(noWrites);

    const missingPrev = guardFixture(env);
    using _missingPrev = missingPrev.db;
    const backupPrev = syntheticBackup(missingPrev.seal(), 4, 12);
    await stageRange(missingPrev, backupPrev, 0, 6);
    missingPrev.db.run("DELETE FROM cloud_v3_restore WHERE id=?", [
      backupPrev.pages[5]!.id,
    ]);
    const prevEffects = missingPrev.observeEffects();
    expect(await sendPage(missingPrev, backupPrev, 6)).toMatchObject(refusal);
    expect(prevEffects()).toEqual(noWrites);

    const deletedEarly = guardFixture(env);
    using _deletedEarly = deletedEarly.db;
    const backupFinal = syntheticBackup(deletedEarly.seal(), 4, 12);
    await stageRange(
      deletedEarly,
      backupFinal,
      0,
      backupFinal.pages.length - 1,
    );
    deletedEarly.db.run("DELETE FROM cloud_v3_restore WHERE id=?", [
      backupFinal.pages[4]!.id,
    ]);
    expect(
      await sendPage(deletedEarly, backupFinal, backupFinal.pages.length - 1),
    ).toMatchObject(refusal);
    expect(
      deletedEarly.db
        .query("SELECT name FROM sqlite_schema WHERE name='cloud_v3_root'")
        .all(),
    ).toEqual([]);

    const deletedAcrossGroup = guardFixture(env);
    using _deletedAcrossGroup = deletedAcrossGroup.db;
    const largeBackup = syntheticBackup(deletedAcrossGroup.seal(), 8, 120);
    await stageRange(deletedAcrossGroup, largeBackup, 0, 64);
    deletedAcrossGroup.db.run("DELETE FROM cloud_v3_restore WHERE id=?", [
      largeBackup.pages[5]!.id,
    ]);
    const anchorEffects = deletedAcrossGroup.observeEffects();
    expect(await sendPage(deletedAcrossGroup, largeBackup, 64)).toMatchObject(
      refusal,
    );
    expect(anchorEffects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "restore enforces pin, body and replay checks on ordinary pages",
  async () => {
    const target = guardFixture(env);
    using _target = target.db;
    const backup = syntheticBackup(target.seal(), 4, 12);
    await stageRange(target, backup, 0, 2);

    const wrongPinEffects = target.observeEffects();
    expect(
      await sendPage(target, backup, 2, {
        headers: { "X-Forge-Manifest-Digest": digestBytes("wrong") },
      }),
    ).toMatchObject(refusal);
    expect(wrongPinEffects()).toEqual(noWrites);

    const wrongBodyEffects = target.observeEffects();
    expect(await sendPage(target, backup, 2, { body: "[1]" })).toMatchObject(
      refusal,
    );
    expect(wrongBodyEffects()).toEqual(noWrites);

    const pinHeaders = { "X-Forge-Manifest-Digest": backup.pin };
    expect(await sendPage(target, backup, 2, { headers: pinHeaders })).toEqual({
      status: 200,
      body: { ok: true, value: { page: 2, verified: false } },
    });

    const replayEffects = target.observeEffects();
    expect(await sendPage(target, backup, 2, { headers: pinHeaders })).toEqual({
      status: 200,
      body: { ok: true, value: { page: 2, verified: false } },
    });
    expect(replayEffects()).toEqual(noWrites);

    const mismatchEffects = target.observeEffects();
    expect(await sendPage(target, backup, 2, { headers: {} })).toMatchObject(
      refusal,
    );
    expect(mismatchEffects()).toEqual(noWrites);
  },
  timeout,
);

test(
  "restore completes across Worker restarts in the middle of groups",
  async () => {
    const target = guardFixture(env);
    using _target = target.db;
    const backup = syntheticBackup(target.seal(), 8, 120);
    await stageRange(target, backup, 0, 11);
    target.restart();
    await stageRange(target, backup, 11, 71);
    target.restart();
    await stageRange(target, backup, 71, backup.pages.length);
    target.restart();
    expect(await target.send("status")).toMatchObject({
      status: 200,
      body: { ok: true, value: { initialized: true, stopped: true } },
    });
  },
  timeout,
);

test(
  "restore continues a half-staged restore that has no group records",
  async () => {
    const target = guardFixture(env);
    using _target = target.db;
    const backup = syntheticBackup(target.seal(), 8, 120);
    await stageRange(target, backup, 0, 71);
    target.db.run(
      "UPDATE cloud_v3_restore SET manifest=NULL WHERE id <> 'directory:0'",
    );
    target.restart();

    const badEffects = target.observeEffects();
    expect(await sendPage(target, backup, 71, { body: "[1]" })).toMatchObject(
      refusal,
    );
    expect(badEffects()).toEqual(noWrites);

    await stageRange(target, backup, 71, backup.pages.length);
    expect(typeof storedManifest(target, backup.pages[128]!.id)).toBe("string");
    target.restart();
    expect(await target.send("status")).toMatchObject({
      status: 200,
      body: { ok: true, value: { initialized: true, stopped: true } },
    });
  },
  timeout,
);
