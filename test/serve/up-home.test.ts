import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { requirePrivateEntry } from "../../src/adapters/store-sqlite/private-files.ts";
import { expect, test } from "bun:test";
import {
  closeSync,
  linkSync,
  openSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as commands from "../../src/assembly/serve/commands.ts";

for (const [kind, reason] of [
  ["owner", "not owned"],
  ["shared", "other accounts"],
  ["link", "link"],
  ["disk", "disk"],
] as const)
  test(
    "private home explains " + kind,
    () => {
      expect(commands.homeFailure(kind)).toContain(reason);
    },
    3000,
  );

for (const name of [
  "x.sqlite-wal",
  "admin.token.12345678-1234-1234-1234-123456789abc.tmp",
])
  for (const present of [true, false])
    test(
      name + " refused only if still present " + present,
      () => {
        const root = mkdtempSync(join(tmpdir(), "side-"));
        try {
          const file = join(root, name);
          if (present) writeFileSync(file, "");
          const check = () =>
            commands.checkedEntry(file, () => {
              throw new Error("owner unavailable");
            });
          if (present) expect(check).toThrow("owner unavailable");
          else expect(check()).toBeUndefined();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
      3000,
    );

test("home details retain only the entry and system code", () => {
  const root = join(tmpdir(), "account");
  const error = Object.assign(new Error("S-1-5-18"), {
    code: "EACCES",
    path: join(root, "index.sqlite-wal"),
  });
  expect(commands.homeDetail(error, root)).toBe(" (index.sqlite-wal EACCES)");
  expect(
    commands.homeDetail(new Error("Windows security API failed (32)"), root),
  ).toBe(" (Windows 32)");
  expect(
    commands.homeDetail(
      Object.assign(error, { code: "E_ACCOUNT", path: root }),
      root,
    ),
  ).toBe("");
}, 3000);

test.skipIf(process.platform !== "win32")(
  "a listed SQLite journal pending deletion no longer needs owner verification",
  async () => {
    const { default: koffi } = await import("koffi");
    const kernel32 = koffi.load("kernel32.dll");
    const open = kernel32.func(
      "intptr_t __stdcall CreateFileW(str16,uint32_t,uint32_t,void*,uint32_t,uint32_t,void*)",
    );
    const dispose = kernel32.func(
      "bool __stdcall SetFileInformationByHandle(intptr_t,int,void*,uint32_t)",
    );
    const close = kernel32.func("bool __stdcall CloseHandle(intptr_t)");
    const root = mkdtempSync(join(tmpdir(), "side-"));
    const file = join(root, "serve.lock.sqlite-journal");
    const held = openSync(file, "w+");
    try {
      const handle: unknown = open(file, 0x10000, 7, null, 3, 0, null);
      try {
        expect(dispose(handle, 4, Buffer.from([1]), 1)).toBeTrue();
      } finally {
        close(handle);
      }
      expect(readdirSync(root)).toContain("serve.lock.sqlite-journal");
      const native = windowsPrivateFiles();
      const check = () => requirePrivateEntry(native, file, false, true);
      expect(check).toThrow();
      expect(commands.checkedEntry(file, check)).toBeUndefined();
    } finally {
      closeSync(held);
      rmSync(root, { recursive: true, force: true });
    }
  },
  3000,
);

test("home details name a token file in any case the system accepts", () => {
  const root = join(tmpdir(), "account");
  const error = Object.assign(new Error("Windows security API failed (5)"), {
    path: join(root, "ADMIN.TOKEN"),
  });
  expect(commands.homeDetail(error, root)).toBe(
    process.platform === "win32" ? " (ADMIN.TOKEN Windows 5)" : " (Windows 5)",
  );
}, 3000);

test.skipIf(process.platform !== "win32")(
  "a refused lock is named before the Home is opened",
  () => {
    const root = mkdtempSync(join(tmpdir(), "lock-"));
    try {
      const lock = join(root, "serve.lock.sqlite");
      writeFileSync(lock, "");
      linkSync(lock, join(root, "second"));
      expect(() => commands.hasServeLock(root)).toThrow("(serve.lock.sqlite)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  3000,
);
