import { inspectWindowsDirectory } from "../../src/adapters/process/windows-folder.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { withDirectory, directoryGuard } from "../fixtures/device-directory.ts";
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createSqliteStore,
  openDeviceRecordStore,
} from "../../src/adapters/store-sqlite/index.ts";
import { prepareWindowsDevicePath } from "../../src/adapters/store-sqlite/windows-device-path.ts";
import type { PrivateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";

setDefaultTimeout(30_000);
test(
  "closing a chain attempts every folder even if a close throws",
  withDirectory((work) => {
    const held: string[] = [];
    const closed: string[] = [];
    const security = directoryGuard((path) => {
      held.push(path);
      return {
        close() {
          closed.push(path);
          if (path === work) throw new Error("close");
        },
      };
    });
    const prepared = prepareWindowsDevicePath(work, security, false);
    expect(() => prepared.close()).toThrow();
    expect(closed).toEqual(held.toReversed());
  }),
);

test(
  "device filesystem probe failure refuses before any store file opens",
  withDirectory(async (work) => {
    const path = join(work, "records.sqlite");
    let opens = 0;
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
  }),
);

for (const appears of [false, true])
  test(
    `read-only missing tail ${appears ? "appearing" : "remaining absent"} never reaches record admission`,
    withDirectory(async (work) => {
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
    }),
  );

for (const earlier of [false, true])
  test(
    `cleanup attempts every held folder and preserves ${earlier ? "refusal" : "typed failure"}`,
    withDirectory(async (work) => {
      const held: string[] = [];
      const closed: string[] = [];
      const security = directoryGuard((path) => {
        held.push(path);
        return {
          safe: () => !(earlier && path === work),
          close() {
            closed.push(path);
            if (path === work) throw new Error("close failed");
          },
        };
      });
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
    }),
  );

for (const earlier of [false, true])
  test(
    `store directory close failure is typed and preserves ${earlier ? "the earlier error" : "the close error"}`,
    withDirectory(async (work) => {
      let closes = 0;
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
    }),
  );

for (const fault of [
  "open",
  "metadata",
  "owner",
  "dacl",
  "final path",
  "malformed descriptor",
])
  test(
    `native ${fault} failure is unavailable and releases the whole chain`,
    withDirectory(async (work) => {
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
    }),
  );

test(
  "the complete ancestor chain remains held until SQLite connects",
  withDirectory(async (work) => {
    const opened: string[] = [];
    const events: string[] = [];
    const security = directoryGuard((path) => {
      opened.push(path);
      return {
        close: () => events.push(path),
      };
    });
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
  }),
);
