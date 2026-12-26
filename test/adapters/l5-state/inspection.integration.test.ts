import { closeWithoutSidecars } from "./closed-wal.fixture.ts";
import { expect, spyOn, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createAssembly, localContext } from "#built-assembly";
import {
  createSqliteStore,
  loadBinding,
} from "../../../src/adapters/store-sqlite/index.ts";
import { verifyProjectOwner } from "../../../src/assembly/levels.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { gitExecutable } from "../../../tools/git-executable.ts";
import { request } from "../../contract/lib/fixtures.ts";
import {
  assertUnchanged,
  inspectRecoveryStore,
  withRecoveryStore,
} from "../../node-fixtures/state/inspection.fixture.ts";

import { ForgeFailure } from "../../../src/contract/failure.ts";
import { NewerStoreError } from "../../../src/core/state/migrations.ts";

import { privateFileGuard } from "../../../src/adapters/store-sqlite/private-files.ts";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";

const security =
  process.platform === "win32"
    ? privateFileGuard(windowsPrivateFiles())
    : undefined;
const api = {
  LocalState,
  verifyProjectOwner,
  connect: await loadBinding(),
  privateDirectory: (path: string) => security?.directory(path),
};

for (const [label, recovery, own] of [
  [
    "a foreign store with a hot rollback journal is refused with database and journal bytes unchanged",
    "journal",
    false,
  ],
  [
    "a foreign WAL store with committed frames is refused with database and WAL bytes unchanged and no SHM created",
    "wal",
    false,
  ],
  [
    "an own store with a hot journal is admitted and recovered",
    "journal",
    true,
  ],
  ["an own WAL store is admitted and converted", "wal", true],
] as const)
  test(label, () => inspectRecoveryStore(api, recovery, own), 30_000);

test("writable inspection admits the committed store after a peer releases write authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-inspection-commit-"));
  const path = join(root, "state.sqlite");
  try {
    writeFileSync(path, "");
    const writer = api.connect(path, false);
    try {
      writer.exec(
        "PRAGMA journal_mode=DELETE; CREATE TABLE claims (id INTEGER); INSERT INTO claims VALUES (1); BEGIN IMMEDIATE; UPDATE claims SET id=2",
      );
      expect(existsSync(path + "-journal")).toBe(true);
      let committed = false;
      const commit = () => {
        if (committed) return;
        writer.exec("COMMIT");
        committed = true;
      };
      const store = createSqliteStore(root, {
        fs: {
          platform: "linux",
          openSync: () => 123,
          fsyncSync() {},
          closeSync() {},
          renameSync() {},
          security: {
            directory(name, created) {
              if (created && name.includes(".forge-inspect-")) commit();
            },
            file() {},
          },
        },
      });
      const result = await store.open({
        path,
        readOnly: false,
        guard() {
          commit();
          return () => {};
        },
        verifyExisting(db) {
          expect(Number(db.get("SELECT id FROM claims")?.id)).toBe(2);
        },
      });
      if (!result.ok) throw new Error(result.unavailable.reason);
      await result.handle.close();
      expect(committed).toBe(true);
      expect(existsSync(path + "-journal")).toBe(false);
    } finally {
      writer.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("fresh nested assembly refuses a foreign WAL store using the checkout manifest", async () => {
  await withRecoveryStore(
    api,
    "wal",
    false,
    async (path, checkout) => {
      execFileSync(gitExecutable(), ["-C", checkout, "init", "-q"], {
        windowsHide: true,
      });
      const root = join(checkout, "nested");
      const deviceRoot = join(checkout, "device");
      mkdirSync(deviceRoot);
      writeFileSync(
        join(root, ".forge/config.yaml"),
        JSON.stringify({
          schemaVersion: "forge.config/1",
          blocks: { work: { source: { builtin: "forge/work" } } },
        }),
      );
      const assembly = await createAssembly({ root, deviceRoot });
      try {
        await assertUnchanged(path, "wal", async () => {
          const result = await assembly.catalog.invoke(
            request(
              "issue.create",
              {
                title: "foreign store",
                kind: "task",
              },
              localContext(assembly, { kind: "human", id: "fixture" }),
            ),
          );
          expect(result).toMatchObject({
            ok: false,
            error: { code: "PROJECT_ID_CONFLICT" },
          });
        });
      } finally {
        await assembly.close();
      }
    },
    true,
  );
}, 30_000);

for (const phase of ["copy", "authority"] as const)
  test(`inspection refuses a WAL checkpoint during ${phase} before changing foreign durability`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-inspection-checkpoint-"));
    const path = join(root, "state.sqlite");
    const opened = await createSqliteStore(root).open({
      path,
      readOnly: false,
    });
    if (!opened.ok) throw new Error(opened.unavailable.reason);
    opened.handle.value.exec(
      "CREATE TABLE identity (id TEXT); INSERT INTO identity VALUES ('own')",
    );
    await opened.handle.close();
    const writer = api.connect(path, false);
    let closed = false;
    let inAuthority = false;
    let copiedUnderAuthority = false;
    const checkpoint = () => {
      expect(existsSync(path + "-wal")).toBe(true);
      if (phase === "authority")
        writer.exec("UPDATE identity SET id='foreign'");
      writer.close();
      closed = true;
      expect(existsSync(path + "-wal")).toBe(false);
    };
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      writer.exec(
        phase === "copy"
          ? "UPDATE identity SET id='foreign'"
          : "UPDATE identity SET id='own'",
      );
      const before = readFileSync(path);
      let copied = false;
      const store = createSqliteStore(root, {
        fs: {
          platform: "linux",
          openSync: () => 123,
          fsyncSync() {},
          closeSync() {},
          renameSync() {},
          security: {
            directory(_name, created) {
              if (inAuthority && created) copiedUnderAuthority = true;
            },
            file(name) {
              if (
                phase === "copy" &&
                name.includes(".forge-inspect-") &&
                !copied
              ) {
                copied = true;
                checkpoint();
              }
            },
          },
        },
      });
      const result = await store.open({
        path,
        readOnly: false,
        guard() {
          inAuthority = true;
          if (phase === "authority") checkpoint();
          return () => {
            inAuthority = false;
          };
        },
        verifyExisting(db) {
          if (db.get("SELECT id FROM identity")?.id !== "own")
            throw new ForgeFailure({
              code: "PROJECT_ID_CONFLICT",
              message: "foreign",
              retry: "never",
            });
        },
      });
      if (result.ok) await result.handle.close();
      expect(closed).toBe(true);
      expect(copiedUnderAuthority).toBe(phase === "copy");
      expect(readFileSync(path)).not.toEqual(before);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.unavailable.reason).toContain("changed");
      renameSync(path, path + ".released");
      renameSync(path + ".released", path);
      const reader = api.connect(path, true);
      const statement = reader.prepare("PRAGMA journal_mode");
      try {
        expect(statement.get()).toMatchObject({
          journal_mode: "wal",
        });
      } finally {
        statement.finalize?.();
        reader.close();
      }
    } finally {
      if (!closed) writer.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

for (const mode of ["read-only", "WAL copy"] as const)
  test(`inspection discards a ${mode} refusal when the live store changes`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-inspection-refusal-"));
    const path = join(root, "state.sqlite");
    const source = join(root, "source.sqlite");
    const replacement = join(root, "replacement.sqlite");
    try {
      for (const name of [source, replacement]) {
        writeFileSync(name, "");
        const seed = api.connect(name, false);
        try {
          seed.exec(
            "PRAGMA journal_mode=DELETE; CREATE TABLE identity (project TEXT); INSERT INTO identity VALUES ('own')",
          );
          if (name === replacement) continue;
          if (mode === "WAL copy")
            seed.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
          seed.exec("UPDATE identity SET project='foreign'");
          copyFileSync(source, path);
          if (mode === "WAL copy") copyFileSync(source + "-wal", path + "-wal");
        } finally {
          seed.close();
        }
      }

      utimesSync(path, 1, 1);
      let rejectedProject: unknown;
      const result = await createSqliteStore(root).open({
        path,
        readOnly: false,
        verifyExisting(db) {
          rejectedProject = db.get("SELECT project FROM identity")?.project;
          if (mode === "WAL copy") {
            renameSync(path, path + ".previous");
            renameSync(path + "-wal", path + ".previous-wal");
            renameSync(replacement, path);
          } else {
            const writer = api.connect(path, false);
            try {
              writer.exec("UPDATE identity SET project='own'");
            } finally {
              writer.close();
            }
          }
          throw new ForgeFailure({
            code: "PROJECT_ID_CONFLICT",
            message:
              "Store project foreign does not match expected project own",
            retry: "never",
          });
        },
      });
      if (result.ok) await result.handle.close();
      expect(rejectedProject).toBe("foreign");
      expect(result).toMatchObject({
        ok: false,
        unavailable: {
          reason:
            "StoreRestoringError: Store changed during inspection; reopen required",
        },
      });
      const live = api.connect(path, true);
      try {
        const statement = live.prepare("SELECT project FROM identity");
        try {
          expect(statement.get()).toMatchObject({ project: "own" });
        } finally {
          statement.finalize?.();
        }
      } finally {
        live.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

for (const stamp of ["stable", "unreadable"] as const)
  test(`inspection preserves its failure when the snapshot stamp is ${stamp}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-inspection-")));
    const path = join(root, "state.sqlite");
    const bytes = Buffer.from("corrupt SQLite database");
    writeFileSync(path, bytes);
    const lstat = nodeFs.lstatSync;
    const failure = new Error("inspection copy failed");
    const cleanup = new Error("inspection cleanup failed");
    let failed = false;
    let rereads = 0;
    const stat = spyOn(nodeFs, "lstatSync").mockImplementation(((
      name: string,
      options?: Parameters<typeof lstat>[1],
    ) => {
      if (failed && name === path) {
        rereads++;
        if (stamp === "unreadable") throw new Error("stamp reread failed");
      }
      return lstat(name, options);
    }) as typeof lstat);
    try {
      const store = createSqliteStore(root, {
        fs: {
          platform: "linux",
          openSync() {
            if (failed) throw cleanup;
            return 123;
          },
          fsyncSync() {},
          closeSync() {},
          renameSync() {},
          security: {
            directory() {},
            file(name) {
              if (name === path) return;
              failed = true;
              throw failure;
            },
          },
        },
      });
      const result = await store.open({
        path,
        readOnly: false,
        verifyExisting() {},
      });
      if (result.ok) await result.handle.close();
      expect(failed).toBe(true);
      expect(rereads).toBe(1);
      expect(failure.cause).toBe(cleanup);
      expect(result).toMatchObject({
        ok: false,
        unavailable: {
          reason: "Store could not be inspected; reopen required",
        },
      });
      expect(readFileSync(path)).toEqual(bytes);
    } finally {
      stat.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

for (const refusal of [
  new ForgeFailure({
    code: "PROJECT_ID_CONFLICT",
    message: "foreign",
    retry: "never",
  }),
  new NewerStoreError("013_store_generation", "014_fixture"),
])
  test(`inspection preserves ${refusal.name} when cleanup sync fails`, async () => {
    await withRecoveryStore(api, "wal", false, async (path) => {
      const cleanup = new Error("injected cleanup sync failure");
      let verified = false;
      const store = createSqliteStore(join(path, ".."), {
        fs: {
          platform: "linux",
          openSync() {
            if (verified) throw cleanup;
            return 123;
          },
          fsyncSync() {},
          closeSync() {},
          renameSync() {},
        },
      });
      await expect(
        store.open({
          path,
          readOnly: false,
          verifyExisting(db) {
            db.all("SELECT * FROM state_migrations");
            verified = true;
            throw refusal;
          },
        }),
      ).rejects.toBe(refusal);
      expect(refusal.cause).toBe(cleanup);
    });
  }, 30_000);

for (const phase of ["acl", "sync"] as const)
  test(`inspection removes its private directory after ${phase} preparation fails`, async () => {
    await withRecoveryStore(api, "wal", false, async (path) => {
      let directory: string | undefined;
      const fail = () => {
        throw new Error("injected directory preparation failure");
      };
      const store = createSqliteStore(join(path, ".."), {
        fs: {
          platform: "linux",
          security: {
            directory(name, created) {
              if (created && name.includes(".forge-inspect-")) {
                directory = name;
                if (phase === "acl") fail();
              }
            },
            file() {},
          },
          openSync() {
            if (directory && phase === "sync") fail();
            return 123;
          },
          fsyncSync() {},
          closeSync() {},
          renameSync() {},
        },
      });
      const result = await store.open({
        path,
        readOnly: false,
        verifyExisting() {},
      });
      if (result.ok) await result.handle.close();
      expect(result.ok).toBe(false);
      expect(directory).toBeDefined();
      expect(existsSync(directory!)).toBe(false);
    });
  }, 30_000);

for (const mode of ["DELETE", "WAL"])
  test(`inspection detects a same-size ${mode} commit with restored timestamps`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-inspection-tick-"));
    const path = join(root, "state.sqlite");
    const file = mode === "WAL" ? path + "-wal" : path;
    writeFileSync(path, "");
    const seed = api.connect(path, false);
    try {
      seed.exec(
        `PRAGMA journal_mode=${mode}; CREATE TABLE identity (id TEXT); INSERT INTO identity VALUES ('own')`,
      );
      if (mode === "WAL")
        seed.exec(
          "PRAGMA wal_checkpoint(RESTART); UPDATE identity SET id='one'",
        );
      const stamp = () => {
        utimesSync(file, 1700000000, 1700000000);
        const { dev, ino, size, mtimeNs } = nodeFs.statSync(file, {
          bigint: true,
        });
        return { dev, ino, size, mtimeNs };
      };
      const before = stamp();
      let committed: ReturnType<typeof stamp> | undefined;
      const result = await createSqliteStore(root, {
        step(phase) {
          if (phase !== "connected") return;
          seed.exec("UPDATE identity SET id='bad'");
          committed = stamp();
        },
      }).open({
        path,
        readOnly: false,
        verifyExisting(db) {
          expect(db.get("SELECT id FROM identity")?.id).not.toBe("bad");
        },
      });
      if (result.ok) await result.handle.close();
      expect(committed).toEqual(before);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.unavailable.reason).toContain("changed");
    } finally {
      seed.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

for (const race of ["removed", "truncated", "short counter"])
  test(`inspection reports a change when the WAL or counter is unstable: ${race}`, async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "forge-inspection-race-")),
    );
    const path = join(root, "state.sqlite");
    writeFileSync(path, "");
    const seed = api.connect(path, false);
    seed.exec("PRAGMA journal_mode=WAL; CREATE TABLE identity (id TEXT)");
    let connected = false;
    let injected = false;
    const lstat = nodeFs.lstatSync;
    const read = nodeFs.readSync;
    const stat = spyOn(nodeFs, "lstatSync").mockImplementation(((
      name: string,
      options?: Parameters<typeof lstat>[1],
    ) => {
      const file = lstat(name, options);
      if (
        connected &&
        !injected &&
        name === path + "-wal" &&
        race !== "short counter"
      ) {
        injected = true;
        if (race === "removed") seed.close();
        else seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      }
      return file;
    }) as typeof lstat);
    const reader = spyOn(nodeFs, "readSync").mockImplementation(((
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      if (
        connected &&
        race === "short counter" &&
        position === 24 &&
        length === 4
      ) {
        injected = true;
        return read(fd, buffer, offset, 3, position);
      }
      return read(fd, buffer, offset, length, position);
    }) as typeof read);
    try {
      const result = await createSqliteStore(root, {
        step(phase) {
          if (phase === "connected") connected = true;
        },
      }).open({ path, readOnly: false, verifyExisting() {} });
      if (result.ok) await result.handle.close();
      expect(injected).toBe(true);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.unavailable.reason).toContain("changed");
    } finally {
      reader.mockRestore();
      stat.mockRestore();
      if (!injected || race !== "removed") seed.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

for (const changed of [false, true])
  test(`inspection ${changed ? "refuses" : "admits"} the store after the connected hook`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-inspection-connected-"));
    const path = join(root, "state.sqlite");
    const seed = await createSqliteStore(root).open({ path, readOnly: false });
    if (!seed.ok) throw new Error(seed.unavailable.reason);
    try {
      seed.handle.value.exec(
        "CREATE TABLE identity (id TEXT); INSERT INTO identity VALUES ('own')",
      );
    } finally {
      await seed.handle.close();
    }
    let connected = false;
    try {
      const result = await createSqliteStore(root, {
        step(phase) {
          if (phase !== "connected") return;
          connected = true;
          if (!changed) return;
          const writer = api.connect(path, false);
          try {
            writer.exec("UPDATE identity SET id='foreign'");
          } finally {
            writer.close();
          }
        },
      }).open({
        path,
        readOnly: false,
        verifyExisting(db) {
          expect(db.get("SELECT id FROM identity")?.id).toBe("own");
        },
      });
      if (result.ok) await result.handle.close();
      expect(connected).toBe(true);
      expect(result.ok).toBe(!changed);
      if (!result.ok) expect(result.unavailable.reason).toContain("changed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

for (const phase of ["directory", "copy"] as const)
  test(`inspection hides absolute paths from ${phase} filesystem failures`, async () => {
    await withRecoveryStore(api, "wal", false, async (path) => {
      let directory: string | undefined;
      const result = await createSqliteStore(join(path, ".."), {
        fs: {
          platform: "linux",
          openSync: () => 123,
          fsyncSync() {},
          closeSync() {},
          renameSync() {},
          security: {
            directory(name, created) {
              if (!created || !name.includes(".forge-inspect-")) return;
              directory = name;
              if (phase === "directory") readFileSync(join(name, "missing"));
              else rmSync(path);
            },
            file() {},
          },
        },
      }).open({ path, readOnly: false, verifyExisting() {} });
      if (result.ok) await result.handle.close();
      expect(directory).toBeDefined();
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(path);
      expect(JSON.stringify(result)).not.toContain(directory!);
      if (!result.ok)
        expect(result.unavailable.reason).not.toMatch(/(?:[A-Za-z]:[\\/]|\/)/);
      expect(existsSync(directory!)).toBe(false);
    });
  }, 30_000);

test("verification preserves the explicit initialization instruction for an empty existing store", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-inspection-empty-"));
  const path = join(root, "state.sqlite");
  writeFileSync(path, "");
  let verified = false;
  try {
    const result = await createSqliteStore(root).open({
      path,
      readOnly: false,
      verifyExisting() {
        verified = true;
      },
    });
    if (result.ok) await result.handle.close();
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.unavailable.reason).toContain(
        "explicit initialization required",
      );
    expect(verified).toBe(false);
    expect(readFileSync(path)).toHaveLength(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

for (const drift of [
  "own",
  "own-inspection",
  "foreign",
  "newer",
  "replaced",
] as const)
  test(`authority revalidation ${drift.startsWith("own") ? "admits" : "refuses"} ${drift} changes without a copy`, async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-inspection-revalidate-"));
    const path = join(root, "state.sqlite");
    const replacement = join(root, "replacement.sqlite");
    let inAuthority = false;
    let copiedUnderAuthority = false;
    let verified = 0;
    let afterWrite: Buffer | undefined;
    const newer = new NewerStoreError("013_store_generation", "014_fixture");
    try {
      for (const name of [path, replacement]) {
        writeFileSync(name, "");
        const seed = api.connect(name, false);
        try {
          seed.exec(
            "CREATE TABLE identity (project TEXT, store TEXT, payload TEXT); INSERT INTO identity VALUES ('own', 'same', 'before')",
          );
        } finally {
          seed.close();
        }
      }
      const commit = () => {
        const writer = api.connect(path, false);
        try {
          writer.exec(
            drift === "foreign"
              ? "UPDATE identity SET project='foreign'"
              : "UPDATE identity SET payload='after'",
          );
        } finally {
          writer.close();
        }
        afterWrite = readFileSync(path);
      };
      const opening = createSqliteStore(root, {
        fs: {
          platform: "linux",
          openSync: () => 123,
          fsyncSync() {},
          closeSync() {},
          renameSync() {},
          security: {
            directory(_name, created) {
              if (inAuthority && created) copiedUnderAuthority = true;
            },
            file() {},
          },
        },
      }).open({
        path,
        readOnly: false,
        guard() {
          inAuthority = true;
          if (drift === "replaced") {
            renameSync(path, path + ".previous");
            renameSync(replacement, path);
            afterWrite = readFileSync(path);
          } else if (drift !== "own-inspection") {
            commit();
          }
          return () => {
            inAuthority = false;
          };
        },
        verifyExisting(db) {
          verified++;
          const identity = db.get(
            "SELECT project, store, payload FROM identity",
          );
          if (identity?.project !== "own" || identity.store !== "same")
            throw new ForgeFailure({
              code: "PROJECT_ID_CONFLICT",
              message:
                "Store project foreign does not match expected project own",
              retry: "never",
            });
          if (drift === "newer" && identity.payload === "after") throw newer;
          if (drift === "own") expect(identity.payload).toBe("after");
          if (drift === "own-inspection" && verified === 1) commit();
        },
      });
      if (drift === "foreign")
        await expect(opening).rejects.toMatchObject({
          error: {
            code: "PROJECT_ID_CONFLICT",
            message:
              "Store project foreign does not match expected project own",
            retry: "never",
          },
        });
      else if (drift === "newer") await expect(opening).rejects.toBe(newer);
      else {
        const result = await opening;
        if (result.ok) await result.handle.close();
        expect(result.ok).toBe(drift.startsWith("own"));
        if (!result.ok)
          expect(result.unavailable.reason).toContain("StoreRestoringError");
      }
      if (drift === "own") expect(verified).toBe(1);
      if (drift === "own-inspection") expect(verified).toBe(2);
      expect(copiedUnderAuthority).toBe(false);
      expect(inAuthority).toBe(false);
      if (afterWrite === undefined) throw new Error("Authority did not run");
      expect(readFileSync(path).equals(afterWrite)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

test("inspection detects a same-size closed-WAL commit with restored timestamps in chunks", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-wal-closed-")));
  const path = join(root, "state.sqlite");
  writeFileSync(path, "");
  const seed = api.connect(path, false);
  try {
    seed.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE identity (id TEXT); INSERT INTO identity VALUES ('own'); CREATE TABLE padding (data BLOB); INSERT INTO padding VALUES (zeroblob(300000))",
    );
  } finally {
    closeWithoutSidecars(path, seed);
  }
  const read = nodeFs.readSync;
  let maxLength = 0;
  let tracking = false;
  const reader = spyOn(nodeFs, "readSync").mockImplementation(((
    fd: number,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ) => {
    if (tracking && length > maxLength) maxLength = length;
    return read(fd, buffer, offset, length, position);
  }) as typeof read);
  try {
    expect(existsSync(path + "-wal")).toBe(false);
    const stamp = () => {
      const was = tracking;
      tracking = false;
      try {
        utimesSync(path, 1700000000, 1700000000);
        const { dev, ino, size, mtimeNs } = nodeFs.statSync(path, {
          bigint: true,
        });
        const header = readFileSync(path).subarray(0, 28);
        return {
          dev,
          ino,
          size,
          mtimeNs,
          format: [header[18], header[19]],
          counter: header.readUInt32BE(24),
        };
      } finally {
        tracking = was;
      }
    };
    const before = stamp();
    expect(before.format).toEqual([2, 2]);
    expect(before.size).toBeGreaterThan(256n * 1024n);
    let committed: ReturnType<typeof stamp> | undefined;
    tracking = true;
    const result = await createSqliteStore(root).open({
      path,
      readOnly: false,
      verifyExisting(db) {
        expect(db.get("SELECT id FROM identity")?.id).toBe("own");
        if (committed !== undefined) return;
        const writer = api.connect(path, false);
        try {
          writer.exec("UPDATE identity SET id='bad'");
        } finally {
          closeWithoutSidecars(path, writer);
        }
        expect(existsSync(path + "-wal")).toBe(false);
        committed = stamp();
      },
    });
    tracking = false;
    if (result.ok) await result.handle.close();
    expect(committed).toEqual(before);
    expect(maxLength).toBeGreaterThan(65536);
    expect(maxLength).toBeLessThanOrEqual(256 * 1024);
    expect(maxLength).toBeLessThan(Number(before.size));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.unavailable.reason).toContain("changed");
    const live = api.connect(path, true);
    try {
      const mode = live.prepare("PRAGMA journal_mode");
      try {
        expect(mode.get()).toMatchObject({ journal_mode: "wal" });
      } finally {
        mode.finalize?.();
      }
    } finally {
      live.close();
    }
  } finally {
    reader.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("inspection does not read past the SQLite header for a DELETE store", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-delete-reads-")));
  const path = join(root, "state.sqlite");
  writeFileSync(path, "");
  const seed = api.connect(path, false);
  try {
    seed.exec(
      "PRAGMA journal_mode=DELETE; CREATE TABLE payload (data BLOB); INSERT INTO payload VALUES (zeroblob(262144))",
    );
  } finally {
    seed.close();
  }
  const reads: { position: number | null; length: number; bytes: number }[] =
    [];
  const read = nodeFs.readSync;
  let reader: ReturnType<typeof spyOn<typeof nodeFs, "readSync">> | undefined;
  try {
    expect(nodeFs.statSync(path).size).toBeGreaterThan(256 * 1024);
    expect([...readFileSync(path).subarray(18, 20)]).toEqual([1, 1]);
    reader = spyOn(nodeFs, "readSync").mockImplementation(((
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      const bytes = read(fd, buffer, offset, length, position);
      reads.push({ position, length, bytes });
      return bytes;
    }) as typeof read);
    const result = await createSqliteStore(root).open({
      path,
      readOnly: false,
      verifyExisting(db) {
        expect(Number(db.get("SELECT length(data) AS n FROM payload")?.n)).toBe(
          262144,
        );
      },
    });
    reader.mockRestore();
    reader = undefined;
    if (result.ok) await result.handle.close();
    expect(result.ok).toBe(true);
    expect(reads.length).toBeGreaterThan(0);
    for (const entry of reads) {
      expect(entry.position).not.toBeNull();
      expect((entry.position ?? 0) + entry.length).toBeLessThanOrEqual(100);
    }
    expect(
      reads.reduce((sum, entry) => sum + entry.bytes, 0),
    ).toBeLessThanOrEqual(200);
  } finally {
    reader?.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

for (const race of ["short read", "size growth"] as const)
  test(`inspection counts a closed WAL store as changed on main-file hash ${race}`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "forge-wal-race-")));
    const path = join(root, "state.sqlite");
    writeFileSync(path, "");
    const seed = api.connect(path, false);
    try {
      seed.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE identity (id TEXT); INSERT INTO identity VALUES ('own')",
      );
    } finally {
      closeWithoutSidecars(path, seed);
    }
    let active = false;
    let injected = false;
    const read = nodeFs.readSync;
    const reader = spyOn(nodeFs, "readSync").mockImplementation(((
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      if (active && !injected && position === 0 && length > 100) {
        injected = true;
        if (race === "short read") return 0;
        const bytes = read(fd, buffer, offset, length, position);
        const { atime, mtime } = nodeFs.statSync(path);
        nodeFs.appendFileSync(path, Buffer.alloc(4096));
        nodeFs.utimesSync(path, atime, mtime);
        return bytes;
      }
      return read(fd, buffer, offset, length, position);
    }) as typeof read);
    try {
      expect(existsSync(path + "-wal")).toBe(false);
      const result = await createSqliteStore(root).open({
        path,
        readOnly: false,
        verifyExisting() {
          active = true;
        },
      });
      if (result.ok) await result.handle.close();
      expect(injected).toBe(true);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.unavailable.reason).toContain("changed");
    } finally {
      reader.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
