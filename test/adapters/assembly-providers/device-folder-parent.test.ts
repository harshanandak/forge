import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeviceFiles,
  type DeviceFilesDirectory,
} from "../../../src/adapters/fs/device-identity.ts";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../../src/adapters/store-sqlite/private-files.ts";
import { openCloudFiles } from "../../../src/assembly/cloud-profile.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { PrivateFiles } from "../../../src/ports/private-files.ts";

const windows = process.platform === "win32";
const folders: DeviceFilesDirectory[] = [
  "accounts",
  "cloud",
  "device-access",
  "mesh",
];
const NAME = "record";
const ME = "S-1-5-21-1000-1000-1000-1001";
const STRANGER = "S-1-5-21-2000-2000-2000-1002";
const ADMINISTRATORS = "S-1-5-32-544";
const SYSTEM = "S-1-5-18";
const TRUSTED_INSTALLER =
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const inherited = `(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})`;
const ordinary = `D:AI${inherited}`;

function sandbox(run: (base: string, root: string) => void) {
  const base = mkdtempSync(join(tmpdir(), "forge-device-parent-"));
  try {
    run(base, join(base, "device"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

interface Parent {
  owner: () => string;
  access: () => string;
}
function standIn(root: string, parent: Parent) {
  const changed: string[] = [];
  const native: PrivateFiles = {
    sid: ME,
    owner: (path) => (path === root ? parent.owner() : ME),
    read(path) {
      if (path === root && !changed.includes(path)) return parent.access();
      return statSync(path).isDirectory()
        ? `D:P(A;OICI;FA;;;${ME})`
        : `D:P(A;;FA;;;${ME})`;
    },
    protect(path) {
      changed.push(path);
    },
  };
  return { native, changed };
}
const open = (
  root: string,
  native: PrivateFiles,
  folder: DeviceFilesDirectory,
) =>
  createDeviceFiles(
    { deviceRoot: root },
    privateFileGuard(native, { requireOwner: true }),
    folder,
  );

function refusal(run: () => unknown): ForgeFailure {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    return error as ForgeFailure;
  }
  throw new Error("expected a refusal");
}
function expectParentRefusal(run: () => unknown, base: string) {
  const { error } = refusal(run);
  expect(error.code).toBe("ACCOUNT_INTEGRITY");
  expect(error.message).toContain("device folder");
  expect(error.repair).toContain("Administrators and SYSTEM");
  const text = JSON.stringify(error);
  expect(text).not.toContain(JSON.stringify(base).slice(1, -1));
  expect(text).not.toContain("S-1-");
}

const fail = (): never => {
  throw new Error(`cannot read C:\\Users\\someone ${STRANGER}`);
};
const allow = (rights: string, trustee: string, flags = "OICI") => ({
  owner: () => ME,
  access: () => `${ordinary}(A;${flags};${rights};;;${trustee})`,
});
const refused: Record<string, Parent> = {
  "another account may write to it": allow("0x1301bf", STRANGER),
  "signed-in users may add files": allow("0x2", "AU"),
  "signed-in users may add folders": allow("LC", "AU"),
  "others may delete its entries": allow("0x40", "BU"),
  "others may delete or rename it": allow("SD", "BU"),
  "others may change its permissions": allow("WD", "WD"),
  "others may take ownership": allow("WO", "WD"),
  "another account owns it": {
    owner: () => STRANGER,
    access: () => ordinary,
  },
  "the Windows installer owns it": {
    owner: () => TRUSTED_INSTALLER,
    access: () => ordinary,
  },
  "its owner cannot be read": { owner: fail, access: () => ordinary },
  "its access list cannot be read": { owner: () => ME, access: fail },
  "it has no access list": {
    owner: () => ME,
    access: () => "D:NO_ACCESS_CONTROL",
  },
};
const accepted: Record<string, Parent> = {
  "it inherits user, SYSTEM and Administrators": {
    owner: () => ME,
    access: () => ordinary,
  },
  "Administrators own it": {
    owner: () => ADMINISTRATORS,
    access: () => ordinary,
  },
  "SYSTEM owns it": { owner: () => SYSTEM, access: () => ordinary },
  "others may only read it": allow("0x1200a9", "BU"),
  "another account may only read it": allow("FR", STRANGER),
  "it carries an entry for whoever creates items": allow("FA", "CO", "OICIIO"),
};

for (const folder of folders) {
  for (const [reason, parent] of Object.entries(refused))
    test(`${folder} files are refused when ${reason}`, () => {
      sandbox((base, root) => {
        mkdirSync(root, { mode: 0o755 });
        const safe = { owner: () => ME, access: () => ordinary };
        const { native, changed } = standIn(root, parent);
        const files = open(root, native, folder);
        expectParentRefusal(() => files.write(NAME, "new"), base);
        expect(files.read(NAME)).toBeUndefined();
        expect(readdirSync(root)).toEqual([]);
        open(root, standIn(root, safe).native, folder).write(NAME, "saved");
        for (const run of [
          () => files.read(NAME),
          () => files.write(NAME, "new"),
          () => files.remove(NAME),
          () => files.lock(),
        ])
          expectParentRefusal(run, base);
        expect(readFileSync(join(root, folder, NAME), "utf8")).toBe("saved");
        expect(readdirSync(join(root, folder))).toEqual([NAME]);
        expect(changed).toEqual([]);
      });
    }, 20_000);

  for (const [reason, parent] of Object.entries(accepted))
    test(`${folder} files work when ${reason}`, () => {
      sandbox((_base, root) => {
        mkdirSync(root, { mode: 0o755 });
        const { native, changed } = standIn(root, parent);
        const files = open(root, native, folder);
        expect(files.read(NAME)).toBeUndefined();
        files.write(NAME, "saved");
        expect(files.read(NAME)).toBe("saved");
        expect(changed).toEqual([]);
      });
    }, 20_000);

  test(`${folder} files work on the first run, before the device folder exists`, () => {
    sandbox((_base, root) => {
      const { native, changed } = standIn(root, allow("0x1301bf", "AU"));
      const files = open(root, native, folder);
      expect(files.read(NAME)).toBeUndefined();
      expect(existsSync(root)).toBe(false);
      files.write(NAME, "saved");
      expect(files.read(NAME)).toBe("saved");
      expect(changed).toEqual([root]);
    });
  }, 20_000);

  test.skipIf(!windows)(
    `${folder} files are refused on Windows when no access check is supplied`,
    () => {
      sandbox((_base, root) => {
        const files = createDeviceFiles(
          { deviceRoot: root },
          undefined,
          folder,
        );
        expect(refusal(() => files.write(NAME, "x")).error.code).toBe(
          "ACCOUNT_INTEGRITY",
        );
        expect(existsSync(join(root, folder, NAME))).toBe(false);
      });
    },
    20_000,
  );

  test.skipIf(!windows)(
    `${folder} files follow the device folder's real Windows access list`,
    () => {
      sandbox((base, root) => {
        const native = windowsPrivateFiles();
        const full = (trustee: string) => `(A;OICI;FA;;;${trustee})`;
        const own = `D:P${full(native.sid)}${full("SY")}${full("BA")}`;
        native.protect(base, own);
        mkdirSync(root);
        expect(native.read(root)).toContain("ID;");
        const files = open(root, native, folder);
        files.write(NAME, "saved");
        expect(files.read(NAME)).toBe("saved");

        native.protect(root, `${own}(A;OICI;0x1200a9;;;BU)`);
        expect(files.read(NAME)).toBe("saved");

        native.protect(root, `${own}(A;;0x1301bf;;;BU)`);
        const before = [native.owner(root), native.read(root)];
        expectParentRefusal(() => files.read(NAME), base);
        expectParentRefusal(() => files.write(NAME, "new"), base);
        expect([native.owner(root), native.read(root)]).toEqual(before);
        expect(readFileSync(join(root, folder, NAME), "utf8")).toBe("saved");
      });
    },
    20_000,
  );
}

test.skipIf(!windows)(
  "a device folder Forge makes in a shared place is private and keeps working",
  () => {
    sandbox((base, root) => {
      const native = windowsPrivateFiles();
      native.protect(
        base,
        `D:P(A;OICI;FA;;;${native.sid})(A;OICI;0x1301bf;;;AU)`,
      );
      for (const folder of folders) {
        open(root, native, folder).write(NAME, folder);
        expect(open(root, native, folder).read(NAME)).toBe(folder);
      }
      expect(native.read(root)).not.toContain(";;;AU)");
    });
  },
  20_000,
);

test("inspecting saved logins checks the device folder and changes nothing", () => {
  sandbox((base, root) => {
    mkdirSync(join(root, "cloud"), { recursive: true });
    const { native, changed } = standIn(root, allow("FA", "BU"));
    const files = openCloudFiles({ deviceRoot: root }, undefined, {
      native: () => native,
    });
    expectParentRefusal(() => files.read(NAME), base);
    expect(changed).toEqual([]);
  });
}, 20_000);
