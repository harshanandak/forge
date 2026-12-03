import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { withDirectory, directoryGuard } from "../fixtures/device-directory.ts";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { prepareWindowsDevicePath } from "../../src/adapters/store-sqlite/windows-device-path.ts";

setDefaultTimeout(30_000);

for (const fault of [
  "removed",
  "file",
  "owner",
  "permissions",
  "init",
  "unresolved",
])
  test(
    `Windows folder validation refuses ${fault} at the inspection boundary`,
    withDirectory((work) => {
      const parent = join(work, "parent");
      const root = join(parent, "missing", "device");
      mkdirSync(parent);
      const inspected: string[] = [];
      const closed: string[] = [];
      const security = directoryGuard((path) => {
        inspected.push(path);
        if (path === parent) {
          if (fault === "removed" || fault === "file") {
            rmSync(parent, { recursive: true });
            if (fault === "file") writeFileSync(parent, "replacement");
          }
          throw new Error(fault);
        }
        return {
          close: () => {
            closed.push(path);
          },
        };
      });
      expect(() => prepareWindowsDevicePath(root, security, false)).toThrow();
      expect(existsSync(join(parent, "missing"))).toBe(false);
      expect(closed).toEqual(
        inspected.filter((path) => path !== parent).reverse(),
      );
    }),
  );

test(
  "Windows validates each created folder while its parent remains held",
  withDirectory((work) => {
    const root = join(work, "missing", "device");
    const held = new Set<string>();
    const inspected: string[] = [];
    const security = directoryGuard((path) => {
      expect(existsSync(path)).toBe(true);
      if (path !== dirname(path)) expect(held.has(dirname(path))).toBe(true);
      held.add(path);
      inspected.push(path);
      return {
        close: () => {
          held.delete(path);
        },
      };
    });
    const result = prepareWindowsDevicePath(root, security, false);
    expect(result.root).toBe(root);
    expect(inspected).toContain(root);
    result.close();
    expect(held.size).toBe(0);
  }),
);

for (const finalPath of ["", "mapped"])
  test(
    `Windows refuses an ${finalPath || "unresolved"} real location`,
    withDirectory((work) => {
      const unsafe = join(work, "unsafe");
      const target = join(unsafe, "target");
      const mapped = join(work, "mapped");
      mkdirSync(target, { recursive: true });
      mkdirSync(mapped);
      const security = directoryGuard((path) => ({
        realPath: path === mapped ? (finalPath ? target : "") : path,
        safe: () => path !== unsafe,
      }));
      expect(() =>
        prepareWindowsDevicePath(join(mapped, "missing"), security, false),
      ).toThrow();
      expect(existsSync(join(target, "missing"))).toBe(false);
    }),
  );

for (const boundary of ["inspection", "canonical stat"])
  test(
    `Windows refuses a folder replaced at ${boundary}`,
    withDirectory((work) => {
      const root = join(work, "missing");
      const closed: string[] = [];
      let seen = false;
      let mkdirs = 0;
      const security = directoryGuard((path) => {
        const info = lstatSync(path, { bigint: true });
        return {
          dev: info.dev,
          ino:
            path === work && boundary === "inspection"
              ? info.ino + 1n
              : info.ino,
          close: () => closed.push(path),
        };
      });
      expect(() =>
        prepareWindowsDevicePath(root, security, false, {
          stat(path) {
            const info = lstatSync(path, {
              bigint: true,
              throwIfNoEntry: false,
            });
            if (path !== work || !info) return info;
            if (seen && boundary === "canonical stat")
              return {
                ...info,
                ino: info.ino + 1n,
                isDirectory: () => true,
                isSymbolicLink: () => false,
              };
            seen = true;
            return info;
          },
          mkdir() {
            mkdirs++;
          },
        }),
      ).toThrow();
      expect(existsSync(root)).toBe(false);
      expect(closed).toContain(work);
      expect(mkdirs).toBe(0);
    }),
  );

for (const suffix of [" ", "."])
  test(
    `Windows refuses a literal component ending in ${JSON.stringify(suffix)} before creation`,
    withDirectory((work) => {
      let inspections = 0;
      const security = directoryGuard((path) => {
        inspections++;
        return { close() {} };
      });
      expect(() =>
        prepareWindowsDevicePath(
          join(work, `device${suffix}`, "child"),
          security,
          false,
        ),
      ).toThrow();
      expect(inspections).toBe(0);
    }),
  );

test(
  "a child disappears after the parent qualifies for its inherit-only exception",
  withDirectory((work) => {
    const child = join(work, "child");
    mkdirSync(child);
    let qualified = false;
    let creates = 0;
    const security = directoryGuard((path) => {
      const info = lstatSync(path, { bigint: true });
      return {
        dev: info.dev,
        ino: info.ino,
        safe(_volume, childExists) {
          if (path === work && childExists) qualified = true;
          return true;
        },
      };
    });
    expect(() =>
      prepareWindowsDevicePath(join(child, "missing"), security, false, {
        stat(path) {
          return path === child && qualified
            ? undefined
            : lstatSync(path, { bigint: true, throwIfNoEntry: false });
        },
        mkdir() {
          creates++;
        },
      }),
    ).toThrow();
    expect(qualified).toBe(true);
    expect(creates).toBe(0);
  }),
);

for (const fault of ["malformed descriptor", "foreign owner"])
  test(
    `an ancestor with a ${fault} is refused and every held folder closes`,
    withDirectory((work) => {
      const opened: string[] = [];
      const closed: string[] = [];
      const security = privateFileGuard({
        sid: "S-1-5-21-123",
        owner: () => "S-1-5-21-123",
        read: () => "malformed",
        protect() {},
        inspectDirectory(path) {
          const info = lstatSync(path, { bigint: true });
          opened.push(path);
          return {
            dev: info.dev,
            ino: info.ino,
            owner:
              path === work && fault === "foreign owner"
                ? "S-1-5-21-999"
                : "S-1-5-21-123",
            descriptor:
              path === work && fault === "malformed descriptor"
                ? "malformed"
                : "D:P(A;OICI;FA;;;S-1-5-21-123)",
            realPath: path,
            close: () => closed.push(path),
          };
        },
      });
      expect(() =>
        prepareWindowsDevicePath(join(work, "missing"), security, false),
      ).toThrow();
      expect(existsSync(join(work, "missing"))).toBe(false);
      expect(closed).toEqual(opened.toReversed());
    }),
  );

test(
  "mapped ancestor diagnostics are relative to the physical device root",
  withDirectory((work) => {
    const mapped = join(work, "mapped");
    const physical = join(work, "physical");
    const target = join(physical, "target");
    mkdirSync(mapped);
    mkdirSync(target, { recursive: true });
    const security = directoryGuard((path) => ({
      realPath: path === mapped ? target : path,
      safe: () => path !== physical,
    }));
    expect(() =>
      prepareWindowsDevicePath(join(mapped, "device"), security, false),
    ).toThrow(
      `Device record store refused an unsafe Windows ancestor: ${join("..", "..")} (relative to the device root)`,
    );
    expect(existsSync(join(target, "device"))).toBe(false);
  }),
);

test(
  "an unsafe created intermediate refuses before any later mkdir",
  withDirectory((work) => {
    const intermediate = join(work, "intermediate");
    const made: string[] = [];
    const security = directoryGuard((path) => ({
      safe: () => path !== intermediate,
      close() {},
    }));
    expect(() =>
      prepareWindowsDevicePath(join(intermediate, "device"), security, false, {
        stat: (path) =>
          lstatSync(path, { bigint: true, throwIfNoEntry: false }),
        mkdir(path, options) {
          made.push(path);
          mkdirSync(path, options);
        },
      }),
    ).toThrow();
    expect(made).toEqual([intermediate]);
  }),
);
