import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

setDefaultTimeout(30_000);

type Admit = (
  path: string,
  statfs?: (path: string) => { type: number },
) => { readonly path: string; readonly info: fs.BigIntStats };
const modulePath = fileURLToPath(
  new URL("../../../src/adapters/fs/private-admission.ts", import.meta.url),
);
const admit: Admit = (path, statfs) =>
  (require(modulePath) as { admitPrivateParent: Admit }).admitPrivateParent(
    path,
    statfs,
  );
const linux = test.skipIf(process.platform !== "linux");
const outsideLinux = test.skipIf(process.platform === "linux");
const conflict = { reasonId: "private-create-conflict" };
const roots: string[] = [];
const mode = (path: string) => fs.lstatSync(path).mode & 0o7777;

afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const tmp = fs.realpathSync(tmpdir());
  const root = fs.mkdtempSync(join(tmp, "private-admission-"));
  roots.push(root);
  const parent = join(root, "private");
  fs.mkdirSync(parent, 0o700);
  return { root, parent };
}

outsideLinux("refuses the platform before inspecting a path", () => {
  const probe = () => {
    throw new Error("unexpected filesystem probe");
  };
  const operation = () => admit("unopened", probe);
  expect(operation).toThrow("UNAVAILABLE:");
  expect(operation).toThrow(
    expect.objectContaining({ reasonId: "private-create-unsupported" }),
  );
});

const guards = ["linked ancestor", "borrowed parent", "writable ancestor"];
linux.each(guards)("refuses %s without changing mode or names", (kind) => {
  const { root, parent } = fixture();
  const alias = join(root, "alias");
  if (kind === "linked ancestor") fs.symlinkSync(root, alias);
  if (kind === "borrowed parent") fs.chmodSync(parent, 0o1750);
  if (kind === "writable ancestor") fs.chmodSync(root, 0o777);
  const target = kind === "linked ancestor" ? join(alias, "private") : parent;
  const before = [mode(root), mode(parent), fs.readdirSync(parent)];
  expect(() => admit(target)).toThrow(expect.objectContaining(conflict));
  expect([mode(root), mode(parent), fs.readdirSync(parent)]).toEqual(before);
});

linux.each([0o755, 0o1777])(
  "admits trusted ancestor mode %s",
  (permissions) => {
    const { root, parent } = fixture();
    fs.chmodSync(root, permissions);
    const admitted = admit(parent);
    const { dev, ino } = fs.lstatSync(parent, { bigint: true });
    expect(admitted.path).toBe(parent);
    expect(admitted.info).toMatchObject({ dev, ino });
    expect(mode(parent)).toBe(0o700);
  },
);

const refusedMounts = [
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
linux.each(refusedMounts)(
  "refuses %s with no parent mutation",
  (_name, type) => {
    const { root, parent } = fixture();
    const probed: string[] = [];
    expect(() =>
      admit(parent, (path) => {
        probed.push(path);
        return { type: path === root ? type : 0xef53 };
      }),
    ).toThrow(expect.objectContaining(conflict));
    expect(probed.at(-1)).toBe(root);
    expect(mode(parent)).toBe(0o700);
    expect(fs.readdirSync(parent)).toEqual([]);
  },
);

linux("fails closed when statfs fails at the immediate parent", () => {
  const { parent } = fixture();
  expect(() =>
    admit(parent, (path) => {
      if (path === parent) throw new Error("statfs failed");
      return { type: 0xef53 };
    }),
  ).toThrow(expect.objectContaining(conflict));
  expect(fs.readdirSync(parent)).toEqual([]);
});

const setfacl = Bun.which("setfacl");
const getfacl = Bun.which("getfacl");
const acl = test.skipIf(process.platform !== "linux" || !setfacl || !getfacl);
acl("borrowed ACLs stay intact (requires setfacl and getfacl)", () => {
  const { parent } = fixture();
  const uid = process.geteuid?.() === 65534 ? 65533 : 65534;
  expect(spawnSync(setfacl!, ["-m", `u:${uid}:rwx`, parent]).status).toBe(0);
  const access = () => {
    const result = spawnSync(getfacl!, ["-c", parent]);
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const before = access();
  const permissions = mode(parent);
  expect(() => admit(parent)).toThrow(expect.objectContaining(conflict));
  expect(access()).toEqual(before);
  expect(mode(parent)).toBe(permissions);
  expect(fs.readdirSync(parent)).toEqual([]);
});
