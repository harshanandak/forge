import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDeviceRecordStore } from "../../src/adapters/store-sqlite/index.ts";
import { prepareWindowsDevicePath } from "../../src/adapters/store-sqlite/windows-device-path.ts";
import type { PrivateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";

setDefaultTimeout(30_000);
test("closing a chain attempts every folder even if a close throws", () => {
  const work = mkdtempSync(join(tmpdir(), "forge-close-chain-"));
  const held: string[] = [];
  const closed: string[] = [];
  const security: PrivateFileGuard = {
    directory() {},
    file() {},
    inspectDeviceDirectory(path) {
      held.push(path);
      return {
        realPath: path,
        safe: () => true,
        close() {
          closed.push(path);
          if (path === work) throw new Error("close");
        },
      };
    },
  };
  try {
    const prepared = prepareWindowsDevicePath(work, security, false);
    expect(() => prepared.close()).toThrow();
    expect(closed).toEqual(held.toReversed());
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("device filesystem probe failure refuses before any store file opens", async () => {
  const { createSqliteStore } =
    await import("../../src/adapters/store-sqlite/index.ts");
  const work = mkdtempSync(join(tmpdir(), "forge-probe-failure-"));
  const path = join(work, "records.sqlite");
  let opens = 0;
  try {
    const result = await createSqliteStore(
      work,
      {
        filesystem: {
          platform: "win32",
          statfs: () => ({ type: 0 }),
          realpath() {
            throw new Error("probe failed");
          },
        },
        step() {
          opens++;
        },
      },
      true,
    ).open({ path, readOnly: false });
    if (result.ok) await result.handle.close();
    expect(result).toMatchObject({
      ok: false,
      unavailable: { kind: "unavailable" },
    });
    expect(opens).toBe(0);
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

for (const appears of [false, true])
  test(`read-only missing tail ${appears ? "appearing" : "remaining absent"} never reaches record admission`, async () => {
    const work = mkdtempSync(join(tmpdir(), "forge-read-admission-"));
    const intermediate = join(work, "intermediate");
    const root = join(intermediate, "device");
    let recordOpens = 0;
    let unsafeChecks = 0;
    const security: PrivateFileGuard = {
      directory() {
        recordOpens++;
      },
      file() {
        recordOpens++;
      },
      inspectDeviceDirectory(path) {
        return {
          realPath: path,
          safe() {
            if (path === intermediate) {
              unsafeChecks++;
              return false;
            }
            return true;
          },
          close() {},
        };
      },
    };
    try {
      const result = await openDeviceRecordStore(
        join(root, "records.sqlite"),
        true,
        () => security,
        false,
        (...args) => {
          const prepared = prepareWindowsDevicePath(...args);
          if (appears) {
            mkdirSync(root, { recursive: true, mode: 0o700 });
            writeFileSync(join(root, "records.sqlite"), "unvalidated", {
              mode: 0o600,
            });
          }
          return prepared;
        },
      );
      if (result?.ok) await result.handle.close();
      if (appears)
        expect(result).toMatchObject({
          ok: false,
          unavailable: { kind: "unavailable" },
        });
      else expect(result).toBeUndefined();
      expect(recordOpens).toBe(0);
      expect(unsafeChecks).toBe(0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

for (const earlier of [false, true])
  test(`cleanup attempts every held folder and preserves ${earlier ? "refusal" : "typed failure"}`, async () => {
    const work = mkdtempSync(join(tmpdir(), "forge-cleanup-result-"));
    const held: string[] = [];
    const closed: string[] = [];
    const security: PrivateFileGuard = {
      directory() {},
      file() {},
      inspectDeviceDirectory(path) {
        held.push(path);
        return {
          realPath: path,
          safe: () => !(earlier && path === work),
          close() {
            closed.push(path);
            if (path === work) throw new Error("close failed");
          },
        };
      },
    };
    try {
      const result = await openDeviceRecordStore(
        join(work, "missing", "records.sqlite"),
        true,
        () => security,
        false,
        prepareWindowsDevicePath,
      );
      expect(result).toMatchObject({
        ok: false,
        unavailable: { kind: "unavailable" },
      });
      expect(closed).toEqual(held.toReversed());
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

for (const earlier of [false, true])
  test(`store directory close failure is typed and preserves ${earlier ? "the earlier error" : "the close error"}`, async () => {
    const { createSqliteStore } =
      await import("../../src/adapters/store-sqlite/index.ts");
    const work = mkdtempSync(join(tmpdir(), "forge-leaf-close-"));
    let closes = 0;
    try {
      const result = await createSqliteStore(
        work,
        {
          security: {
            directory() {},
            file() {},
            holdDirectory: () => () => {
              closes++;
              throw new Error("leaf close");
            },
          },
          step(name) {
            if (earlier && name === "connected")
              throw new Error("original failure");
          },
        },
        true,
      ).open({ path: join(work, "records.sqlite"), readOnly: false });
      expect(result).toMatchObject({
        ok: false,
        unavailable: { kind: "unavailable" },
      });
      if (!result.ok)
        expect(result.unavailable.reason).toContain(
          earlier ? "original failure" : "directory handle",
        );
      expect(closes).toBe(1);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

for (const fault of [
  "open",
  "metadata",
  "owner",
  "dacl",
  "final path",
  "malformed descriptor",
])
  test(`native ${fault} failure is unavailable and releases the whole chain`, async () => {
    const { inspectWindowsDirectory } =
      await import("../../src/adapters/process/windows-folder.ts");
    const { privateFileGuard } =
      await import("../../src/adapters/store-sqlite/private-files.ts");
    const work = mkdtempSync(join(tmpdir(), "forge-native-result-"));
    const opened: string[] = [];
    const closed: string[] = [];
    let fileOpens = 0;
    const sid = "S-1-5-21-123";
    const security = privateFileGuard({
      sid,
      owner: () => sid,
      read: () => {
        fileOpens++;
        return "";
      },
      protect() {},
      inspectDirectory(path) {
        const entry = lstatSync(path, { bigint: true });
        const folder = inspectWindowsDirectory(path, {
          open(name) {
            if (path === work && fault === "open") return -1n;
            opened.push(name);
            return name;
          },
          information(_handle, bytes) {
            bytes.writeUInt32LE(0x10);
            return !(path === work && fault === "metadata");
          },
          finalPath(_handle, bytes) {
            bytes.write(path, "utf16le");
            return path === work && fault === "final path" ? 0 : path.length;
          },
          security() {
            if (path === work && (fault === "owner" || fault === "dacl"))
              throw new Error(fault);
            return {
              owner: sid,
              descriptor:
                path === work && fault === "malformed descriptor"
                  ? "malformed"
                  : `D:P(A;OICI;FA;;;${sid})`,
            };
          },
          close(handle) {
            closed.push(String(handle));
          },
        });
        return { ...folder, dev: entry.dev, ino: entry.ino };
      },
    });
    try {
      const result = await openDeviceRecordStore(
        join(work, "missing", "records.sqlite"),
        false,
        () => security,
        false,
        prepareWindowsDevicePath,
      );
      expect(result).toMatchObject({
        ok: false,
        unavailable: { kind: "unavailable" },
      });
      expect(closed).toEqual(opened.toReversed());
      expect(fileOpens).toBe(0);
      expect(existsSync(join(work, "missing"))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

test("the complete ancestor chain remains held until SQLite connects", async () => {
  const work = mkdtempSync(join(tmpdir(), "forge-chain-connect-"));
  const opened: string[] = [];
  const events: string[] = [];
  const security: PrivateFileGuard = {
    directory() {},
    file() {},
    inspectDeviceDirectory(path) {
      opened.push(path);
      return {
        realPath: path,
        safe: () => true,
        close() {
          events.push(path);
        },
      };
    },
  };
  try {
    const result = await openDeviceRecordStore(
      join(work, "records.sqlite"),
      false,
      () => security,
      false,
      prepareWindowsDevicePath,
      {
        step(name) {
          if (name === "connected") {
            expect(events).toEqual([]);
            events.push("connected");
          }
        },
      },
    );
    expect(result?.ok).toBe(true);
    if (result?.ok) await result.handle.close();
    expect(opened.length).toBeGreaterThan(1);
    expect(events).toEqual(["connected", ...opened.toReversed()]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
