import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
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
    original: fs.BigIntStats,
    hooks?: Hooks,
  ): void;
};
const modulePath = fileURLToPath(
  new URL("../../../src/adapters/fs/private-namespace.ts", import.meta.url),
);
const primitives = () => require(modulePath) as PrivateNamespace;
const linux = test.skipIf(process.platform !== "linux");
const conflict = { reasonId: "private-create-conflict" };
const roots: string[] = [];
const inspect = (path: string) => fs.lstatSync(path, { bigint: true });
const identity = (path: string) => [inspect(path).dev, inspect(path).ino];
const bytes = (path: string) => fs.readFileSync(path, "utf8");

afterEach(() => {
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
  const file = inspect(path);
  const rollback = () =>
    api.quarantinePrivateEntry(admitted, "leaf", file, hooks);
  return { parent, path, rollback };
}

const guards = ["linked ancestor", "borrowed parent", "writable ancestor"];
linux.each(guards)("refuses %s without changing mode or names", (kind) => {
  const { root, parent } = fixture();
  const alias = join(root, "alias");
  if (kind === "linked ancestor") fs.symlinkSync(root, alias);
  if (kind === "borrowed parent") fs.chmodSync(parent, 0o750);
  if (kind === "writable ancestor") fs.chmodSync(root, 0o777);
  const target = kind === "linked ancestor" ? join(alias, "private") : parent;
  const before = [inspect(root).mode, inspect(parent).mode];
  expect(() => primitives().admitPrivateParent(target)).toThrow(
    expect.objectContaining(conflict),
  );
  expect([inspect(root).mode, inspect(parent).mode]).toEqual(before);
  expect(fs.readdirSync(parent)).toEqual([]);
});

linux("admits sticky ancestors and removes only the captured original", () => {
  const { root, parent, path } = fixture();
  fs.chmodSync(root, 0o1777);
  const api = primitives();
  const admitted = api.admitPrivateParent(parent);
  fs.writeFileSync(path, "original");
  const previous = process.umask(0o777);
  try {
    api.quarantinePrivateEntry(admitted, "leaf", inspect(path), {
      unlink(captured) {
        expect(inspect(dirname(captured)).mode & 0o7777n).toBe(0o700n);
        fs.unlinkSync(captured);
      },
    });
  } finally {
    process.umask(previous);
  }
  expect(fs.readdirSync(parent)).toEqual([]);
});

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
  expect(rollback).toThrow(expect.objectContaining(conflict));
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
    api.quarantinePrivateEntry(admitted, "leaf", inspect(path), {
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
