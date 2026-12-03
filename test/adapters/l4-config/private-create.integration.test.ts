import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../../src/adapters/store-sqlite/private-files.ts";
import { prepareWindowsDevicePath } from "../../../src/adapters/store-sqlite/windows-device-path.ts";

setDefaultTimeout(30_000);

const modulePath = fileURLToPath(
  new URL("../../../src/adapters/fs/durable-io.ts", import.meta.url),
);
const active = test.skipIf(!["linux", "win32"].includes(process.platform));
const roots: string[] = [];
const first = Buffer.from([1, 2, 3]);
const other = Buffer.from([4, 5, 6]);
type Create =
  typeof import("../../../src/adapters/fs/durable-io.ts").createPrivateExclusive;

afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const { createPrivateExclusive } = require(modulePath) as {
    createPrivateExclusive: Create;
  };
  const root = fs.mkdtempSync(
    join(fs.realpathSync(tmpdir()), "private-create-"),
  );
  roots.push(root);
  const path = join(root, "leaf");
  const security =
    process.platform === "win32"
      ? privateFileGuard(windowsPrivateFiles(), {
          requireOwner: true,
          protectDirectories: false,
        })
      : undefined;
  security?.directory(root, true);
  const create = (data = first) =>
    createPrivateExclusive(
      path,
      data,
      security && {
        holdPrivateParent: (parent) => {
          const held = prepareWindowsDevicePath(parent, security, true);
          try {
            security.directory(held.root);
            return { path: held.root, close: () => held.close() };
          } catch (error) {
            held.close();
            throw error;
          }
        },
        secureDirectory: (staging) => security.directory(staging, true),
        verifyFile: (file) => security.file(file),
      },
    );
  return { root, path, create, security };
}

active(
  "creates owner-only under umask 022 and releases the rollback pin",
  () => {
    const { root, path, create, security } = fixture();
    const windows = process.platform === "win32";
    const previous = windows ? undefined : process.umask(0o022);
    const created = (() => {
      try {
        return create();
      } finally {
        if (previous !== undefined) process.umask(previous);
      }
    })();
    expect(created).toMatchObject({
      durability: windows ? "unconfirmed" : "confirmed",
    });
    created.release();
    created.rollback();
    if (windows) security!.file(path);
    else expect(fs.statSync(path).mode & 0o7777).toBe(0o600);
    expect(fs.readFileSync(path).equals(first)).toBe(true);
    expect(fs.readdirSync(root)).toEqual(["leaf"]);
  },
);

test.skipIf(process.platform !== "linux")(
  "verifies and restores owner permissions under umask 777",
  () => {
    const { path, create } = fixture();
    const previous = process.umask(0o777);
    try {
      create().release();
    } finally {
      process.umask(previous);
    }
    expect(fs.statSync(path).mode & 0o7777).toBe(0o600);
  },
);

active("refuses an existing target and preserves its bytes", () => {
  const { root, path, create } = fixture();
  create().release();
  expect(() => create(other)).toThrow("Private file");
  expect(fs.readFileSync(path).equals(first)).toBe(true);
  expect(fs.readdirSync(root)).toEqual(["leaf"]);
});

test.skipIf(process.platform !== "linux")(
  "refuses a dangling symlink and leaves its referent absent",
  () => {
    const { root, path, create } = fixture();
    const missing = join(root, "missing");
    fs.symlinkSync(missing, path);
    expect(() => create()).toThrow("Private file");
    expect(fs.lstatSync(path).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(missing)).toBe(false);
  },
);

active("rolls back after the caller's hash commit fails", async () => {
  const { root, path, create } = fixture();
  const commitHash = () => {
    expect(fs.readFileSync(path).equals(first)).toBe(true);
    return Promise.reject(new Error("hash commit failed"));
  };
  const created = create();
  try {
    await commitHash();
  } catch (error) {
    created.rollback();
    expect(error).toEqual(new Error("hash commit failed"));
  } finally {
    created.release();
  }
  expect(fs.readdirSync(root)).toEqual([]);
});

active.each(["removed", "replaced"] as const)(
  "refuses publication when the final name is %s during stage cleanup",
  (change) => {
    const { path, create } = fixture();
    const rmdir = fs.rmdirSync;
    const cleanup = spyOn(fs, "rmdirSync").mockImplementation((directory) => {
      rmdir(directory);
      if (
        typeof directory !== "string" ||
        !basename(directory).startsWith(".private-")
      )
        return;
      fs.unlinkSync(path);
      if (change === "replaced")
        fs.writeFileSync(path, other, { flag: "wx", mode: 0o600 });
    });
    try {
      expect(() => create().release()).toThrow("Private file");
      if (change === "replaced")
        expect(fs.readFileSync(path).equals(other)).toBe(true);
      else expect(fs.existsSync(path)).toBe(false);
    } finally {
      cleanup.mockRestore();
    }
  },
);

active("refuses rollback after a name is replaced with identical bytes", () => {
  const { root, path, create } = fixture();
  const created = create();
  try {
    fs.unlinkSync(path);
    fs.writeFileSync(path, first, { mode: 0o600 });
    const { dev, ino } = fs.lstatSync(path, { bigint: true });
    expect(() => created.rollback()).toThrow("Private file");
    expect(fs.lstatSync(path, { bigint: true })).toMatchObject({ dev, ino });
    expect(fs.readFileSync(path).equals(first)).toBe(true);
    expect(fs.readdirSync(root)).toEqual(["leaf"]);
  } finally {
    created.release();
  }
});

test.skipIf(process.platform !== "linux")(
  "removes a failed partial write without allocating a quarantine inode",
  () => {
    const { path, create } = fixture();
    let partialWrite = false;
    const write = spyOn(fs, "writeFileSync").mockImplementation(
      (descriptor) => {
        if (typeof descriptor !== "number")
          throw new Error("Expected a descriptor");
        fs.writeSync(descriptor, first.subarray(0, 1));
        partialWrite = true;
        throw new Error("Injected write failure");
      },
    );
    const makeDirectory = fs.mkdirSync;
    const mkdir = spyOn(fs, "mkdirSync").mockImplementation((path, options) => {
      if (partialWrite) throw new Error("Injected quarantine creation failure");
      return makeDirectory(path, options);
    });
    try {
      expect(() => create()).toThrow("Private file");
      expect(partialWrite).toBe(true);
      expect(fs.existsSync(path)).toBe(false);
    } finally {
      mkdir.mockRestore();
      write.mockRestore();
    }
    create().release();
  },
);

test.skipIf(process.platform !== "linux")(
  "keeps the final name available during a write that fails",
  () => {
    const { path, create } = fixture();
    const writeFile = fs.writeFileSync;
    let publishedReplacement = false;
    const write = spyOn(fs, "writeFileSync").mockImplementation(
      (descriptor) => {
        if (typeof descriptor !== "number")
          throw new Error("Expected a descriptor");
        fs.writeSync(descriptor, first.subarray(0, 1));
        writeFile(path, other, { flag: "wx", mode: 0o600 });
        publishedReplacement = true;
        throw new Error("Injected write failure");
      },
    );
    try {
      expect(() => create()).toThrow("Private file");
      expect(publishedReplacement).toBe(true);
      expect(fs.readFileSync(path).equals(other)).toBe(true);
    } finally {
      write.mockRestore();
    }
  },
);

active("preserves an in-place rewrite with the same byte length", () => {
  const { path, create } = fixture();
  const created = create();
  try {
    const before = fs.lstatSync(path, { bigint: true });
    fs.writeFileSync(path, other);
    expect(fs.lstatSync(path, { bigint: true })).toMatchObject({
      dev: before.dev,
      ino: before.ino,
      size: before.size,
    });
    expect(() => created.rollback()).toThrow("Private file");
    expect(fs.readFileSync(path).equals(other)).toBe(true);
  } finally {
    created.release();
  }
});

test.skipIf(process.platform !== "linux")(
  "a rollback failure keeps the receipt usable for a second attempt",
  () => {
    const { root, path, create } = fixture();
    const created = create();
    try {
      const mkdir = spyOn(fs, "mkdirSync").mockImplementation(() => {
        throw new Error("Injected quarantine creation failure");
      });
      try {
        expect(() => created.rollback()).toThrow("Private file");
        expect(fs.existsSync(path)).toBe(true);
      } finally {
        mkdir.mockRestore();
      }
      created.rollback();
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      created.release();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "refuses creation before writing when the quarantine recovery path cannot fit",
  () => {
    const { root } = fixture();
    const { createPrivateExclusive } = require(modulePath) as {
      createPrivateExclusive: Create;
    };
    let parent = root;
    while (Buffer.byteLength(parent) < 3900) {
      parent = join(parent, "nested".repeat(20));
      fs.mkdirSync(parent, 0o700);
    }
    parent = join(parent, "p".repeat(4050 - Buffer.byteLength(parent) - 1));
    fs.mkdirSync(parent, 0o700);
    const leaf = join(parent, "leaf");
    expect(() => createPrivateExclusive(leaf, first).release()).toThrow(
      "Private file",
    );
    expect(fs.readdirSync(parent)).toEqual([]);
  },
);

active("leaves a replaced stage entry and reports incomplete cleanup", () => {
  const { path, create } = fixture();
  const link = fs.linkSync;
  let stageEntry: string | undefined;
  const publish = spyOn(fs, "linkSync").mockImplementation((source, target) => {
    link(source, target);
    if (typeof source !== "string") throw new Error("Expected a stage path");
    fs.unlinkSync(source);
    fs.writeFileSync(source, other, { flag: "wx", mode: 0o600 });
    stageEntry = source;
  });
  try {
    expect(() => create().release()).toThrow(
      expect.objectContaining({
        reasonId: "private-create-cleanup-incomplete",
      }),
    );
    expect(fs.existsSync(path)).toBe(false);
    expect(fs.readFileSync(stageEntry!).equals(other)).toBe(true);
  } finally {
    publish.mockRestore();
  }
});

active("preserves a same-size output rewrite during automatic rollback", () => {
  const { path, create } = fixture();
  const unlink = fs.unlinkSync;
  let rewritten = false;
  const removal = spyOn(fs, "unlinkSync").mockImplementation((entry) => {
    if (
      typeof entry === "string" &&
      basename(entry) === "entry" &&
      !rewritten
    ) {
      fs.writeFileSync(path, other);
      rewritten = true;
      throw new Error("Injected stage cleanup failure after rewrite");
    }
    unlink(entry);
  });
  try {
    expect(() => create().release()).toThrow(
      expect.objectContaining({
        reasonId: "private-create-cleanup-incomplete",
      }),
    );
    expect(rewritten).toBe(true);
    expect(fs.readFileSync(path).equals(other)).toBe(true);
  } finally {
    removal.mockRestore();
  }
});

test.skipIf(process.platform !== "win32")(
  "rolls back publication and retries cleanup after the first staging unlink fails",
  () => {
    const { root, path, create } = fixture();
    const unlink = fs.unlinkSync;
    let stageAttempts = 0;
    const removal = spyOn(fs, "unlinkSync").mockImplementation((entry) => {
      if (
        typeof entry === "string" &&
        entry.endsWith("\\entry") &&
        ++stageAttempts === 1
      )
        throw new Error("Injected stage cleanup failure");
      unlink(entry);
    });
    try {
      expect(() => create()).toThrow("Private file");
      expect(stageAttempts).toBe(2);
      expect(fs.existsSync(path)).toBe(false);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      removal.mockRestore();
    }
  },
);

active("reports a staging entry that cannot be removed", () => {
  const { root, path, create } = fixture();
  const unlink = fs.unlinkSync;
  const removal = spyOn(fs, "unlinkSync").mockImplementation((entry) => {
    if (typeof entry === "string" && basename(entry) === "entry")
      throw new Error("Injected persistent stage cleanup failure");
    unlink(entry);
  });
  try {
    expect(() => create().release()).toThrow(
      expect.objectContaining({
        reasonId: "private-create-cleanup-incomplete",
      }),
    );
    expect(fs.existsSync(path)).toBe(false);
    const [stage] = fs.readdirSync(root);
    expect(stage).toStartWith(".private-");
    expect(fs.readFileSync(join(root, stage!, "entry")).equals(first)).toBe(
      true,
    );
  } finally {
    removal.mockRestore();
  }
});
