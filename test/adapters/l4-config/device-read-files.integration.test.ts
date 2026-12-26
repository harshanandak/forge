import { expect, test, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  renameSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createLinuxDeviceFiles,
  linuxDeviceFiles,
  MAX_DEVICE_LIST_ENTRIES,
  MAX_DEVICE_READ_BYTES,
} from "../../../src/adapters/fs/device-read-files.ts";

import { linuxDeviceFs } from "../../../src/adapters/fs/durable-io.ts";
import type { OpenDeviceFolder } from "../../../src/ports/device-files.ts";

const DENIED = { ok: false, reason: "denied" } as const;
const ALLOW = () => true;

function descriptorTarget(fd: string): string | undefined {
  try {
    return readlinkSync(join("/proc/self/fd", fd)).replace(/ \(deleted\)$/, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function openFdCountAt(folders: readonly string[]): number {
  return readdirSync("/proc/self/fd").filter((fd) => {
    const target = descriptorTarget(fd);
    return target !== undefined && folders.includes(target);
  }).length;
}

function openFdCount(dir: string): number {
  const parents: string[] = [];
  for (let at = dir; at !== "/";) parents.push((at = dirname(at)));
  const inside = readdirSync("/proc/self/fd").filter((fd) => {
    const target = descriptorTarget(fd);
    return target === dir || target?.startsWith(dir + "/");
  }).length;
  return inside + openFdCountAt(parents);
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "forge-device-reader-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function createSocket(path: string): Promise<() => Promise<void>> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  return () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
}

if (process.platform !== "linux") {
  test("non-Linux platforms report unsupported_system", () => {
    expect(linuxDeviceFiles()).toEqual({
      supported: false,
      reason: "unsupported_system",
    });
  }, 10_000);
} else {
  async function expectDenied(dir: string, run: () => Promise<unknown>) {
    const before = openFdCount(dir);
    expect(await run()).toEqual(DENIED);
    expect(openFdCount(dir)).toBe(before);
  }

  test("descriptor counts follow the folder and its parents and ignore unrelated closes", async () => {
    await withTempDir((dir) => {
      const unrelated = openSync("/dev/null", "r");
      const opened: number[] = [];
      try {
        const before = openFdCount(dir);
        closeSync(unrelated);
        expect(openFdCount(dir)).toBe(before);

        const folder = join(dir, "folder");
        mkdirSync(folder);
        writeFileSync(join(folder, "file"), "text");
        for (const path of ["/", dirname(dir), dir, folder, folder + "/file"])
          opened.push(openSync(path, "r"));
        expect(openFdCount(dir)).toBe(before + 5);
        renameSync(folder, join(dir, "renamed"));
        expect(openFdCount(dir)).toBe(before + 5);
        rmSync(dir, { recursive: true });
        expect(openFdCount(dir)).toBe(before + 5);
        for (const fd of opened.splice(0)) closeSync(fd);
        expect(openFdCount(dir)).toBe(before);
      } finally {
        for (const fd of opened) closeSync(fd);
      }
      return Promise.resolve();
    });
  }, 10_000);

  test("missing required flags prevent even the probe open", () => {
    const open = spyOn(linuxDeviceFs, "openDir");
    try {
      for (const key of [
        "O_DIRECTORY",
        "O_NOFOLLOW",
        "O_NONBLOCK",
        "O_NOCTTY",
      ] as const) {
        const saved = constants[key];
        const before = openFdCountAt(["/"]);
        try {
          Reflect.deleteProperty(constants, key);
          expect(linuxDeviceFiles().supported).toBe(false);
          expect(open).not.toHaveBeenCalled();
          expect(openFdCountAt(["/"])).toBe(before);
        } finally {
          Reflect.set(constants, key, saved);
        }
      }
    } finally {
      open.mockRestore();
    }
  }, 10000);

  test("default proc probe rejects missing links, wrong roots and unusable fdinfo", () => {
    for (const method of ["readlink", "readUtf8"] as const) {
      const probe = spyOn(linuxDeviceFs, method);
      try {
        probe
          .mockImplementationOnce(() => {
            throw Error("missing");
          })
          .mockReturnValueOnce("wrong");
        for (let i = 0; i < 2; i++) {
          const before = openFdCountAt(["/"]);
          expect(linuxDeviceFiles().supported).toBe(false);
          expect(openFdCountAt(["/"])).toBe(before);
        }
      } finally {
        probe.mockRestore();
      }
    }
  }, 10000);

  test("a repeated directory entry during rename counts once", async () => {
    await exercise(async (dir, folder) => {
      writeFileSync(join(dir, "plain"), "text");
      const original = linuxDeviceFs.opendir;
      const open = spyOn(linuxDeviceFs, "opendir").mockImplementation(
        (path) => {
          const stream = original(path);
          const entry = stream.readSync();
          let remaining = 2;
          stream.readSync = () => (remaining-- > 0 ? entry : null);
          return stream;
        },
      );
      try {
        expect(await folder.list(1)).toEqual({
          ok: true,
          value: [{ name: "plain", value: "file" }],
          truncated: false,
        });
      } finally {
        open.mockRestore();
      }
    });
  }, 10000);

  test("unknown entries require a verified regular file without following links", async () => {
    await exercise(async (dir, folder) => {
      writeFileSync(join(dir, "plain"), "text");
      mkdirSync(join(dir, "nested"));
      symlinkSync("plain", join(dir, "alias"));
      const original = linuxDeviceFs.opendir;
      const open = spyOn(linuxDeviceFs, "opendir").mockImplementation(
        (path) => {
          const stream = original(path);
          const read = stream.readSync.bind(stream);
          stream.readSync = () => {
            const entry = read();
            if (entry)
              entry.isDirectory =
                entry.isFile =
                entry.isSymbolicLink =
                  () => false;
            return entry;
          };
          return stream;
        },
      );
      try {
        const before = openFdCount(dir);
        expect(await folder.list(10)).toEqual({
          ok: true,
          value: [{ name: "plain", value: "file" }],
          truncated: false,
        });
        expect(openFdCount(dir)).toBe(before);
      } finally {
        open.mockRestore();
      }
    });
  }, 10000);

  test("replacement, rename or symlink after open never changes the bytes returned", async () => {
    for (const action of ["replace", "rename", "link"])
      await exercise(async (dir, folder) => {
        const path = join(dir, "sample"),
          other = join(dir, "other");
        writeFileSync(path, "original");
        writeFileSync(other, "different");
        const original = linuxDeviceFs.openChild;
        const open = spyOn(linuxDeviceFs, "openChild").mockImplementationOnce(
          (target) => {
            const fd = original(target);
            renameSync(path, join(dir, "moved"));
            if (action === "replace") renameSync(other, path);
            if (action === "link") symlinkSync(other, path);
            return fd;
          },
        );
        try {
          const result = await folder.read("sample", 64);
          expect(open).toHaveBeenCalled();
          if (result.ok)
            expect(new TextDecoder().decode(result.value.value)).toBe(
              "original",
            );
        } finally {
          open.mockRestore();
        }
      });
  }, 10000);

  test("reads resolve each name after a swap during listing", async () => {
    await exercise(async (dir, folder) => {
      const a = join(dir, "a"),
        b = join(dir, "b"),
        temp = join(dir, "temp");
      writeFileSync(a, "first");
      writeFileSync(b, "second");
      const original = linuxDeviceFs.openChild;
      const open = spyOn(linuxDeviceFs, "openChild").mockImplementationOnce(
        (path) => {
          const fd = original(path);
          renameSync(a, temp);
          renameSync(b, a);
          renameSync(temp, b);
          return fd;
        },
      );
      try {
        expect(await folder.list(2)).toEqual({
          ok: true,
          value: [
            { name: "a", value: "file" },
            { name: "b", value: "file" },
          ],
          truncated: false,
        });
        for (const [name, text] of [
          ["a", "second"],
          ["b", "first"],
        ] as const) {
          expect(await folder.read(name, 10)).toEqual({
            ok: true,
            value: { name, value: new TextEncoder().encode(text) },
            truncated: false,
          });
        }
      } finally {
        open.mockRestore();
      }
    });
  }, 10000);

  test("refusals close child and directory handles on IO exceptions", async () => {
    await exercise(async (dir, folder) => {
      writeFileSync(join(dir, "sample"), "text");
      for (const method of ["fstat", "readChunk"] as const) {
        const fault = spyOn(linuxDeviceFs, method).mockImplementationOnce(
          () => {
            throw Error("fault");
          },
        );
        try {
          await expectDenied(dir, () => folder.read("sample", 10));
        } finally {
          fault.mockRestore();
        }
      }
      const original = linuxDeviceFs.opendir;
      const open = spyOn(linuxDeviceFs, "opendir").mockImplementationOnce(
        (path) => {
          const stream = original(path);
          stream.readSync = () => {
            throw Error("fault");
          };
          return stream;
        },
      );
      try {
        await expectDenied(dir, () => folder.list(1));
      } finally {
        open.mockRestore();
      }
    });
  }, 10000);
  test("reports unsupported_system when /proc/self/fd is unreadable", () => {
    const adapter = createLinuxDeviceFiles({ procAvailable: () => false });
    expect(adapter).toEqual({
      supported: false,
      reason: "unsupported_system",
    });
  }, 10_000);

  test("rejects symlinks as folder, middle component, child, and swapped folder", async () => {
    await withTempDir(async (base) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("expected Linux adapter");
      const before = openFdCount(base);

      const real = join(base, "real");
      const nested = join(real, "nested");
      const target = join(base, "target");
      const linkFolder = join(base, "link-folder");
      const linkMiddle = join(base, "link-middle");
      const swap = join(base, "swap");
      mkdirSync(nested, { recursive: true });
      mkdirSync(target);
      writeFileSync(join(target, "secret.txt"), "nope");
      writeFileSync(join(real, "ok.txt"), "hello");
      symlinkSync(target, linkFolder);
      symlinkSync(real, linkMiddle);
      symlinkSync(join(target, "secret.txt"), join(real, "child-link.txt"));
      mkdirSync(swap);

      await expectDenied(base, () =>
        adapter.openChosenFolder(linkFolder, ALLOW),
      );
      expect(
        await adapter.openChosenFolder(join(linkMiddle, "nested"), ALLOW),
      ).toEqual(DENIED);

      rmSync(swap, { recursive: true, force: true });
      symlinkSync(target, swap);
      await expectDenied(base, () => adapter.openChosenFolder(swap, ALLOW));

      const opened = await adapter.openChosenFolder(real, ALLOW);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw Error("expected open");
      try {
        await expectDenied(base, () =>
          opened.folder.read("child-link.txt", 64),
        );
        expect(await opened.folder.list(10)).toEqual({
          ok: true,
          value: [{ name: "ok.txt", value: "file" }],
          truncated: false,
        });
      } finally {
        await opened.folder.close();
      }
      expect(openFdCount(base)).toBe(before);
    });
  }, 10_000);

  test("rejects pipe, socket, hard link, hidden name, and missing name with identical denial", async () => {
    await withTempDir(async (base) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("expected Linux adapter");

      const folder = join(base, "folder");
      const outside = join(base, "outside");
      mkdirSync(folder);
      mkdirSync(outside);

      const fifoPath = join(folder, "pipe");
      const mkfifo = spawnSync("mkfifo", [fifoPath]);
      expect(mkfifo.status).toBe(0);

      const socketPath = join(folder, "sock");
      const closeSocket = await createSocket(socketPath);
      try {
        const outsideFile = join(outside, "shared.txt");
        writeFileSync(outsideFile, "shared");
        linkSync(outsideFile, join(folder, "hardlink.txt"));
        writeFileSync(join(folder, ".hidden"), "secret");
        writeFileSync(join(folder, "credentials.json"), "{}");
        writeFileSync(join(folder, "zeta.txt"), "z");
        writeFileSync(join(folder, "alpha.txt"), "a");
        writeFileSync(join(folder, "mid.txt"), "m");

        const before = openFdCount(base);
        const opened = await adapter.openChosenFolder(folder, ALLOW);
        expect(opened.ok).toBe(true);
        if (!opened.ok) throw Error("expected open");
        try {
          for (const name of [
            "pipe",
            "sock",
            "hardlink.txt",
            ".hidden",
            "credentials.json",
            "missing.txt",
          ]) {
            await expectDenied(base, () => opened.folder.read(name, 1024));
          }

          expect(await opened.folder.list(10)).toEqual({
            ok: true,
            value: [
              { name: "alpha.txt", value: "file" },
              { name: "mid.txt", value: "file" },
              { name: "zeta.txt", value: "file" },
            ],
            truncated: false,
          });

          expect(await opened.folder.list(2)).toEqual({
            ok: true,
            value: [
              { name: "alpha.txt", value: "file" },
              { name: "mid.txt", value: "file" },
            ],
            truncated: true,
          });
        } finally {
          await opened.folder.close();
        }
        expect(openFdCount(base)).toBe(before);
      } finally {
        await closeSocket();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    });
  }, 15_000);

  test("validates limits and reports exact truncation boundaries", async () => {
    await withTempDir(async (base) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("expected Linux adapter");
      const before = openFdCount(base);

      const folder = join(base, "folder");
      mkdirSync(folder);
      writeFileSync(join(folder, "exact.bin"), new Uint8Array([1, 2, 3, 4]));
      writeFileSync(join(folder, "over.bin"), new Uint8Array([1, 2, 3, 4, 5]));

      const opened = await adapter.openChosenFolder(folder, ALLOW);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw Error("expected open");
      try {
        for (const bad of [
          0,
          -1,
          1.5,
          NaN,
          Infinity,
          MAX_DEVICE_READ_BYTES + 1,
        ])
          await expectDenied(base, () => opened.folder.read("exact.bin", bad));
        for (const bad of [
          0,
          -1,
          1.5,
          NaN,
          Infinity,
          MAX_DEVICE_LIST_ENTRIES + 1,
        ])
          await expectDenied(base, () => opened.folder.list(bad));

        expect(await opened.folder.read("exact.bin", 4)).toEqual({
          ok: true,
          value: { name: "exact.bin", value: new Uint8Array([1, 2, 3, 4]) },
          truncated: false,
        });
        expect(await opened.folder.read("over.bin", 4)).toEqual({
          ok: true,
          value: { name: "over.bin", value: new Uint8Array([1, 2, 3, 4]) },
          truncated: true,
        });
      } finally {
        await opened.folder.close();
      }
      expect(openFdCount(base)).toBe(before);
    });
  }, 10_000);

  test("closes handle when callback refuses or throws", async () => {
    await withTempDir(async (base) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("expected Linux adapter");
      const before = openFdCount(base);

      const folder = join(base, "folder");
      mkdirSync(folder);

      const seen: { resolvedPath: string; filesystem: string }[] = [];
      expect(
        await adapter.openChosenFolder(folder, (evidence) => {
          seen.push(evidence);
          return false;
        }),
      ).toEqual(DENIED);
      expect(seen.length).toBe(1);
      expect(seen[0]?.resolvedPath).toBe(folder);
      expect(openFdCount(base)).toBe(before);

      expect(
        await adapter.openChosenFolder(folder, () => {
          throw new Error("boom");
        }),
      ).toEqual(DENIED);
      expect(openFdCount(base)).toBe(before);

      expect(
        await adapter.openChosenFolder(
          folder,
          (() => "yes") as unknown as () => boolean,
        ),
      ).toEqual(DENIED);
      expect(openFdCount(base)).toBe(before);
    });
  }, 10_000);

  test("denies use after close, allows double close, and handles close during read", async () => {
    await withTempDir(async (base) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("expected Linux adapter");
      const before = openFdCount(base);

      const folder = join(base, "folder");
      mkdirSync(folder);
      const size = 64 * 1024;
      writeFileSync(join(folder, "big.bin"), new Uint8Array(size).fill(7));

      const opened = await adapter.openChosenFolder(folder, ALLOW);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw Error("expected open");

      const reading = opened.folder.read("big.bin", size);
      const closing = opened.folder.close();
      const closingAgain = opened.folder.close();
      const [readResult] = await Promise.all([reading, closing, closingAgain]);

      expect(readResult).toEqual(DENIED);

      await expectDenied(base, () => opened.folder.read("big.bin", size));
      await expectDenied(base, () => opened.folder.list(10));
      expect(openFdCount(base)).toBe(before);
    });
  }, 10_000);

  test("refuses child when mount id differs from folder mount id (stand-in)", async () => {
    await withTempDir(async (base) => {
      let calls = 0;
      const adapter = createLinuxDeviceFiles({
        readMountId: () => {
          calls += 1;
          return calls === 1 ? "42" : "99";
        },
      });
      if (!adapter.supported) throw Error("expected Linux adapter");
      const before = openFdCount(base);

      const folder = join(base, "folder");
      mkdirSync(folder);
      writeFileSync(join(folder, "file.txt"), "hello");

      const opened = await adapter.openChosenFolder(folder, ALLOW);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw Error("expected open");
      try {
        await expectDenied(base, () => opened.folder.read("file.txt", 64));
        expect(await opened.folder.list(10)).toEqual({
          ok: true,
          value: [],
          truncated: false,
        });
      } finally {
        await opened.folder.close();
      }
      expect(openFdCount(base)).toBe(before);
    });
  }, 10_000);

  async function exercise(
    run: (dir: string, folder: OpenDeviceFolder) => Promise<void>,
  ): Promise<void> {
    await withTempDir(async (dir) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("expected Linux adapter");
      const opened = await adapter.openChosenFolder(dir, ALLOW);
      if (!opened.ok) throw Error("expected open");
      try {
        await run(dir, opened.folder);
      } finally {
        await opened.folder.close();
      }
    });
  }

  test("rejects findings beyond the request, files over the cap, binary data and malformed UTF-8", async () => {
    await exercise(async (dir, folder) => {
      const marker = ["pass", "word", "="].join("");
      const fake = marker + "example.invalid";
      for (const data of [
        fake,
        "prefix " + fake,
        " ".repeat(MAX_DEVICE_READ_BYTES - fake.length) + fake,
        " ".repeat(MAX_DEVICE_READ_BYTES + 1),
        marker + "reader@example.invalid",
        "ghp_" + "Ab3d".repeat(9) + "@example.test",
        "a\0b",
        Buffer.from([0xff]),
        Buffer.from([0xe2, 0x82]),
      ]) {
        writeFileSync(join(dir, "sample"), data);
        await expectDenied(dir, () => folder.read("sample", 1));
      }
    });
  }, 15000);

  test("allows ordinary and empty text and a file of exactly the largest size", async () => {
    await exercise(async (dir, folder) => {
      for (const data of [
        "",
        "reader@example.invalid",
        "212-555-0100",
        "plain caf\u00e9",
        " ".repeat(MAX_DEVICE_READ_BYTES - 3) + "\u20ac",
      ]) {
        writeFileSync(join(dir, "sample"), data);
        expect(await folder.read("sample", 32)).toEqual({
          ok: true,
          value: {
            name: "sample",
            value: new TextEncoder().encode(data).slice(0, 32),
          },
          truncated: data.length > 32,
        });
      }
      writeFileSync(join(dir, "locked"), "private", { mode: 0 });
      if (process.getuid?.() !== 0)
        await expectDenied(dir, () => folder.read("locked", 32));
      mkdirSync(join(dir, "nested"));
      writeFileSync(join(dir, "nested", "child"), "text");
      for (const name of [
        "nested/child",
        "..",
        "../" + dir.split("/").at(-1) + "/sample",
      ])
        await expectDenied(dir, () => folder.read(name, 10));
    });
  }, 15000);

  test("refuses malformed paths, procfs, deleted folders and changed paths before policy", async () => {
    await withTempDir(async (dir) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("unsupported");
      let calls = 0;
      const allow = () => {
        calls++;
        return true;
      };
      for (const path of [
        "/proc",
        "",
        "relative",
        dir + "/",
        dir + "/.",
        dir + "/../" + dir.split("/").at(-1),
        dir + "\0",
        "/" + dir,
      ]) {
        const before = openFdCountAt(["/proc"]);
        await expectDenied(dir, () => adapter.openChosenFolder(path, allow));
        expect(openFdCountAt(["/proc"])).toBe(before);
      }
      const link = spyOn(linuxDeviceFs, "readlink").mockReturnValue(
        dir + "-changed",
      );
      try {
        await expectDenied(dir, () => adapter.openChosenFolder(dir, allow));
      } finally {
        link.mockRestore();
      }
      const stat = linuxDeviceFs.fstat;
      const deleted = spyOn(linuxDeviceFs, "fstat").mockImplementation((fd) =>
        Object.assign(stat(fd), { nlink: 0n }),
      );
      try {
        await expectDenied(dir, () => adapter.openChosenFolder(dir, allow));
      } finally {
        deleted.mockRestore();
      }
      expect(calls).toBe(0);
    });
  }, 10000);

  test("requires mount evidence for folder and child", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "file"), "text");
      for (const missingFolder of [true, false]) {
        let first = true;
        const adapter = createLinuxDeviceFiles({
          readMountId: () => {
            const id = first && !missingFolder ? "42" : undefined;
            first = false;
            return id;
          },
        });
        if (!adapter.supported) throw Error("unsupported");
        if (missingFolder)
          await expectDenied(dir, () => adapter.openChosenFolder(dir, ALLOW));
        else {
          const opened = await adapter.openChosenFolder(dir, ALLOW);
          if (!opened.ok) throw Error("expected open");
          try {
            await expectDenied(dir, () => opened.folder.read("file", 8));
          } finally {
            await opened.folder.close();
          }
        }
      }
    });
  }, 10000);

  test("limits results, skips known directories and yields to close", async () => {
    await exercise(async (dir, folder) => {
      expect(MAX_DEVICE_LIST_ENTRIES).toBe(1000);
      expect(MAX_DEVICE_READ_BYTES).toBe(65536);
      mkdirSync(join(dir, "aaa"));
      for (let i = 0; i < 1001; i++) writeFileSync(join(dir, "file" + i), "");
      const child = spyOn(linuxDeviceFs, "openChild");
      try {
        const listed = await folder.list(1000);
        if (!listed.ok) throw Error("expected list");
        expect(listed.value.length).toBe(1000);
        expect(listed.truncated).toBe(true);
        expect(child.mock.calls.some(([path]) => path.endsWith("/aaa"))).toBe(
          false,
        );
      } finally {
        child.mockRestore();
      }
      const before = openFdCount(dir);
      const listing = folder.list(1);
      await folder.close();
      expect(await listing).toEqual(DENIED);
      expect(openFdCount(dir)).toBe(before - 1);
    });
  }, 15000);

  test("stops examining after twenty thousand entries", async () => {
    await exercise(async (dir, folder) => {
      writeFileSync(join(dir, ".hidden"), "");
      const original = linuxDeviceFs.opendir;
      let count = 0;
      const open = spyOn(linuxDeviceFs, "opendir").mockImplementation(
        (path) => {
          const stream = original(path);
          const entry = stream.readSync();
          stream.readSync = () => (++count <= 20001 ? entry : null);
          return stream;
        },
      );
      try {
        expect(await folder.list(1)).toEqual({
          ok: true,
          value: [],
          truncated: true,
        });
        expect(count).toBeGreaterThanOrEqual(20000);
        expect(count).toBeLessThanOrEqual(20001);
      } finally {
        open.mockRestore();
      }
    });
  }, 10000);
}
test("refuses other systems even with proc available", () => {
  for (const platform of ["darwin", "win32"])
    expect(createLinuxDeviceFiles({ platform, procAvailable: ALLOW })).toEqual({
      supported: false,
      reason: "unsupported_system",
    });
}, 5000);
