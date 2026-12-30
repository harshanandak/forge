import * as daemon from "../../src/assembly/daemon-server.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import { withDirectory, directoryGuard } from "../fixtures/device-directory.ts";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  symlinkSync,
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
      return { close: () => held.delete(path) };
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
      const security = directoryGuard(() => {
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

const user = "S-1-5-21-123";
const stranger = "S-1-5-21-999";
const trustedInstaller =
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const creatorOwner = ["CO", "S-1-3-0"].map((sid) => `(A;OICIIO;FA;;;${sid})`);
const ownerRights = ["OW", "S-1-3-4"].map((sid) => `(A;OICI;FA;;;${sid})`);

function folderIsSafe(
  entries: string,
  { owner = user, volumeRoot = false, childExists = false } = {},
): boolean {
  const guard = privateFileGuard({
    sid: user,
    owner: () => owner,
    read: () => "",
    protect() {},
    inspectDirectory: (path) => ({
      dev: 1n,
      ino: 1n,
      owner,
      descriptor: `D:P(A;OICI;FA;;;${user})${entries}`,
      realPath: path,
      close() {},
    }),
  });
  return guard.inspectDeviceDirectory!("folder").safe(volumeRoot, childExists);
}

for (const entry of [...creatorOwner, ...ownerRights])
  test(`a folder with ${entry} is safe only for a trusted owner and no other writer`, () => {
    for (const childExists of [false, true]) {
      expect(folderIsSafe(entry, { childExists })).toBe(true);
      expect(
        folderIsSafe(entry, {
          childExists,
          owner: trustedInstaller,
          volumeRoot: true,
        }),
      ).toBe(true);
      for (const owner of [stranger, trustedInstaller])
        expect(folderIsSafe(entry, { childExists, owner })).toBe(false);
      for (const other of ["AU", "BU", "WD", stranger])
        for (const rights of ["FA", "FW", "0x40", "0x100", "0x40000"])
          for (const entries of [
            `${entry}(A;;${rights};;;${other})`,
            `(A;OICI;${rights};;;${other})${entry}`,
          ])
            expect(folderIsSafe(entries, { childExists })).toBe(false);
    }
    expect(folderIsSafe(`${entry}(A;OICIIO;FA;;;AU)`)).toBe(false);
    expect(folderIsSafe(`${entry}(A;CI;LC;;;AU)`, { volumeRoot: true })).toBe(
      false,
    );
  });

for (const entry of [
  "(A;;FA;;;CO)",
  "(A;OICI;FA;;;CO)",
  "(A;OICI;FA;;;S-1-3-0)",
  "(OA;OICIIO;FA;;;CO)",
  "(OA;OICI;FA;;;OW)",
  "(A;OICIIO;FA;;;CG)",
  "(A;OICIIO;FA;;;S-1-3-1)",
  "(A;OICIIO;FA;;;OW)",
  "(A;OICIIO;FA;;;S-1-3-4)",
])
  test(`a folder with ${entry} is refused before its child exists`, () => {
    expect(folderIsSafe(entry)).toBe(false);
  });

for (const childOwner of [user, stranger])
  test(`a child created below owner entries is ${childOwner === user ? "used" : "refused"} when owned by ${childOwner}`, () =>
    withDirectory((work) => {
      const child = join(work, "child");
      const root = join(child, "device");
      const security = privateFileGuard({
        sid: user,
        owner: () => user,
        read: () => "",
        protect() {},
        inspectDirectory(path) {
          const info = lstatSync(path, { bigint: true });
          return {
            dev: info.dev,
            ino: info.ino,
            owner: path === child ? childOwner : user,
            descriptor: `D:P(A;OICI;FA;;;${user})${creatorOwner[0]}${ownerRights[0]}`,
            realPath: path,
            close() {},
          };
        },
      });
      const prepare = () => prepareWindowsDevicePath(root, security, false);
      if (childOwner === user) prepare().close();
      else expect(prepare).toThrow("Device directory unavailable");
      expect(existsSync(root)).toBe(childOwner === user);
    })());

test(
  "daemon reports only a verified private folder failure",
  withDirectory((work) => {
    const guard = privateFileGuard(
      {
        sid: user,
        owner: () => user,
        read: () => "D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)",
        protect() {},
      },
      { verifyOnly: true, requireOwner: "device" },
    );
    expect.assertions(2);
    try {
      guard.directory(work);
    } catch (error) {
      expect(daemon.daemonStartFailure(error)).toBe(
        "The device folder does not have a private access list. Choose a new folder under your user folder and let Forge create it with a device write before starting the daemon.",
      );
    }
    expect(daemon.daemonStartFailure(new Error(work))).toBe(
      "Check that the Forge device folder exists and is private to your account.",
    );
  }),
);
for (const [rights, reason] of [
  ["0x1301bf", "modify the folder"],
  ["0x40", "delete child entries"],
  ["0x4", "create subfolders"],
  ["FR", null],
] as const)
  test(
    "existing and missing children retain the Windows policy for " + rights,
    withDirectory((work) => {
      const guard = privateFileGuard({
        sid: user,
        owner: () => user,
        read: () => "",
        protect() {},
        inspectDirectory(path) {
          const { dev, ino } = lstatSync(path, { bigint: true });
          return {
            dev,
            ino,
            realPath: path,
            owner: user,
            descriptor:
              path === work ? "D:P(A;;" + rights + ";;;AU)" : "D:P(A;;FA;;;SY)",
            close() {},
          };
        },
      });
      const root = join(work, "device");
      for (const existing of [false, true]) {
        if (existing) mkdirSync(root);
        const open = () => prepareWindowsDevicePath(root, guard, true);
        if (reason === null) {
          open().close();
          continue;
        }
        expect(() => open()).toThrow("Other accounts can " + reason);
        try {
          open();
        } catch (error) {
          expect(daemon.daemonStartFailure(error)).toBe(
            "Device record store refused an unsafe Windows ancestor: .. (relative to the device root). Other accounts can " +
              reason +
              "; Choose a folder outside Git work trees, such as one in your user folder, where only you, Administrators and SYSTEM can change each parent. Check each parent with icacls <folder>",
          );
        }
      }
    }),
  );

for (const fault of ["junction owner", "target owner", "target permissions"]) {
  test.skipIf(process.platform !== "win32")(
    "answer junction refuses " + fault,
    withDirectory((work) => {
      const target = join(work, "target"),
        link = join(work, "link");
      mkdirSync(target);
      symlinkSync(target, link, "junction");
      const guard = directoryGuard((path) => {
        const entry = lstatSync(path, { bigint: true });
        return {
          dev: entry.dev,
          ino: entry.ino,
          owned: !(
            (path === link && fault === "junction owner") ||
            (path === target && fault === "target owner")
          ),
          safe: () => path !== target || fault !== "target permissions",
        };
      });
      expect(() =>
        prepareWindowsDevicePath(
          join(link, "tool-answers"),
          guard,
          false,
          undefined,
          link,
        ),
      ).toThrow();
      expect(existsSync(join(target, "tool-answers"))).toBe(false);
    }),
  );
}
