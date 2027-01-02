import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { requirePrivateEntry } from "../../src/adapters/store-sqlite/private-files.ts";
import { expect, test } from "bun:test";
import {
  renameSync,
  closeSync,
  linkSync,
  openSync,
  readdirSync,
  mkdirSync,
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
      expect(() => commands.hasServeLock(root)).toThrow(
        "(lock check serve.lock.sqlite)",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  3000,
);

for (const name of [
  "index.sqlite-wal",
  "index.sqlite-shm",
  "index.sqlite-journal",
  "admin.token.12345678-1234-1234-1234-123456789abc.tmp",
  "index.sqlite",
  "admin.token",
])
  for (const outcome of [
    "private",
    "foreign",
    "gone",
    "changing",
    "linked",
  ] as const)
    test(
      name + " changes during ACL inspection: " + outcome,
      async () => {
        const root = mkdtempSync(join(tmpdir(), "home-"));
        const file = join(root, name);
        const durable = name === "index.sqlite" || name === "admin.token";
        let changes = 0;
        let reads = 0;
        const native = {
          sid: "SY",
          owner: (path: string) =>
            path === file && changes && outcome === "foreign" ? "other" : "SY",
          read(path: string) {
            if (path === root) return "D:P(A;OICI;FA;;;SY)";
            reads++;
            if (!changes || outcome === "changing") {
              renameSync(file, join(root, "old-" + changes++));
              if (outcome !== "gone") writeFileSync(file, "");
              if (outcome === "linked") linkSync(file, join(root, "alias"));
              return "D:";
            }
            return "D:P(A;;FA;;;SY)";
          },
          protect() {
            throw new Error("unexpected repair");
          },
        };
        try {
          writeFileSync(file, "");
          const open = commands.secureServeUpHome(root, () => native);
          if (
            durable ||
            outcome === "foreign" ||
            outcome === "changing" ||
            outcome === "linked"
          ) {
            await expect(open).rejects.toThrow(name);
            if (durable) await expect(open).rejects.toThrow(/changed.*again/i);
            expect(changes).toBeLessThanOrEqual(6);
          } else {
            await open;
            if (outcome === "private") expect(reads).toBeGreaterThanOrEqual(4);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
      3000,
    );

test("Home reports the failing folder step without native error text", async () => {
  const root = mkdtempSync(join(tmpdir(), "home-"));
  try {
    const open = commands.secureServeUpHome(root, () => ({
      sid: "SY",
      owner: () => "SY",
      read() {
        throw new Error(root + " secret");
      },
      protect() {},
    }));
    await expect(open).rejects.toThrow(/\(directory access Home\)$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 3000);
for (const outcome of ["gone", "replaced", "continuous"])
  test(
    "project side files during Home checks: " + outcome,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "home-"));
      const paths = Array.from(
        { length: outcome === "continuous" ? 1 : 5 },
        (_, i) => join(root, "project" + i + ".sqlite-wal"),
      );
      const changed = new Set<string>();
      const verified = new Map<string, number>();
      let moves = 0;
      function change(path: string) {
        if (changed.has(path) && outcome !== "continuous") return;
        renameSync(path, join(root, "old-" + moves++));
        changed.add(path);
        if (outcome !== "gone") writeFileSync(path, "");
      }
      try {
        for (const path of paths) writeFileSync(path, "");
        const open = commands.secureServeUpHome(root, () => ({
          sid: "SY",
          owner(path) {
            if (path === paths[0] && outcome !== "replaced") change(path);
            return "SY";
          },
          read(path) {
            if (path === root) {
              if (outcome === "gone") change(paths[4]!);
              return "D:P(A;OICI;FA;;;SY)";
            }
            if (changed.has(path))
              verified.set(path, (verified.get(path) ?? 0) + 1);
            if (outcome !== "gone" || path !== paths[4]) change(path);
            return verified.has(path) && outcome !== "continuous"
              ? "D:P(A;;FA;;;SY)"
              : "D:";
          },
          protect() {
            throw new Error("unexpected repair");
          },
        }));
        if (outcome === "continuous") {
          await expect(open).rejects.toThrow("project0.sqlite-wal");
          expect(moves).toBeLessThanOrEqual(3);
        } else {
          await open;
          expect(changed.size).toBe(5);
          if (outcome === "replaced")
            for (const path of paths)
              expect(verified.get(path)).toBeGreaterThanOrEqual(3);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    5000,
  );

test("the last Home scan checks a newly arrived side file", async () => {
  const root = mkdtempSync(join(tmpdir(), "home-"));
  const file = join(root, "late.sqlite-shm");
  try {
    await expect(
      commands.secureServeUpHome(root, () => ({
        sid: "SY",
        owner: (path) => (path === file ? "other" : "SY"),
        read() {
          writeFileSync(file, "");
          return "D:P(A;OICI;FA;;;SY)";
        },
        protect() {},
      })),
    ).rejects.toThrow("late.sqlite-shm");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 3000);
for (const scenario of [
  "late",
  "several",
  "gone again",
  "folder",
  "temporary churn",
  "project churn",
])
  test(
    "Home final scan " + scenario,
    async () => {
      const parent = mkdtempSync(join(tmpdir(), "home-"));
      const root = mkdtempSync(join(parent, "root-"));
      const first = join(root, "index.sqlite-wal");
      const late = join(root, "late.sqlite-shm");
      let started = false;
      let moves = 0;
      const changed = new Set<string>();
      try {
        const open = commands.secureServeUpHome(root, () => ({
          sid: "SY",
          owner(path) {
            return path === late ? "other" : "SY";
          },
          read(path) {
            if (path === root) {
              if (!started) {
                started = true;
                if (scenario === "folder") {
                  renameSync(root, join(parent, "old"));
                  mkdirSync(root);
                } else if (scenario === "several")
                  for (let i = 0; i < 4; i++)
                    writeFileSync(join(root, "p" + i + ".sqlite-wal"), "");
                else writeFileSync(first, "");
              }
              return "D:P(A;OICI;FA;;;SY)";
            }
            if (scenario === "late") writeFileSync(late, "");
            if (scenario.endsWith("churn") && ++moves < 150)
              writeFileSync(
                join(
                  root,
                  scenario === "project churn"
                    ? "p" + moves + ".sqlite-wal"
                    : "admin.token.12345678-1234-1234-1234-" +
                        String(moves).padStart(12, "0") +
                        ".tmp",
                ),
                "",
              );
            if (
              (scenario === "several" || scenario === "gone again") &&
              !changed.has(path)
            ) {
              changed.add(path);
              renameSync(path, join(parent, "old" + changed.size));
              writeFileSync(path, "");
              if (scenario === "gone again") queueMicrotask(() => rmSync(path));
              return "D:";
            }
            return "D:P(A;;FA;;;SY)";
          },
          protect() {},
        }));
        if (scenario === "late")
          await expect(open).rejects.toThrow("late.sqlite-shm");
        else if (scenario === "folder")
          await expect(open).rejects.toThrow(/changed.*again.*Home/i);
        else if (scenario.endsWith("churn"))
          await expect(open).rejects.toThrow(/list.*(sqlite-wal|tmp)/);
        else {
          await open;
          expect(changed.size).toBe(scenario === "several" ? 4 : 1);
        }
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    },
    5000,
  );

for (const kind of ["temporary", "present", "vanished"])
  test(
    "late Home name limit is final for " + kind + " files",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "home-"));
      let passes = 0;
      let added = false;
      try {
        const open = commands.secureServeUpHome(root, () => {
          passes++;
          return {
            sid: "SY",
            owner: () => "SY",
            protect() {},
            read(path) {
              if (path !== root) return "D:P(A;;FA;;;SY)";
              if (!added) {
                added = true;
                for (let i = 0; i < 129; i++) {
                  const name =
                    kind === "temporary"
                      ? "admin.token.12345678-1234-1234-1234-" +
                        String(i).padStart(12, "0") +
                        ".tmp"
                      : "p" + i + ".sqlite-wal";
                  writeFileSync(join(root, name), "");
                }
                if (kind === "vanished")
                  queueMicrotask(() => {
                    for (const name of readdirSync(root))
                      rmSync(join(root, name));
                  });
              }
              return "D:P(A;OICI;FA;;;SY)";
            },
          };
        });
        await expect(open).rejects.toThrow(
          kind === "temporary"
            ? /Home folder keeps changing.*again.*list.*admin[.]token.*[.]tmp/i
            : /Home folder keeps changing.*again.*list.*p[0-9]+[.]sqlite-wal/i,
        );
        expect(passes).toBe(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    5000,
  );

for (const outcome of [
  "private",
  "alias",
  "write",
  "read",
  "extra",
  "inherited",
  "wrong",
  "swap",
] as const)
  test(
    "Home native ACL replacement: " + outcome,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "home-"));
      const file = join(root, "index.sqlite");
      const sid = "S-1-5-18";
      const writes: string[] = [];
      try {
        writeFileSync(file, "");
        const open = commands.secureServeUpHome(root, () => ({
          sid,
          aliases: ["SY"],
          owner: () => sid,
          read(path) {
            if (path === root) return `D:P(A;OICI;FA;;;${sid})`;
            if (!writes.length)
              return `D:AI(D;;FR;;;BG)(A;ID;FA;;;${sid})(A;ID;FR;;;AU)`;
            if (outcome === "read") throw new Error(root + sid);
            if (outcome === "extra") return writes[0] + "(A;;FR;;;AU)";
            if (outcome === "inherited") return "D:AI(A;ID;FA;;;SY)";
            if (outcome === "wrong") return "D:P(A;;FA;;;LA)";
            if (outcome === "alias") return "D:P(A;;FA;;;SY)";
            return writes[0]!;
          },
          protect(path, descriptor) {
            writes.push(descriptor);
            if (outcome === "write") throw new Error(root + sid);
            if (outcome === "swap") {
              renameSync(path, join(root, "old"));
              writeFileSync(path, "");
            }
          },
        }));
        if (outcome === "private" || outcome === "alias") await open;
        else {
          await expect(open).rejects.toThrow(
            outcome === "swap"
              ? /changed/
              : outcome === "read" || outcome === "write"
                ? /disk/
                : /other accounts/,
          );
          await expect(open).rejects.not.toThrow(root);
          await expect(open).rejects.not.toThrow(sid);
        }
        expect(writes).toEqual([`D:P(A;;FA;;;${sid})`]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    3000,
  );
test("numeric codes preserve the underlying failure", () => {
  expect(
    commands.homeDetail(
      Object.assign(
        new Error("secret", {
          cause: Object.assign(new Error(), { code: "EACCES" }),
        }),
        { code: 14 },
      ),
      "root",
    ),
  ).toBe(" (EACCES)");
}, 3000);
for (const [code, text] of [
  ["ENOSPC", "disk is full"],
  ["ELOOP", "loop of links"],
  ["EROFS", "read-only"],
  ["EACCES", "lacks permission"],
  ["EPERM", "lacks permission"],
] as const)
  test(
    "home explains " + code,
    () => {
      expect(
        commands.homeFailure(
          "disk",
          Object.assign(new Error("secret"), { code }),
        ),
      ).toContain(text);
    },
    3000,
  );
