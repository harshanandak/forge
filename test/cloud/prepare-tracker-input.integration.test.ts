import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as windowsAcl from "../../src/adapters/process/windows-acl.ts";
import {
  copyPrivateFile,
  securedFileOps,
  writePrivateFile,
} from "../../src/adapters/store-sqlite/file-ops.ts";
import * as sqlite from "../../src/adapters/store-sqlite/index.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { stateMigrations } from "../../src/core/state/migrations.ts";
import { version } from "../../src/version.ts";
import { digest } from "../../tools/import-source.ts";
import { convertV3 } from "../../tools/import-v3.ts";
import * as f from "./local-import.fixture.ts";

setDefaultTimeout(30_000);
const entry = new URL("../../tools/prepare-tracker-input.ts", import.meta.url);
const windows = process.platform === "win32";
const prefix = stateMigrations.slice(0, 8);

async function prepareTool() {
  expect(await Bun.file(entry).exists(), "the preparation helper exists").toBe(
    true,
  );
  const { prepare } = (await import(entry.href)) as {
    prepare: (options: {
      project: string;
      backup: string;
      manifest: string;
      out: string;
    }) => Promise<unknown>;
  };
  return prepare;
}

function fixture() {
  const source = f.source(6, false, false, undefined, prefix);
  const old = String(source.db.get("PRAGMA database_list")!.file);
  const root = realpathSync(dirname(old));
  const raw = join(root, "raw");
  const backup = join(raw, "backup.sqlite");
  const manifest = join(raw, "source.json");
  mkdirSync(raw, { mode: 0o700 });
  const guard = windows
    ? privateFileGuard(windowsAcl.windowsPrivateFiles())
    : undefined;
  guard?.directory(root, true);
  guard?.directory(raw, true);
  const ops = guard ? securedFileOps(guard) : undefined;
  copyPrivateFile(old, backup, ops);
  writePrivateFile(manifest, Buffer.from(JSON.stringify(source.manifest)), ops);
  return {
    root,
    backup,
    manifest,
    out: join(root, "retained"),
    project: "tracker",
    pinned: source.manifest,
  };
}

test("the CLI stamps the cloud project on a private upgraded input that the v3 importer accepts", async () => {
  const input = fixture();
  const result = Bun.spawnSync([
    process.execPath,
    fileURLToPath(entry),
    "--project",
    input.project,
    "--backup",
    input.backup,
    "--manifest",
    input.manifest,
    "--out",
    input.out,
  ]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const backup = join(input.out, "backup.sqlite");
  const manifest = join(input.out, "source.json");
  const report = join(input.out, "preparation.json");
  const hash = await digest(backup);
  expect(hash).not.toBe(input.pinned.sha256);
  expect(readdirSync(input.out).sort()).toEqual([
    "backup.sqlite",
    "preparation.json",
    "source.json",
  ]);
  const guard = windows
    ? privateFileGuard(windowsAcl.windowsPrivateFiles(), {
        protectDirectories: false,
      })
    : undefined;
  guard?.directory(input.out);
  if (!windows) expect(statSync(input.out).mode & 0o777).toBe(0o700);
  for (const file of [backup, manifest, report]) {
    guard?.file(file);
    if (!windows) expect(statSync(file).mode & 0o777).toBe(0o600);
  }
  const refusedOut = join(input.root, "converted");
  let ack: string;
  try {
    await convertV3({ backup, manifest, out: refusedOut });
    throw new Error("expected the left-behind acknowledgement refusal");
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error;
    expect(error.error.code).toBe("INPUT_INVALID");
    ack =
      (error.error.observed as { reason?: string } | undefined)?.reason ?? "";
  }
  expect(ack).toMatch(/^[a-f0-9]{64}$/);
  expect(existsSync(join(refusedOut, "left-behind.json"))).toBe(true);
  const { bundle } = await convertV3({
    backup,
    manifest,
    out: refusedOut,
    acknowledgeLeftBehind: ack,
  });
  expect(bundle.source.sha256).toBe(hash);
  expect(await digest(backup)).toBe(hash);
  expect(await digest(input.backup)).toBe(input.pinned.sha256);
  expect(readFileSync(input.manifest, "utf8")).toBe(
    JSON.stringify(input.pinned),
  );

  const db = f.database(backup, true);
  const records = Number(db.get("SELECT COUNT(*) AS n FROM state_records")!.n);
  const eventHighWaterMark = Number(
    db.get("SELECT MAX(sequence) AS n FROM state_events")!.n,
  );
  expect(db.all("SELECT id FROM state_migrations ORDER BY rowid")).toEqual(
    stateMigrations.map(({ id }) => ({ id })),
  );
  expect(JSON.parse(readFileSync(manifest, "utf8")) as unknown).toEqual({
    project: input.project,
    sha256: hash,
    at: input.pinned.at,
    records,
    eventHighWaterMark,
  });
  const preparation = JSON.parse(readFileSync(report, "utf8")) as {
    build: { version: string; commit: string; dirty: boolean };
  };
  expect(preparation).toMatchObject({
    rawSha256: input.pinned.sha256,
    upgradedSha256: hash,
    build: { version },
    appliedMigrations: stateMigrations.slice(prefix.length).map(({ id }) => id),
    reconciliation: {
      records: { before: input.pinned.records, after: records },
      eventHighWaterMark: {
        before: input.pinned.eventHighWaterMark,
        after: eventHighWaterMark,
      },
    },
  });
  expect(preparation.build.commit).toMatch(/^[a-f0-9]{40}$/);
  expect(typeof preparation.build.dirty).toBe("boolean");
});

test("the same backup prepared for two projects has distinct manifests", async () => {
  const prepare = await prepareTool();
  const input = fixture();
  const other = {
    ...input,
    project: "rehearsal",
    out: join(input.root, "other"),
  };
  await prepare(input);
  await prepare(other);
  for (const { out, project } of [input, other])
    expect(
      JSON.parse(readFileSync(join(out, "source.json"), "utf8")) as unknown,
    ).toMatchObject({ project });
});

test.skipIf(!windows)(
  "source parent and file ACLs are checked before the first SQLite open",
  async () => {
    const prepare = await prepareTool();
    const input = fixture();
    const native = windowsAcl.windowsPrivateFiles();
    const read = spyOn(native, "read");
    const acl = spyOn(windowsAcl, "windowsPrivateFiles").mockReturnValue(
      native,
    );
    const create = sqlite.createSqliteStore;
    const opened = spyOn(sqlite, "createSqliteStore").mockImplementation(
      (...args) => {
        const checked = read.mock.calls.map(([path]) => path);
        expect(checked).toContain(dirname(input.backup));
        expect(checked).toContain(input.backup);
        return create(...args);
      },
    );
    try {
      await prepare(input);
      expect(opened).toHaveBeenCalled();
    } finally {
      opened.mockRestore();
      acl.mockRestore();
    }
  },
);

test.each([
  "wrong hash",
  "sidecar",
  "hard-link alias",
  "symlink alias",
] as const)(
  "a %s is refused before SQLite opens and leaves no success manifest",
  async (bad) => {
    const prepare = await prepareTool();
    const input = fixture();
    if (bad === "wrong hash")
      writeFileSync(
        input.manifest,
        JSON.stringify({ ...input.pinned, sha256: "0".repeat(64) }),
      );
    if (bad === "sidecar") writeFileSync(input.backup + "-wal", "");
    if (bad === "hard-link alias")
      linkSync(input.backup, join(dirname(input.backup), "alias.sqlite"));
    if (bad === "symlink alias") {
      const alias = join(input.root, "alias");
      symlinkSync(dirname(input.backup), alias, "junction");
      input.backup = join(alias, "backup.sqlite");
    }
    const opened = spyOn(sqlite, "createSqliteStore");
    try {
      await expect(prepare(input)).rejects.toThrow();
      expect(opened).not.toHaveBeenCalled();
      expect(existsSync(join(input.out, "source.json"))).toBe(false);
      expect(await digest(input.backup)).toBe(input.pinned.sha256);
    } finally {
      opened.mockRestore();
    }
  },
);

test.each(["source folder", "backup file"] as const)(
  "a broadly accessible %s is refused before SQLite opens",
  async (entry) => {
    const prepare = await prepareTool();
    const input = fixture();
    const directory = entry === "source folder";
    const path = directory ? dirname(input.backup) : input.backup;
    if (windows) {
      const native = windowsAcl.windowsPrivateFiles();
      native.protect(
        path,
        "D:P(A;" +
          (directory ? "OICI" : "") +
          ";FA;;;" +
          native.sid +
          ")(A;;FR;;;WD)",
      );
    } else chmodSync(path, directory ? 0o755 : 0o644);
    const opened = spyOn(sqlite, "createSqliteStore");
    try {
      await expect(prepare(input)).rejects.toThrow();
      expect(opened).not.toHaveBeenCalled();
      expect(existsSync(join(input.out, "source.json"))).toBe(false);
    } finally {
      opened.mockRestore();
    }
  },
);

test("a raw backup change during the upgrade leaves no success manifest", async () => {
  const prepare = await prepareTool();
  const input = fixture();
  const create = sqlite.createSqliteStore;
  const opened = spyOn(sqlite, "createSqliteStore").mockImplementationOnce(
    (...args) => {
      appendFileSync(input.backup, Buffer.from([0]));
      return create(...args);
    },
  );
  try {
    await expect(prepare(input)).rejects.toThrow("Raw backup changed");
    expect(readdirSync(input.out)).toContain("preparation.json");
    expect(existsSync(join(input.out, "source.json"))).toBe(false);
  } finally {
    opened.mockRestore();
  }
});
