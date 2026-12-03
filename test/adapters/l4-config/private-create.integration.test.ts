import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as durable from "../../../src/adapters/fs/durable-io.ts";

setDefaultTimeout(30_000);

type Handle = { release(): void; rollback(): void };
type Create = (path: string, bytes: Buffer, hooks?: object) => Handle;
function create(path: string, hooks?: object) {
  const operation = Reflect.get(durable, "createPrivateExclusive") as Create;
  expect(operation).toBeFunction();
  return operation(path, bytes, hooks);
}
const linux = test.skipIf(process.platform !== "linux");
const refused = expect.objectContaining({
  reasonId: "private-create-conflict",
});
const bytes = Buffer.from("board data");
const folders: string[] = [];
const fail = () => {
  throw new Error("injected failure");
};

afterEach(() => {
  for (const root of folders.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(
    join(fs.realpathSync(tmpdir()), "private-create-"),
  );
  folders.push(root);
  const parent = join(root, "private");
  fs.mkdirSync(parent, 0o700);
  return { root, parent, path: join(parent, "leaf") };
}

function identity(path: string) {
  const { dev, ino } = fs.lstatSync(path, { bigint: true });
  return { dev, ino };
}

const other = test.skipIf(process.platform === "linux");
other("typed refusal on macOS and Windows", () => {
  const { path, parent } = fixture();
  const error = { reasonId: "private-create-unsupported" };
  expect(() => create(path, { open: fail })).toThrow(
    expect.objectContaining(error),
  );
  expect(fs.readdirSync(parent)).toEqual([]);
});
const masks = [0o022, 0o777, 0o000];
linux.each(masks)("0600 with umask %s and one release", (mask) => {
  const { path } = fixture();
  const previous = process.umask(mask);
  const descriptors: number[] = [];
  function close(fd: number) {
    descriptors.push(fd);
    fs.closeSync(fd);
  }
  try {
    const handle = create(path, { close });
    expect(mode(path)).toBe(0o600);
    expect(fs.readFileSync(path)).toEqual(bytes);
    handle.release();
    handle.release();
    handle.rollback();
    expect(descriptors).toHaveLength(1);
    expect(fs.readFileSync(path)).toEqual(bytes);
  } finally {
    process.umask(previous);
  }
});
function mode(path: string) {
  return fs.statSync(path).mode & 0o7777;
}

linux.each([
  "existing",
  "dangling",
  "linked ancestor",
  "borrowed",
  "writable ancestor",
])("refuses %s without namespace or permission changes", (kind) => {
  const { root, parent, path } = fixture();
  const alias = join(root, "alias");
  if (kind === "existing") fs.writeFileSync(path, bytes);
  if (kind === "dangling") fs.symlinkSync("absent", path);
  if (kind === "linked ancestor") fs.symlinkSync(parent, alias);
  if (kind === "borrowed") fs.chmodSync(parent, 0o750);
  if (kind === "writable ancestor") fs.chmodSync(root, 0o777);
  const modes = [root, parent].map((entry) => fs.statSync(entry).mode);
  const entries = fs.readdirSync(parent);
  const before = entries.length ? identity(path) : undefined;
  let opened = 0;
  function open(name: string, flags: string, mode: number) {
    opened++;
    return fs.openSync(name, flags, mode);
  }
  const hooks = { open, mkdir: fail, rename: fail, unlink: fail };
  const target = kind === "linked ancestor" ? join(alias, "leaf") : path;
  expect(() => create(target, hooks)).toThrow(refused);
  expect(opened).toBe(entries.length ? 1 : 0);
  expect(fs.readdirSync(parent)).toEqual(entries);
  expect([root, parent].map((entry) => fs.statSync(entry).mode)).toEqual(modes);
  if (before) expect(identity(path)).toEqual(before);
});

const replacements = ["same bytes", "symlink", "folder", "moved", "missing"];
linux.each(replacements)("rollback refuses %s and settles", (kind) => {
  const { path, parent } = fixture();
  const moved = join(parent, "moved");
  const handle = create(path);
  fs.renameSync(path, moved);
  if (kind === "same bytes") fs.writeFileSync(path, bytes);
  if (kind === "symlink") fs.symlinkSync("moved", path);
  if (kind === "folder") fs.mkdirSync(path);
  if (kind === "missing") fs.unlinkSync(moved);
  const hasReplacement = !["moved", "missing"].includes(kind);
  const before = hasReplacement ? identity(path) : undefined;
  expect(() => handle.rollback()).toThrow(refused);
  if (before) expect(identity(path)).toEqual(before);
  else expect(fs.existsSync(path)).toBe(false);
  if (kind !== "missing") expect(fs.readFileSync(moved)).toEqual(bytes);
  const expected = before ? ["leaf", "moved"] : ["moved"];
  expect(fs.readdirSync(parent).sort()).toEqual(
    kind === "missing" ? [] : expected,
  );
  handle.rollback();
  handle.release();
});

const races = [false, true];
linux.each(races)("replacement survives seam (restore=%s)", (restore) => {
  const { path, parent } = fixture();
  let replacement: ReturnType<typeof identity> | undefined;
  let captured: string | undefined;
  const insert = () => {
    fs.writeFileSync(path, "replacement");
    replacement = identity(path);
  };
  function rename(from: string, to: string) {
    fs.renameSync(from, to);
    if (restore && from === path) {
      captured = to;
      insert();
    }
  }
  function unlink(entry: string) {
    if (!restore) insert();
    fs.unlinkSync(entry);
  }
  const handle = create(path, { rename, unlink });
  if (restore) {
    fs.renameSync(path, join(parent, "moved"));
    fs.writeFileSync(path, "captured replacement");
  }
  const before = restore ? identity(path) : undefined;
  expect(() => handle.rollback()).toThrow(refused);
  expect(replacement).toEqual(identity(path));
  expect(fs.readFileSync(path, "utf8")).toBe("replacement");
  if (captured) {
    expect(before).toEqual(identity(captured));
    expect(fs.readFileSync(captured, "utf8")).toBe("captured replacement");
  } else expect(fs.readdirSync(parent)).toEqual(["leaf"]);
});

const points = [
  "open",
  "fstat",
  "zero inode",
  "chmod",
  "write",
  "fsync",
  "syncParent",
];
linux.each(points)("creation failure at %s cleans up", (point) => {
  const { path, parent } = fixture();
  let closed = 0;
  function close(fd: number) {
    closed++;
    fs.closeSync(fd);
  }
  function fstat(fd: number) {
    return Object.assign(fs.fstatSync(fd, { bigint: true }), { ino: 0n });
  }
  let calls = 0;
  function syncParent(entry: string) {
    if (++calls === 1) fail();
    durable.syncParentDirectory(entry);
  }
  const overrides = {
    "zero inode": { fstat },
    write: { write: () => 0 },
    syncParent: { syncParent },
  };
  const hooks = Reflect.get(overrides, point) ?? { [point]: fail };
  expect(() => create(path, { ...hooks, close })).toThrow();
  expect(fs.readdirSync(parent)).toEqual([]);
  expect(closed).toBe(point === "open" ? 0 : 1);
});

linux("writes partial chunks and rolls back once with a close error", () => {
  const { path, parent } = fixture();
  let writes = 0;
  let closes = 0;
  const handle = create(path, {
    write(fd: number, buffer: Buffer, offset: number) {
      writes++;
      return fs.writeSync(fd, buffer, offset, 1);
    },
    close(fd: number) {
      closes++;
      fs.closeSync(fd);
      fail();
    },
  });
  expect(fs.readFileSync(path)).toEqual(bytes);
  expect(writes).toBe(bytes.length);
  expect(() => handle.rollback()).toThrow("injected failure");
  handle.release();
  handle.rollback();
  expect(closes).toBe(1);
  expect(fs.readdirSync(parent)).toEqual([]);
});

linux("preserves the original when the quarantined unlink fails", () => {
  const { path, parent } = fixture();
  const handle = create(path, { unlink: fail });
  const before = identity(path);
  expect(() => handle.rollback()).toThrow("injected failure");
  expect(identity(path)).toEqual(before);
  expect(fs.readFileSync(path)).toEqual(bytes);
  expect(fs.readdirSync(parent)).toEqual(["leaf"]);
});

const setfacl = Bun.which("setfacl");
const acl = test.skipIf(process.platform !== "linux" || !setfacl);
acl(
  `default ACL mask stays private${setfacl ? "" : " (setfacl unavailable)"}`,
  () => {
    const { path, parent } = fixture();
    const uid = process.geteuid?.() === 65534 ? 65533 : 65534;
    expect(spawnSync(setfacl!, ["-m", `d:u:${uid}:rwx`, parent]).status).toBe(
      0,
    );
    let quarantineMode: number | undefined;
    const handle = create(path, {
      unlink(entry: string) {
        quarantineMode = mode(join(entry, ".."));
        fs.unlinkSync(entry);
      },
    });
    expect(mode(path)).toBe(0o600);
    handle.rollback();
    expect(quarantineMode).toBe(0o700);
    expect(fs.readdirSync(parent)).toEqual([]);
  },
);

const getfacl = Bun.which("getfacl");
const aclRead = test.skipIf(
  process.platform !== "linux" || !setfacl || !getfacl,
);
aclRead("borrowed ACL stays unchanged (requires setfacl and getfacl)", () => {
  const { path, parent } = fixture();
  const uid = process.geteuid?.() === 65534 ? 65533 : 65534;
  expect(spawnSync(setfacl!, ["-m", `u:${uid}:rwx`, parent]).status).toBe(0);
  const access = () => spawnSync(getfacl!, ["-c", parent]).stdout;
  const before = access();
  expect(() => create(path)).toThrow(refused);
  expect(access()).toEqual(before);
  expect(fs.readdirSync(parent)).toEqual([]);
});
