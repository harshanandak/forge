import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createDeviceFiles } from "../../../src/adapters/fs/device-identity.ts";
import {
  deviceRootOverride,
  homeOrDeviceRoot,
} from "../../../src/adapters/fs/private-location.ts";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../../src/adapters/store-sqlite/private-files.ts";
import { openCloudFiles } from "../../../src/assembly/cloud-profile.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { PrivateFiles } from "../../../src/ports/private-files.ts";

setDefaultTimeout(30_000);

const NAME = "credentials.json";
const windows = process.platform === "win32";
const posix = !windows;

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "forge-cloud-files-"));
  return {
    home,
    cloud: join(home, ".forge", "cloud"),
    file: join(home, ".forge", "cloud", NAME),
    close: () => rmSync(home, { recursive: true, force: true }),
  };
}

/** The host's own security hook: the native DACL guard on Windows, the mode checks elsewhere. */
function host() {
  return windows
    ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
    : undefined;
}

/** A security hook that lets a test decide which private-file checks fail. */
function hook(fails: (path: string) => boolean) {
  return {
    parent: (path: string, childExists: boolean) =>
      host()?.parent(path, childExists),
    directory(path: string, created?: boolean) {
      host()?.directory(path, created);
    },
    file(path: string) {
      if (fails(path)) throw new Error(`Private ACL refused: ${path}`);
    },
  };
}

function integrity(run: () => unknown): ForgeFailure {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    const failure = error as ForgeFailure;
    expect(failure.error.code).toBe("ACCOUNT_INTEGRITY");
    return failure;
  }
  throw new Error("expected an ACCOUNT_INTEGRITY refusal");
}

/** Pretend to be another user for the duration of one call. */
function asAnotherUser<T>(run: () => T, ownedChecks = 0): T {
  const original = process.getuid;
  Object.defineProperty(process, "getuid", {
    value: () => (original?.call(process) ?? 0) + (ownedChecks-- > 0 ? 0 : 1),
    configurable: true,
    writable: true,
  });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "getuid", {
      value: original,
      configurable: true,
      writable: true,
    });
  }
}

test("cloud files live under .forge/cloud and accounts stays the default folder", () => {
  const s = sandbox();
  try {
    const cloud = createDeviceFiles(s.home, host(), "cloud");
    cloud.write(NAME, "a");
    expect(existsSync(s.file)).toBe(true);
    expect(cloud.read(NAME)).toBe("a");
    const accounts = createDeviceFiles(s.home, host());
    accounts.write("record", "b");
    expect(
      readFileSync(join(s.home, ".forge", "accounts", "record"), "utf8"),
    ).toBe("b");
    expect(existsSync(join(s.cloud, "record"))).toBe(false);
    expect(accounts.read(NAME)).toBeUndefined();
  } finally {
    s.close();
  }
}, 20_000);

test.skipIf(!posix)(
  "cloud directory and file are created private",
  () => {
    const s = sandbox();
    try {
      createDeviceFiles(s.home, undefined, "cloud").write(NAME, "a");
      expect(existsSync(s.file)).toBe(true);
      expect(statSync(s.cloud).mode & 0o777).toBe(0o700);
      expect(statSync(s.file).mode & 0o777).toBe(0o600);
    } finally {
      s.close();
    }
  },
  20_000,
);

test.skipIf(!posix)(
  "a cloud file or folder owned by another user is refused before reading or replacing",
  () => {
    const s = sandbox();
    try {
      const files = createDeviceFiles(s.home, undefined, "cloud");
      files.write(NAME, "a");
      expect(existsSync(s.file)).toBe(true);
      asAnotherUser(() => {
        integrity(() => files.read(NAME));
        integrity(() => files.write(NAME, "b"));
      });
      expect(readFileSync(s.file, "utf8")).toBe("a");
      expect(files.read(NAME)).toBe("a");
    } finally {
      s.close();
    }
  },
  20_000,
);

test.skipIf(!posix)(
  "a broader file or folder mode is refused, and a replace leaves the bytes alone",
  () => {
    const s = sandbox();
    try {
      const files = createDeviceFiles(s.home, undefined, "cloud");
      files.write(NAME, "a");
      expect(existsSync(s.file)).toBe(true);
      chmodSync(s.file, 0o644);
      permissionRepair(
        integrity(() => files.read(NAME)),
        s.home,
        "cloud",
      );
      integrity(() => files.write(NAME, "b"));
      expect(readFileSync(s.file, "utf8")).toBe("a");
      chmodSync(s.file, 0o600);
      chmodSync(s.cloud, 0o755);
      permissionRepair(
        integrity(() => files.read(NAME)),
        s.home,
        "cloud",
      );
      integrity(() => files.write(NAME, "b"));
      chmodSync(s.cloud, 0o700);
      expect(readFileSync(s.file, "utf8")).toBe("a");
    } finally {
      s.close();
    }
  },
  20_000,
);

test("an extra hard link is refused on read and on replace", () => {
  const s = sandbox();
  try {
    const files = createDeviceFiles(s.home, host(), "cloud");
    files.write(NAME, "a");
    expect(existsSync(s.file)).toBe(true);
    linkSync(s.file, join(s.cloud, "copy"));
    integrity(() => files.read(NAME));
    integrity(() => files.write(NAME, "b"));
    expect(readFileSync(s.file, "utf8")).toBe("a");
  } finally {
    s.close();
  }
}, 20_000);

test.skipIf(!posix)(
  "a symlink or a directory in place of the file is refused and never replaced",
  () => {
    const s = sandbox();
    try {
      const files = createDeviceFiles(s.home, undefined, "cloud");
      files.write("other", "x");
      expect(existsSync(join(s.cloud, "other"))).toBe(true);
      symlinkSync(join(s.cloud, "other"), s.file);
      integrity(() => files.read(NAME));
      integrity(() => files.write(NAME, "b"));
      expect(readFileSync(join(s.cloud, "other"), "utf8")).toBe("x");
      rmSync(s.file);
      mkdirSync(s.file, { mode: 0o700 });
      integrity(() => files.write(NAME, "b"));
    } finally {
      s.close();
    }
  },
  20_000,
);

test("a failed check on the staged file stops the replace and leaves no temporary file", () => {
  const s = sandbox();
  try {
    let staged = false;
    const files = createDeviceFiles(
      s.home,
      hook((path) => staged && basename(path) !== NAME),
      "cloud",
    );
    files.write(NAME, "a");
    staged = true;
    integrity(() => files.write(NAME, "b"));
    expect(readFileSync(s.file, "utf8")).toBe("a");
    expect(readdirSync(s.cloud)).toEqual([NAME]);
  } finally {
    s.close();
  }
}, 20_000);

test("a native security failure on the existing file is one integrity refusal that names no path", () => {
  const s = sandbox();
  try {
    let broken = false;
    const files = createDeviceFiles(
      s.home,
      hook((path) => broken && basename(path) === NAME),
      "cloud",
    );
    files.write(NAME, "a");
    broken = true;
    const read = integrity(() => files.read(NAME));
    const write = integrity(() => files.write(NAME, "b"));
    for (const failure of [read, write])
      expect(failure.error.message).not.toContain(s.home);
    broken = false;
    expect(readFileSync(s.file, "utf8")).toBe("a");
    expect(files.read(NAME)).toBe("a");
  } finally {
    s.close();
  }
}, 20_000);

test("a replace always checks the old file and the staged one: neither check can be skipped", () => {
  const s = sandbox();
  try {
    let oldFileBroken = false;
    let staged = false;
    const files = createDeviceFiles(
      s.home,
      hook(
        (path) =>
          (oldFileBroken && basename(path) === NAME) ||
          (staged && basename(path) !== NAME),
      ),
      "cloud",
    );
    files.write(NAME, "a");
    oldFileBroken = true;
    integrity(() => files.write(NAME, "b"));
    oldFileBroken = false;
    expect(files.read(NAME)).toBe("a");
    staged = true;
    integrity(() => files.write(NAME, "c"));
    staged = false;
    expect(files.read(NAME)).toBe("a");
  } finally {
    s.close();
  }
}, 20_000);

test.skipIf(!posix || process.getuid?.() === 0)(
  "a filesystem error on a cloud read is an integrity refusal; account files keep the raw error",
  () => {
    const s = sandbox();
    try {
      const cloud = createDeviceFiles(s.home, undefined, "cloud");
      cloud.write(NAME, "a");
      chmodSync(s.file, 0o000);
      try {
        const failure = integrity(() => cloud.read(NAME));
        expect(JSON.stringify(failure.error)).not.toContain(s.home);
      } finally {
        chmodSync(s.file, 0o600);
      }
      // Replacing a private file needs only the folder, so a write fails when the folder cannot take
      // a new file: the staged file cannot be created.
      chmodSync(s.cloud, 0o500);
      try {
        const failure = integrity(() => cloud.write(NAME, "b"));
        expect(JSON.stringify(failure.error)).not.toContain(s.home);
      } finally {
        chmodSync(s.cloud, 0o700);
      }
      expect(cloud.read(NAME)).toBe("a");
      const accounts = createDeviceFiles(s.home);
      accounts.write("record", "a");
      const record = join(s.home, ".forge", "accounts", "record");
      chmodSync(record, 0o000);
      try {
        expect(() => accounts.read("record")).toThrow();
        try {
          accounts.read("record");
        } catch (error) {
          expect(error).not.toBeInstanceOf(ForgeFailure);
        }
      } finally {
        chmodSync(record, 0o600);
      }
    } finally {
      s.close();
    }
  },
  20_000,
);

test.skipIf(!posix || process.getuid?.() === 0)(
  "an inaccessible parent folder is an integrity refusal on a cloud read, not an absent file",
  () => {
    const s = sandbox();
    try {
      const cloud = createDeviceFiles(s.home, undefined, "cloud");
      expect(cloud.read(NAME)).toBeUndefined();
      cloud.write(NAME, "a");
      const parent = join(s.home, ".forge");
      chmodSync(parent, 0o000);
      try {
        integrity(() => cloud.read(NAME));
      } finally {
        chmodSync(parent, 0o700);
      }
      expect(cloud.read(NAME)).toBe("a");
    } finally {
      s.close();
    }
  },
  20_000,
);

test.skipIf(!posix || process.getuid?.() === 0)(
  "a cloud lock that cannot be taken is an integrity refusal, while a held lock stays a conflict",
  () => {
    const s = sandbox();
    try {
      const cloud = createDeviceFiles(s.home, undefined, "cloud");
      const held = cloud.lock();
      try {
        try {
          cloud.lock();
          throw new Error("expected a conflict");
        } catch (error) {
          expect(error).toBeInstanceOf(ForgeFailure);
          expect((error as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
        }
      } finally {
        held.release();
      }
      chmodSync(s.cloud, 0o500);
      try {
        integrity(() => cloud.lock());
      } finally {
        chmodSync(s.cloud, 0o700);
      }
      cloud.lock().release();
    } finally {
      s.close();
    }
  },
  20_000,
);

/** A native Windows layer a test controls: the DACL always matches, only the owner varies. */
function fakeNative(owner: (path: string) => string): PrivateFiles {
  const sid = "S-1-5-21-1000-1000-1000-1001";
  return {
    sid,
    owner,
    read: (path) =>
      statSync(path).isDirectory()
        ? `D:P(A;OICI;FA;;;${sid})`
        : `D:P(A;;FA;;;${sid})`,
    protect() {},
  };
}
const MINE = "S-1-5-21-1000-1000-1000-1001";
const STRANGER = "S-1-5-21-2000-2000-2000-1002";

test("the owner of the directory and of the file is checked even when the DACL matches", () => {
  const s = sandbox();
  try {
    let owner = MINE;
    const files = createDeviceFiles(
      s.home,
      privateFileGuard(
        fakeNative(() => owner),
        { requireOwner: true },
      ),
      "cloud",
    );
    files.write(NAME, "a");
    expect(files.read(NAME)).toBe("a");
    // The DACL still names only the current user, but the owner is another account.
    owner = "S-1-5-21-2000-2000-2000-1002";
    integrity(() => files.read(NAME));
    integrity(() => files.write(NAME, "b"));
    // An owner that cannot be read is refused too.
    owner = "";
    integrity(() => files.read(NAME));
    // The Administrators group owns what an elevated user creates, and is accepted.
    owner = "S-1-5-32-544";
    expect(files.read(NAME)).toBe("a");
    owner = MINE;
    expect(readFileSync(s.file, "utf8")).toBe("a");
  } finally {
    s.close();
  }
}, 20_000);

test("a directory owned by another account is refused even when its DACL matches", () => {
  const s = sandbox();
  try {
    const files = createDeviceFiles(
      s.home,
      privateFileGuard(
        fakeNative(() => "S-1-5-21-2000-2000-2000-1002"),
        {
          requireOwner: true,
        },
      ),
      "cloud",
    );
    integrity(() => files.write(NAME, "a"));
    expect(existsSync(s.file)).toBe(false);
  } finally {
    s.close();
  }
}, 20_000);

test("without the owner option the guard ignores the owner of the folder and file, but not of the device folder", () => {
  const s = sandbox();
  try {
    let parentOwner = MINE;
    const files = createDeviceFiles(
      s.home,
      privateFileGuard(
        fakeNative((path) =>
          path === join(s.home, ".forge") ? parentOwner : STRANGER,
        ),
      ),
      "cloud",
    );
    files.write(NAME, "a");
    expect(files.read(NAME)).toBe("a");
    parentOwner = STRANGER;
    integrity(() => files.read(NAME));
  } finally {
    s.close();
  }
}, 20_000);

test("accounts refuse foreign folders and foreign files on read and replace", () => {
  const s = sandbox();
  try {
    const files = createDeviceFiles(s.home, host());
    files.write("record", "a");
    if (posix) {
      for (const owned of [0, 1]) {
        integrity(() => asAnotherUser(() => files.read("record"), owned));
        integrity(() => asAnotherUser(() => files.write("record", "b"), owned));
      }
    }
    expect(files.read("record")).toBe("a");
  } finally {
    s.close();
  }
}, 20_000);

test("accounts validate existing destinations and preserve private records", () => {
  const s = sandbox();
  try {
    const files = createDeviceFiles(s.home, host());
    files.write("record", "a");
    const path = join(s.home, ".forge", "accounts", "record");
    if (posix) {
      chmodSync(path, 0o644);
      integrity(() => files.write("record", "b"));
      chmodSync(path, 0o600);
      expect(files.read("record")).toBe("a");
    }
    linkSync(path, join(s.home, "linked"));
    integrity(() => files.write("record", "b"));
    rmSync(join(s.home, "linked"));
    files.write("record", "b");
    expect(files.read("record")).toBe("b");
  } finally {
    s.close();
  }
}, 20_000);

test("accounts translate native permission failures without disclosing paths", () => {
  const s = sandbox();
  try {
    createDeviceFiles(s.home, host()).write("record", "a");
    const files = createDeviceFiles(
      s.home,
      hook(() => true),
    );
    permissionRepair(
      integrity(() => files.read("record")),
      s.home,
      "accounts",
    );
    integrity(() => files.write("record", "b"));
    const denied = createDeviceFiles(s.home, {
      parent: () => undefined,
      directory() {
        throw new Error(s.home);
      },
      file() {},
    });
    integrity(() => denied.lock());
  } finally {
    s.close();
  }
}, 20_000);

test.skipIf(!windows)(
  "on Windows the credential file's real DACL is verified, and a broadened one is refused",
  () => {
    const s = sandbox();
    try {
      const native = windowsPrivateFiles();
      const files = createDeviceFiles(
        s.home,
        privateFileGuard(native, { requireOwner: true }),
        "cloud",
      );
      files.write(NAME, "a");
      expect(files.read(NAME)).toBe("a");
      expect(native.read(s.file)).not.toContain(";;;WD)");
      native.protect(s.file, `D:P(A;;FA;;;${native.sid})(A;;FR;;;WD)`);
      const broadened = native.read(s.file);
      expect(broadened).toContain(";;;WD)");
      integrity(() => files.read(NAME));
      integrity(() => files.write(NAME, "b"));
      expect(native.read(s.file)).toBe(broadened);
      expect(readFileSync(s.file, "utf8")).toBe("a");
    } finally {
      s.close();
    }
  },
  30_000,
);

test.each(["read", "stage"])(
  "cloud %s refuses a file replaced during its private-file check",
  (operation) => {
    const s = sandbox();
    try {
      const staging = operation === "stage";
      if (!staging)
        createDeviceFiles(
          s.home,
          hook(() => false),
          "cloud",
        ).write(NAME, "original");
      const security = hook((path) => {
        if (staging ? path.endsWith(".new") : path === s.file) {
          renameSync(path, path + ".old");
          writeFileSync(path, "replacement", { mode: 0o600 });
        }
        return false;
      });
      const files = createDeviceFiles(s.home, security, "cloud");
      integrity(() =>
        staging ? files.write(NAME, "replacement") : files.read(NAME),
      );
    } finally {
      s.close();
    }
  },
  20_000,
);

test("a chosen device root is created with its missing parent folders", () => {
  const s = sandbox();
  try {
    const deviceRoot = join(s.home, "missing", "nested", "device");
    const cloud = createDeviceFiles({ deviceRoot }, host(), "cloud");
    cloud.write(NAME, "a");
    expect(cloud.read(NAME)).toBe("a");
    expect(existsSync(join(deviceRoot, "cloud", NAME))).toBe(true);
  } finally {
    s.close();
  }
}, 20_000);

test("the device root variable ignores letter case on Windows only", () => {
  const lower = { forge_device_root: "device" };
  expect(deviceRootOverride(lower, "win32")).toBe("device");
  expect(deviceRootOverride(lower, "linux")).toBeUndefined();
});

test("a relative device root becomes absolute when no home is set", () => {
  expect(homeOrDeviceRoot({ FORGE_DEVICE_ROOT: "device" })).toBe(
    resolve("device"),
  );
  expect(homeOrDeviceRoot({})).toBeUndefined();
});

for (const folder of ["accounts", "cloud"] as const)
  test(`${folder} recover a live PID only when a comparable process start time changed`, () => {
    const s = sandbox();
    let started: string | undefined = "linux-starttime-v1:100";
    const files = createDeviceFiles(s.home, host(), folder, () => started);
    try {
      const original = files.lock();
      expect(() => files.lock()).toThrow(/INPUT_CONFLICT/);
      started = undefined;
      expect(() => files.lock()).toThrow(/INPUT_CONFLICT/);
      started = "linux-starttime-v1:101";
      const replacement = files.lock();
      original.release();
      expect(() => files.lock()).toThrow(/INPUT_CONFLICT/);
      replacement.release();
      const legacy = createDeviceFiles(s.home, host(), folder).lock();
      expect(() => files.lock()).toThrow(/INPUT_CONFLICT/);
      legacy.release();
    } finally {
      s.close();
    }
  }, 5_000);

function permissionRepair(failure: ForgeFailure, home: string, folder: string) {
  expect(JSON.stringify(failure.error)).not.toContain(home);
  expect(failure.error.retry).toBe("never");
  expect(failure.error.message).toContain(folder);
  expect(failure.error.message).toContain("wrong user or are open to others");
  expect(failure.error.repair).toContain("0700");
  expect(failure.error.repair).toContain("0600");
  expect(failure.error.repair).toContain("Windows");
  expect(failure.error.repair).toContain("current user only");
}

test("stale audit staging files survive the first append untouched", () => {
  const s = sandbox();
  try {
    const files = createDeviceFiles(s.home, host());
    files.lock().release();
    const path = join(s.home, ".forge", "accounts", "audit.jsonl");
    const stale = [`${path}.new`, `${path}.abc.new`];
    for (const file of stale) writeFileSync(file, "old");
    files.appendAudit!("first");
    expect(files.read("audit.jsonl")).toBe("first\n");
    for (const file of stale) expect(readFileSync(file, "utf8")).toBe("old");
  } finally {
    s.close();
  }
});

for (const fragment of ["", '{"id":']) {
  test(`first audit append recovers after ${fragment ? "a partial write" : "creation"}`, () => {
    const s = sandbox();
    try {
      const files = createDeviceFiles(
        s.home,
        hook((path) => {
          if (fragment) writeFileSync(path, fragment);
          return true;
        }),
      );
      integrity(() => files.appendAudit!('{"id":1}'));
      const next = createDeviceFiles(s.home, host());
      expect(next.read("audit.jsonl")).toBe(fragment);
      const records: string[] = [];
      const scan = () => next.scanAudit!((line) => records.push(line));
      if (!fragment) {
        scan();
        expect(records).toEqual([]);
      }
      next.appendAudit!('{"id":2}');
      scan();
      expect(records).toEqual(['{"id":2}']);
      expect(next.read("audit.jsonl")).toBe('{"id":2}\n');
    } finally {
      s.close();
    }
  });
}

test("a second writer can append between audit creation and the first write", () => {
  const s = sandbox();
  try {
    const other = createDeviceFiles(s.home, host());
    const files = createDeviceFiles(
      s.home,
      hook((path) => {
        if (basename(path) === "audit.jsonl") other.appendAudit!("winner");
        return false;
      }),
    );
    files.appendAudit!("second");
    expect(other.read("audit.jsonl")).toBe("winner\nsecond\n");
  } finally {
    s.close();
  }
});

test("settings repair accepts private Administrator files and only repairs user-owned files", () => {
  const s = sandbox();
  try {
    const name = "settings.json";
    let owner = "S-1-5-32-544";
    const acl = fakeNative((path) =>
      statSync(path).isDirectory() ? MINE : owner,
    );
    const files = openCloudFiles(
      s.home,
      undefined,
      { native: () => acl },
      true,
    );
    for (const offlineEdits of ["on", "off", "on"]) {
      const text = JSON.stringify({ offlineEdits });
      files.write(name, text);
      expect(files.read(name)).toBe(text);
    }
    files.write(NAME, "{}");
    owner = STRANGER;
    integrity(() => files.write(name, "{}"));
    owner = "S-1-5-32-544";
    const read = acl.read.bind(acl);
    acl.read = (path) =>
      path.endsWith(".json") ? "D:P(A;;FA;;;WD)" : read(path);
    integrity(() => files.write(name, "{}"));
    owner = MINE;
    expect(files.read(name)).toBe('{"offlineEdits":"on"}');
    integrity(() => files.read(NAME));
    integrity(() => files.write(NAME, "{}"));
  } finally {
    s.close();
  }
}, 20_000);
