import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDeviceFiles,
  protectedFolders,
} from "../../../src/adapters/fs/device-identity.ts";
import { linuxDeviceFiles } from "../../../src/adapters/fs/device-read-files.ts";
import { linuxDeviceFs } from "../../../src/adapters/fs/durable-io.ts";
import {
  choose,
  chosen,
  forget,
  type FolderDevice,
} from "../../../src/blocks/device/folder.ts";

const identity = {
  person: "1000",
  device: "local",
  project: "example",
  block: "folder-notes",
  blockDigest: "sha256:" + "a".repeat(64),
};

interface Sandbox {
  home: string;
  docs: string;
  access: string;
  record: string;
  device: FolderDevice;
  found: () => Promise<boolean>;
}

async function sandbox(run: (s: Sandbox) => Promise<void>): Promise<void> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "forge-choice-")));
  const home = join(base, "home"),
    docs = join(home, "docs"),
    root = join(base, "state"),
    access = join(root, "device-access");
  mkdirSync(docs, { recursive: true });
  const device: FolderDevice = {
    home,
    protectedRoots: protectedFolders([root, join(home, "private")]),
    atDevice: () => true,
    clock: () => ({ now: 1_000_000, uptimeMs: 5_000 }),
    files: createDeviceFiles({ deviceRoot: root }, undefined, "device-access"),
    reader: linuxDeviceFiles(),
  };
  const found = async () => {
    const result = await chosen(device, identity);
    await result?.folder.close();
    return result !== undefined;
  };
  try {
    await run({
      home,
      docs,
      access,
      record: join(access, "folder.json"),
      device,
      found,
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function failureOf(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String(error) + JSON.stringify(error);
  }
  throw new Error("expected a refusal");
}

test("protected folders resolve links and never name a path they can't check", async () => {
  const base = mkdtempSync(join(tmpdir(), "forge-choice-"));
  try {
    const missing = join(base, "missing", "deep");
    expect(protectedFolders([missing])).toEqual([
      missing,
      join(realpathSync(base), "missing", "deep"),
    ]);
    const message = await failureOf(() =>
      protectedFolders([join(base, "bad\0name")]),
    );
    expect(message).toContain("ACCOUNT_INTEGRITY");
    expect(message).not.toContain("forge-choice-");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 10_000);

test.skipIf(process.platform === "linux")(
  "other systems store nothing",
  async () => {
    await sandbox(async ({ docs, home, device }) => {
      expect(await choose(device, identity, docs)).toBeUndefined();
      expect(forget(device)).toBe(false);
      expect(readdirSync(join(home, ".."))).toEqual(["home"]);
    });
  },
  10_000,
);

const linux = test.skipIf(process.platform !== "linux");

linux(
  "a real folder is remembered in one private record and forgotten",
  async () => {
    await sandbox(async ({ docs, access, record, device, found }) => {
      expect(await found()).toBe(false);
      const first = await choose(device, identity, docs);
      const second = await choose(device, identity, docs);
      expect(first).toBeString();
      expect(second).toBeString();
      expect(await found()).toBe(true);
      expect(statSync(access).mode & 0o777).toBe(0o700);
      expect(statSync(record).mode & 0o777).toBe(0o600);
      expect(readdirSync(access)).toEqual(["folder.json"]);
      expect(forget(device)).toBe(true);
      expect(forget(device)).toBe(false);
      expect(await found()).toBe(false);
    });
  },
  10_000,
);

linux(
  "a replaced directory or a link at the chosen path is not the choice",
  async () => {
    await sandbox(async ({ home, docs, device, found }) => {
      const moved = join(home, "moved");
      expect(await choose(device, identity, docs)).toBeString();
      renameSync(docs, moved);
      expect(await found()).toBe(false);
      mkdirSync(docs);
      expect(await found()).toBe(false);
      rmSync(docs, { recursive: true });
      symlinkSync(moved, docs);
      expect(await found()).toBe(false);
      rmSync(docs);
      renameSync(moved, docs);
      expect(await found()).toBe(true);
    });
  },
  10_000,
);

linux(
  "a new directory that reuses the old directory's number is not the choice",
  async () => {
    await sandbox(async ({ docs, device, found }) => {
      expect(await choose(device, identity, docs)).toBeString();
      const original = linuxDeviceFs.fstat;
      const reused = spyOn(linuxDeviceFs, "fstat").mockImplementation((fd) => {
        const info = original(fd);
        info.birthtimeNs += 1n;
        return info;
      });
      try {
        expect(await found()).toBe(false);
      } finally {
        reused.mockRestore();
      }
      expect(await found()).toBe(true);
      writeFileSync(join(docs, "new.txt"), "text");
      expect(await found()).toBe(true);
    });
  },
  10_000,
);

linux(
  "a folder on a file system that keeps no birth time can't be chosen",
  async () => {
    await sandbox(async ({ docs, record, device }) => {
      const original = linuxDeviceFs.fstat;
      const missing = spyOn(linuxDeviceFs, "fstat").mockImplementation((fd) => {
        const info = original(fd);
        info.birthtimeNs = 0n;
        return info;
      });
      try {
        expect(await choose(device, identity, docs)).toBeUndefined();
      } finally {
        missing.mockRestore();
      }
      expect(() => statSync(record)).toThrow();
    });
  },
  10_000,
);

linux(
  "links, hidden, protected and outside folders store nothing",
  async () => {
    await sandbox(async ({ home, docs, record, device }) => {
      symlinkSync(docs, join(home, "link"));
      for (const name of [".hidden", "private"]) mkdirSync(join(home, name));
      writeFileSync(join(home, "file"), "text");
      const names = ["link", ".hidden", "private", "file", "missing"];
      for (const path of [
        home,
        join(home, ".."),
        ...names.map((name) => join(home, name)),
      ])
        expect(await choose(device, identity, path)).toBeUndefined();
      expect(() => statSync(record)).toThrow();
    });
  },
  10_000,
);

linux(
  "a folder swapped for a link between the check and the open is refused",
  async () => {
    await sandbox(async ({ home, docs, record, device }) => {
      const other = join(home, "other");
      mkdirSync(other);
      const original = linuxDeviceFs.openDir;
      const open = spyOn(linuxDeviceFs, "openDir").mockImplementation(
        (path) => {
          if (path.endsWith("/docs")) {
            renameSync(docs, join(home, "moved"));
            symlinkSync(other, docs);
          }
          return original(path);
        },
      );
      try {
        expect(await choose(device, identity, docs)).toBeUndefined();
        expect(statSync(join(home, "moved")).isDirectory()).toBe(true);
      } finally {
        open.mockRestore();
      }
      expect(() => statSync(record)).toThrow();
    });
  },
  10_000,
);

linux(
  "a swap after the open binds the opened directory, not the path",
  async () => {
    await sandbox(async ({ home, docs, device, found }) => {
      const original = device.files.write;
      device.files.write = (name, text) => {
        renameSync(docs, join(home, "moved"));
        mkdirSync(docs);
        original(name, text);
      };
      expect(await choose(device, identity, docs)).toBeString();
      expect(await found()).toBe(false);
    });
  },
  10_000,
);

linux(
  "damaged records are no choice and can be forgotten",
  async () => {
    await sandbox(async ({ home, docs, record, device, found }) => {
      const copy = join(home, "copy");
      const damage: (() => void)[] = [
        () => writeFileSync(record, "{"),
        () => writeFileSync(record, Buffer.alloc(1_048_577, 32)),
        () => chmodSync(record, 0o644),
        () => {
          renameSync(record, copy);
          symlinkSync(copy, record);
        },
      ];
      for (const apply of damage) {
        await choose(device, identity, docs);
        expect(await found()).toBe(true);
        apply();
        expect(await found()).toBe(false);
        expect(forget(device)).toBe(true);
        expect(() => readFileSync(record)).toThrow();
      }
      expect(readFileSync(copy, "utf8")).toContain("docs");
    });
  },
  10_000,
);

linux(
  "a held lock refuses another choice without naming the folder and keeps the first whole",
  async () => {
    await sandbox(async ({ home, docs, record, device, found }) => {
      await Promise.all([
        choose(device, identity, docs),
        choose(device, identity, docs),
      ]);
      expect(await found()).toBe(true);
      const before = readFileSync(record, "utf8");
      const held = device.files.lock();
      const message = await failureOf(() => choose(device, identity, docs));
      held.release();
      expect(message).toContain("INPUT_CONFLICT");
      expect(message).not.toContain(home);
      expect(readFileSync(record, "utf8")).toBe(before);
    });
  },
  10_000,
);

linux(
  "a private folder others can write to is refused without naming it",
  async () => {
    await sandbox(async ({ home, docs, access, device, found }) => {
      await choose(device, identity, docs);
      chmodSync(join(access, ".."), 0o777);
      expect(await found()).toBe(false);
      const message = await failureOf(() => choose(device, identity, docs));
      expect(message).toContain("ACCOUNT_INTEGRITY");
      expect(message).not.toContain(home);
    });
  },
  10_000,
);
