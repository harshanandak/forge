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
import { dirname, join } from "node:path";
import { prepareWindowsDevicePath } from "../../src/adapters/store-sqlite/windows-device-path.ts";
import type { PrivateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";

setDefaultTimeout(30_000);

for (const fault of [
  "removed",
  "file",
  "owner",
  "permissions",
  "init",
  "unresolved",
])
  test(`Windows folder validation refuses ${fault} at the inspection boundary`, () => {
    const work = mkdtempSync(join(tmpdir(), "forge-walk-"));
    const parent = join(work, "parent");
    const root = join(parent, "missing", "device");
    mkdirSync(parent);
    const inspected: string[] = [];
    const closed: string[] = [];
    const security: PrivateFileGuard = {
      directory() {},
      file() {},
      inspectDeviceDirectory(path) {
        inspected.push(path);
        if (path === parent) {
          if (fault === "removed" || fault === "file") {
            rmSync(parent, { recursive: true });
            if (fault === "file") writeFileSync(parent, "replacement");
          }
          throw new Error(fault);
        }
        return {
          realPath: path,
          safe: () => true,
          close: () => {
            closed.push(path);
          },
        };
      },
    };
    try {
      expect(() => prepareWindowsDevicePath(root, security, false)).toThrow();
      expect(existsSync(join(parent, "missing"))).toBe(false);
      expect(closed).toEqual(
        inspected.filter((path) => path !== parent).reverse(),
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

test("Windows validates each created folder while its parent remains held", () => {
  const work = mkdtempSync(join(tmpdir(), "forge-walk-"));
  const root = join(work, "missing", "device");
  const held = new Set<string>();
  const inspected: string[] = [];
  const security: PrivateFileGuard = {
    directory() {},
    file() {},
    inspectDeviceDirectory(path) {
      expect(existsSync(path)).toBe(true);
      if (path !== dirname(path)) expect(held.has(dirname(path))).toBe(true);
      held.add(path);
      inspected.push(path);
      return {
        realPath: path,
        safe: () => true,
        close: () => {
          held.delete(path);
        },
      };
    },
  };
  try {
    const result = prepareWindowsDevicePath(root, security, false);
    expect(result.root).toBe(root);
    expect(inspected).toContain(root);
    result.close();
    expect(held.size).toBe(0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

for (const finalPath of ["", "mapped"])
  test(`Windows refuses an ${finalPath || "unresolved"} real location`, () => {
    const work = mkdtempSync(join(tmpdir(), "forge-real-walk-"));
    const unsafe = join(work, "unsafe");
    const target = join(unsafe, "target");
    const mapped = join(work, "mapped");
    mkdirSync(target, { recursive: true });
    mkdirSync(mapped);
    const security: PrivateFileGuard = {
      directory() {},
      file() {},
      inspectDeviceDirectory(path) {
        return {
          realPath: path === mapped ? (finalPath ? target : "") : path,
          safe: () => path !== unsafe,
          close() {},
        };
      },
    };
    try {
      expect(() =>
        prepareWindowsDevicePath(join(mapped, "missing"), security, false),
      ).toThrow();
      expect(existsSync(join(target, "missing"))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

test("Windows refuses a folder replaced between stat and handle inspection", () => {
  const work = mkdtempSync(join(tmpdir(), "forge-folder-change-"));
  const root = join(work, "missing");
  const closed: string[] = [];
  const security: PrivateFileGuard = {
    directory() {},
    file() {},
    inspectDeviceDirectory(path) {
      const entry = lstatSync(path, { bigint: true });
      return {
        dev: entry.dev,
        ino: path === work ? entry.ino + 1n : entry.ino,
        realPath: path,
        safe: () => true,
        close: () => {
          closed.push(path);
        },
      };
    },
  };
  try {
    expect(() => prepareWindowsDevicePath(root, security, false)).toThrow();
    expect(existsSync(root)).toBe(false);
    expect(closed).toContain(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
