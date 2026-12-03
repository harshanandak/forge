import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

setDefaultTimeout(30_000);

type Hooks = Partial<{
  rename: (from: string, to: string) => void;
  unlink: (path: string) => void;
  syncParent: (path: string) => void;
}>;
type PrivateNamespace = {
  admitPrivateParent(path: string): unknown;
  quarantinePrivateEntry(
    parent: unknown,
    name: string,
    originalFd: number,
    hooks?: Hooks,
  ): void;
};
const modulePath = fileURLToPath(
  new URL("../../../src/adapters/fs/durable-io.ts", import.meta.url),
);
const primitives = () => require(modulePath) as PrivateNamespace;
const linux = test.skipIf(process.platform !== "linux");
test.each(["darwin", "win32"])(
  "refuses %s before inspecting a path",
  (platform) => {
    const host = process.platform;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      const admit = () => primitives().admitPrivateParent("unopened");
      expect(admit).toThrow("UNAVAILABLE:");
      expect(admit).toThrow(
        expect.objectContaining({ reasonId: "private-create-unsupported" }),
      );
    } finally {
      Object.defineProperty(process, "platform", { value: host });
    }
  },
);
const conflict = { reasonId: "private-create-conflict" };
const roots: string[] = [];
const pins: number[] = [];
const inspect = (path: string) => fs.lstatSync(path, { bigint: true });
function identity(path: string) {
  const { dev, ino } = inspect(path);
  return [dev, ino];
}
const bytes = (path: string) => fs.readFileSync(path, "utf8");

function pin(path: string) {
  const fd = fs.openSync(path, "r");
  pins.push(fd);
  return fd;
}

afterEach(() => {
  for (const fd of pins.splice(0)) fs.closeSync(fd);
  for (const root of roots.splice(0))
    fs.rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const tmp = fs.realpathSync(tmpdir());
  const root = fs.mkdtempSync(join(tmp, "private-namespace-"));
  roots.push(root);
  const parent = join(root, "private");
  fs.mkdirSync(parent, 0o700);
  return { root, parent, path: join(parent, "leaf") };
}

function original(hooks?: Hooks) {
  const { parent, path } = fixture();
  const api = primitives();
  const admitted = api.admitPrivateParent(parent);
  fs.writeFileSync(path, "original", { mode: 0o600 });
  const fd = pin(path);
  const rollback = () =>
    api.quarantinePrivateEntry(admitted, "leaf", fd, hooks);
  return { parent, path, rollback };
}

const guards = [
  "linked ancestor",
  "borrowed parent",
  "sticky borrowed parent",
  "writable ancestor",
];
linux.each(guards)("refuses %s without changing mode or names", (kind) => {
  const { root, parent } = fixture();
  const alias = join(root, "alias");
  if (kind === "linked ancestor") fs.symlinkSync(root, alias);
  if (kind === "borrowed parent") fs.chmodSync(parent, 0o750);
  if (kind === "sticky borrowed parent") fs.chmodSync(parent, 0o1750);
  if (kind === "writable ancestor") fs.chmodSync(root, 0o777);
  const target = kind === "linked ancestor" ? join(alias, "private") : parent;
  const before = [inspect(root).mode, inspect(parent).mode];
  expect(() => primitives().admitPrivateParent(target)).toThrow(
    expect.objectContaining(conflict),
  );
  expect([inspect(root).mode, inspect(parent).mode]).toEqual(before);
  expect(fs.readdirSync(parent)).toEqual([]);
});

linux("refuses a root-owned 0700 parent for a non-root caller", () => {
  const { parent } = fixture();
  const caller = spyOn(process, "geteuid").mockReturnValue(
    process.geteuid!() || 1,
  );
  const lstat = fs.lstatSync;
  const stats = spyOn(fs, "lstatSync").mockImplementation(((path, options) => {
    const entry = lstat(path, options);
    if (entry && path === parent) entry.uid = 0n;
    return entry;
  }) as typeof fs.lstatSync);
  try {
    expect(() => primitives().admitPrivateParent(parent)).toThrow(
      expect.objectContaining(conflict),
    );
    expect(fs.readdirSync(parent)).toEqual([]);
  } finally {
    stats.mockRestore();
    caller.mockRestore();
  }
});

const deniedMounts = [
  ["OverlayFS", 0x794c7630],
  ["ramfs", 0x858458f6],
  ["NFS", 0x6969],
  ["CIFS", 0xff534d42],
  ["SMB2", 0xfe534d42],
  ["FUSE", 0x65735546],
  ["9p", 0x01021997],
  ["vboxsf", 0x786f4256],
  ["unknown", 0],
] as const;
linux.each(deniedMounts)(
  "refuses %s with no parent mutation",
  (_name, type) => {
    const { root, parent } = fixture();
    const paths: string[] = [];
    const probe = spyOn(fs, "statfsSync").mockImplementation(((
      path: string,
    ) => {
      paths.push(path);
      return { type: path === root ? type : 0xef53 };
    }) as typeof fs.statfsSync);
    try {
      expect(() => primitives().admitPrivateParent(parent)).toThrow(
        expect.objectContaining(conflict),
      );
      expect(paths.at(-1)).toBe(root);
      expect(inspect(parent).mode & 0o7777n).toBe(0o700n);
      expect(fs.readdirSync(parent)).toEqual([]);
    } finally {
      probe.mockRestore();
    }
  },
);

linux("fails closed when statfs fails at the immediate parent", () => {
  const { parent } = fixture();
  const probe = spyOn(fs, "statfsSync").mockImplementation(((path: string) => {
    if (path === parent) throw new Error("statfs failed");
    return { type: 0xef53 };
  }) as typeof fs.statfsSync);
  try {
    expect(() => primitives().admitPrivateParent(parent)).toThrow(
      expect.objectContaining(conflict),
    );
    expect(fs.readdirSync(parent)).toEqual([]);
  } finally {
    probe.mockRestore();
  }
});

linux.each([0o755, 0o1777])(
  "admits ancestor mode %s and removes only the original",
  (mode) => {
    const { root, parent, path } = fixture();
    fs.chmodSync(root, mode);
    const api = primitives();
    const admitted = api.admitPrivateParent(parent);
    fs.writeFileSync(path, "original");
    const previous = process.umask(0o777);
    try {
      api.quarantinePrivateEntry(admitted, "leaf", pin(path), {
        unlink(captured) {
          expect(inspect(dirname(captured)).mode & 0o7777n).toBe(0o700n);
          fs.unlinkSync(captured);
        },
      });
    } finally {
      process.umask(previous);
    }
    expect(fs.readdirSync(parent)).toEqual([]);
  },
);

const replacements = ["same bytes", "symlink", "directory", "missing"];
linux.each(replacements)("preserves %s and refuses rollback", (kind) => {
  const { parent, path, rollback } = original();
  const moved = join(parent, "moved");
  fs.renameSync(path, moved);
  if (kind === "same bytes") fs.writeFileSync(path, "original");
  if (kind === "symlink") fs.symlinkSync(moved, path);
  if (kind === "directory") fs.mkdirSync(path);
  const before = kind === "missing" ? undefined : identity(path);
  expect(rollback).toThrow(expect.objectContaining(conflict));
  if (before) expect(identity(path)).toEqual(before);
  expect(bytes(moved)).toBe("original");
  const names = before ? ["leaf", "moved"] : ["moved"];
  expect(fs.readdirSync(parent).sort()).toEqual(names);
});

linux("restores a replacement when hard links are denied", () => {
  const { parent, path, rollback } = original();
  fs.renameSync(path, join(parent, "moved"));
  fs.writeFileSync(path, "replacement");
  const id = identity(path);
  const link = spyOn(fs, "linkSync").mockImplementation(() => {
    throw Object.assign(new Error("hard links denied"), { code: "EPERM" });
  });
  try {
    expect(rollback).toThrow(expect.objectContaining(conflict));
    expect(identity(path)).toEqual(id);
    expect(bytes(path)).toBe("replacement");
    expect(fs.readdirSync(parent).sort()).toEqual(["leaf", "moved"]);
  } finally {
    link.mockRestore();
  }
});

linux("refuses a released descriptor before mutation", () => {
  const { parent, path } = fixture();
  const api = primitives();
  const admitted = api.admitPrivateParent(parent);
  fs.writeFileSync(path, "original");
  const fd = fs.openSync(path, "r");
  fs.closeSync(fd);
  expect(() => api.quarantinePrivateEntry(admitted, "leaf", fd)).toThrow(
    expect.objectContaining(conflict),
  );
  expect(fs.readdirSync(parent)).toEqual(["leaf"]);
  expect(bytes(path)).toBe("original");
});

linux("keeps the captured replacement if restoration rename fails", () => {
  let captured = "";
  const { parent, path, rollback } = original({
    rename(from, to) {
      if (captured) throw new Error("injected restoration failure");
      fs.renameSync(from, to);
      captured = to;
    },
  });
  fs.renameSync(path, join(parent, "moved"));
  fs.writeFileSync(path, "replacement");
  const id = identity(path);
  expect(rollback).toThrow(
    expect.objectContaining({
      reasonId: "private-create-restoration-incomplete",
    }),
  );
  expect(fs.existsSync(path)).toBe(false);
  expect(identity(captured)).toEqual(id);
  expect(bytes(captured)).toBe("replacement");
  expect(fs.readdirSync(dirname(captured))).toEqual(["entry"]);
});

linux("pins an unlinked original while refusing its replacement", () => {
  const { parent, path, rollback } = original();
  const fd = pins.at(-1)!;
  fs.unlinkSync(path);
  fs.writeFileSync(path, "replacement");
  const id = identity(path);
  const originalEntry = fs.fstatSync(fd, { bigint: true });
  expect(originalEntry.nlink).toBe(0n);
  expect(id).not.toEqual([originalEntry.dev, originalEntry.ino]);
  expect(rollback).toThrow(expect.objectContaining(conflict));
  expect(identity(path)).toEqual(id);
  expect(bytes(path)).toBe("replacement");
  expect(fs.readdirSync(parent)).toEqual(["leaf"]);
});

linux("reports a completed removal when subsequent durability fails", () => {
  let removed = false;
  const { parent, path, rollback } = original({
    unlink(captured) {
      fs.unlinkSync(captured);
      removed = true;
      fs.writeFileSync(path, "replacement");
    },
    syncParent() {
      if (removed) throw new Error("injected durability failure");
    },
  });
  expect(rollback).toThrow(
    expect.objectContaining({
      reasonId: "private-create-rollback-durability-unconfirmed",
      message:
        "ACCOUNT_INTEGRITY: Private file removed with unconfirmed durability; replacement preserved",
    }),
  );
  expect(fs.readdirSync(parent)).toEqual(["leaf"]);
  expect(bytes(path)).toBe("replacement");
});

linux(
  "preserves a replacement inserted after capture identity is checked",
  () => {
    let replacement: bigint[] = [];
    const { parent, path, rollback } = original({
      unlink(captured) {
        fs.writeFileSync(path, "replacement");
        replacement = identity(path);
        fs.unlinkSync(captured);
      },
    });
    expect(rollback).toThrow(expect.objectContaining(conflict));
    expect(identity(path)).toEqual(replacement);
    expect(bytes(path)).toBe("replacement");
    expect(fs.readdirSync(parent)).toEqual(["leaf"]);
  },
);

linux("preserves both unrelated entries when restoration conflicts", () => {
  let captured = "";
  let replacement: bigint[] = [];
  const { parent, path, rollback } = original({
    rename(from, to) {
      fs.renameSync(from, to);
      captured = to;
      fs.writeFileSync(from, "replacement");
      replacement = identity(from);
    },
  });
  fs.renameSync(path, join(parent, "moved"));
  fs.writeFileSync(path, "captured replacement");
  const before = identity(path);
  expect(rollback).toThrow(
    expect.objectContaining({
      reasonId: "private-create-restoration-incomplete",
    }),
  );
  expect(identity(captured)).toEqual(before);
  expect(bytes(captured)).toBe("captured replacement");
  expect(identity(path)).toEqual(replacement);
  expect(bytes(path)).toBe("replacement");
});

linux.each(["unlink", "syncParent"] as const)(
  "restores on %s failure",
  (point) => {
    let trips = 0;
    const { parent, path, rollback } = original({
      [point](entry: string) {
        if (trips++ === 0) throw new Error("injected failure");
        if (point === "unlink") fs.unlinkSync(entry);
      },
    });
    const id = identity(path);
    expect(rollback).toThrow("injected failure");
    expect(identity(path)).toEqual(id);
    expect(bytes(path)).toBe("original");
    expect(fs.readdirSync(parent)).toEqual(["leaf"]);
  },
);

const setfacl = Bun.which("setfacl");
const getfacl = Bun.which("getfacl");
const acl = test.skipIf(process.platform !== "linux" || !setfacl || !getfacl);
acl(
  "quarantine masks inherited ACLs; borrowed ACLs stay intact (requires ACL tools)",
  () => {
    const { parent, path } = fixture();
    const uid = process.geteuid?.() === 65534 ? 65533 : 65534;
    const grant = (spec: string) => {
      expect(spawnSync(setfacl!, ["-m", spec, parent]).status).toBe(0);
    };
    grant(`d:u:${uid}:rwx`);
    const api = primitives();
    const admitted = api.admitPrivateParent(parent);
    fs.writeFileSync(path, "original", { mode: 0o600 });
    api.quarantinePrivateEntry(admitted, "leaf", pin(path), {
      unlink(captured) {
        expect(inspect(dirname(captured)).mode & 0o7777n).toBe(0o700n);
        fs.unlinkSync(captured);
      },
    });
    grant(`u:${uid}:rwx`);
    const access = () => {
      const result = spawnSync(getfacl!, ["-c", parent]);
      expect(result.status).toBe(0);
      return result.stdout;
    };
    const before = access();
    expect(() => api.admitPrivateParent(parent)).toThrow(
      expect.objectContaining(conflict),
    );
    expect(access()).toEqual(before);
    expect(fs.readdirSync(parent)).toEqual([]);
  },
);
