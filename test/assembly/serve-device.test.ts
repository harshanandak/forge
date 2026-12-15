import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import * as durableIO from "../../src/adapters/fs/durable-io.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { mintServeDevice } from "../../src/assembly/serve-device.ts";
import {
  migrationJournal,
  MIGRATION_JOURNAL_PATH,
  removeMigrationJournal,
} from "../../src/assembly/remote-migrate-journal.ts";

const endpoint = {
  origin: "https://serve.test",
  project: "proj",
  adminToken: "admin-secret",
};

test("minting a serve device uses the server token id and expiry", async () => {
  const token = `fct_${"0123456789abcdef"}.${"A".repeat(43)}`;
  const expiresAt = new Date(Date.now() + 604_800_000).toISOString();
  const calls: unknown[] = [];
  const fetcher = (async (_input: unknown, init?: RequestInit) => {
    await Promise.resolve();
    const text = typeof init?.body === "string" ? init.body : "";
    calls.push(JSON.parse(text));
    return Response.json({
      ok: true,
      value: {
        id: "0123456789abcdef",
        token,
        device: "dev-1",
        session: (JSON.parse(text) as { session: string }).session,
        expiresAt,
      },
    });
  }) as typeof fetch;
  const minted = await mintServeDevice(
    endpoint,
    "dev-1",
    "lane-7",
    fetcher,
    undefined,
  );
  expect(calls).toEqual([
    {
      device: "dev-1",
      session: "lane-7",
      ttlMs: 604_800_000,
    },
  ]);
  expect(minted).toMatchObject({
    id: "0123456789abcdef",
    token,
    device: "dev-1",
    expiresAt,
  });
  expect(JSON.stringify(minted)).not.toContain(endpoint.adminToken);
}, 20_000);

test("a malformed serve device credential is refused without quoting it", async () => {
  const token = `fct_${"0123456789abcdef"}.${"A".repeat(43)}`;
  const fetcher = (async () => {
    await Promise.resolve();
    return Response.json({
      ok: true,
      value: {
        id: "ffffffffffffffff",
        token,
        device: "dev-1",
        session: "session",
        expiresAt: new Date().toISOString(),
      },
    });
  }) as unknown as typeof fetch;
  const failure = await mintServeDevice(
    endpoint,
    "dev-1",
    "session",
    fetcher,
    undefined,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ForgeFailure);
  expect((failure as ForgeFailure).error.code).toBe("UNAVAILABLE");
  expect(JSON.stringify(failure)).not.toContain(token);
}, 20_000);

test("the migration journal round-trips and removes only the checkout file", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-migration-journal-"));
  try {
    const journal = migrationJournal(root);
    expect(journal.read()).toBeUndefined();
    const entry = {
      sourceOrigin: "https://cloud.test",
      sourceProject: "proj",
      targetOrigin: "https://serve.test",
      targetProject: "proj",
      projectIdentity: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d",
      envelopeDigest: "a".repeat(64),
      activationDigest: "b".repeat(64),
    };
    journal.write(entry);
    expect(journal.read()).toEqual(entry);
    removeMigrationJournal(root);
    expect(journal.read()).toBeUndefined();
    expect(MIGRATION_JOURNAL_PATH).toBe(".forge/remote-migrate.json");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("the migration journal uses a private durable replace", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-migration-journal-"));
  try {
    const entry = {
      sourceOrigin: "https://cloud.test",
      sourceProject: "proj",
      targetOrigin: "https://serve.test",
      targetProject: "proj",
      projectIdentity: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d",
      envelopeDigest: "a".repeat(64),
      activationDigest: "b".repeat(64),
    };
    expect(() => migrationJournal(root, () => 0).write(entry)).toThrow(
      "Private file write made no progress",
    );
    expect(readdirSync(join(root, ".forge"))).toEqual([]);
    migrationJournal(root).write(entry);
    const file = join(root, ".forge", "remote-migrate.json");
    if (process.platform !== "win32")
      expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(migrationJournal(root).read()).toEqual(entry);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("a failed sync of the new journal directory stops the journal write", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-migration-journal-"));
  const create = spyOn(durableIO, "createPrivateDirectory").mockImplementation(
    (path) => {
      mkdirSync(path);
      throw Object.assign(new Error("injected sync failure"), { code: "EIO" });
    },
  );
  const entry = {
    sourceOrigin: "https://cloud.test",
    sourceProject: "proj",
    targetOrigin: "https://serve.test",
    targetProject: "proj",
    projectIdentity: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d",
    envelopeDigest: "a".repeat(64),
    activationDigest: "b".repeat(64),
  };
  try {
    expect(() => migrationJournal(root).write(entry)).toThrow(
      "injected sync failure",
    );
    expect(readdirSync(join(root, ".forge"))).toEqual([]);
    create.mockRestore();
    const sync = spyOn(durableIO, "syncParentDirectory");
    try {
      migrationJournal(root).write(entry);
      expect(sync.mock.calls.some(([path]) => path.endsWith(".forge"))).toBe(
        true,
      );
    } finally {
      sync.mockRestore();
    }
    expect(migrationJournal(root).read()).toEqual(entry);
  } finally {
    create.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("a migration journal removal failure is best effort", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-migration-journal-"));
  try {
    const file = join(root, ".forge", "remote-migrate.json");
    migrationJournal(root).write({
      sourceOrigin: "https://cloud.test",
      sourceProject: "proj",
      targetOrigin: "https://serve.test",
      targetProject: "proj",
      projectIdentity: "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d",
      envelopeDigest: "a".repeat(64),
      activationDigest: "b".repeat(64),
    });
    rmSync(file);
    mkdirSync(file);
    expect(() => removeMigrationJournal(root)).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
