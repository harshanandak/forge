import { expect, test, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function openFdCount(): number {
  return readdirSync("/proc/self/fd").length;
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
      const before = openFdCount();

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

      expect(await adapter.openChosenFolder(linkFolder, ALLOW)).toEqual(DENIED);
      expect(
        await adapter.openChosenFolder(join(linkMiddle, "nested"), ALLOW),
      ).toEqual(DENIED);

      rmSync(swap, { recursive: true, force: true });
      symlinkSync(target, swap);
      expect(await adapter.openChosenFolder(swap, ALLOW)).toEqual(DENIED);

      const opened = await adapter.openChosenFolder(real, ALLOW);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw Error("expected open");
      try {
        expect(await opened.folder.read("child-link.txt", 64)).toEqual(DENIED);
        expect(await opened.folder.list(10)).toEqual({
          ok: true,
          value: [{ name: "ok.txt", value: "file" }],
          truncated: false,
        });
      } finally {
        await opened.folder.close();
      }
      expect(openFdCount()).toBe(before);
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

        const before = openFdCount();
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
            expect(await opened.folder.read(name, 1024)).toEqual(DENIED);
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
        expect(openFdCount()).toBe(before);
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
      const before = openFdCount();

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
          expect(await opened.folder.read("exact.bin", bad)).toEqual(DENIED);
        for (const bad of [
          0,
          -1,
          1.5,
          NaN,
          Infinity,
          MAX_DEVICE_LIST_ENTRIES + 1,
        ])
          expect(await opened.folder.list(bad)).toEqual(DENIED);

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
      expect(openFdCount()).toBe(before);
    });
  }, 10_000);

  test("closes handle when callback refuses or throws", async () => {
    await withTempDir(async (base) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("expected Linux adapter");
      const before = openFdCount();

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
      expect(openFdCount()).toBe(before);

      expect(
        await adapter.openChosenFolder(folder, () => {
          throw new Error("boom");
        }),
      ).toEqual(DENIED);
      expect(openFdCount()).toBe(before);

      expect(
        await adapter.openChosenFolder(
          folder,
          (() => "yes") as unknown as () => boolean,
        ),
      ).toEqual(DENIED);
      expect(openFdCount()).toBe(before);
    });
  }, 10_000);

  test("denies use after close, allows double close, and handles close during read", async () => {
    await withTempDir(async (base) => {
      const adapter = linuxDeviceFiles();
      if (!adapter.supported) throw Error("expected Linux adapter");
      const before = openFdCount();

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

      expect(await opened.folder.read("big.bin", size)).toEqual(DENIED);
      expect(await opened.folder.list(10)).toEqual(DENIED);
      expect(openFdCount()).toBe(before);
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
      const before = openFdCount();

      const folder = join(base, "folder");
      mkdirSync(folder);
      writeFileSync(join(folder, "file.txt"), "hello");

      const opened = await adapter.openChosenFolder(folder, ALLOW);
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw Error("expected open");
      try {
        expect(await opened.folder.read("file.txt", 64)).toEqual(DENIED);
        expect(await opened.folder.list(10)).toEqual({
          ok: true,
          value: [],
          truncated: false,
        });
      } finally {
        await opened.folder.close();
      }
      expect(openFdCount()).toBe(before);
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
        "reader@example.invalid",
        "212-555-0100",
        "a\0b",
        Buffer.from([0xff]),
        Buffer.from([0xe2, 0x82]),
      ]) {
        writeFileSync(join(dir, "sample"), data);
        expect(await folder.read("sample", 1)).toEqual(DENIED);
      }
    });
  }, 15000);

  test("allows ordinary and empty text and a file of exactly the largest size", async () => {
    await exercise(async (dir, folder) => {
      for (const data of [
        "",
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
        expect(await folder.read("locked", 32)).toEqual(DENIED);
      mkdirSync(join(dir, "nested"));
      writeFileSync(join(dir, "nested", "child"), "text");
      for (const name of [
        "nested/child",
        "..",
        "../" + dir.split("/").at(-1) + "/sample",
      ])
        expect(await folder.read(name, 10)).toEqual(DENIED);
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
        expect(await adapter.openChosenFolder(path, allow)).toEqual(DENIED);
      }
      const link = spyOn(linuxDeviceFs, "readlink").mockReturnValue(
        dir + "-changed",
      );
      try {
        expect(await adapter.openChosenFolder(dir, allow)).toEqual(DENIED);
      } finally {
        link.mockRestore();
      }
      const stat = linuxDeviceFs.fstat;
      const deleted = spyOn(linuxDeviceFs, "fstat").mockImplementation((fd) =>
        Object.assign(stat(fd), { nlink: 0n }),
      );
      try {
        expect(await adapter.openChosenFolder(dir, allow)).toEqual(DENIED);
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
        const opened = await adapter.openChosenFolder(dir, ALLOW);
        if (missingFolder) expect(opened).toEqual(DENIED);
        else {
          if (!opened.ok) throw Error("expected open");
          try {
            expect(await opened.folder.read("file", 8)).toEqual(DENIED);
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
      const listing = folder.list(1);
      await folder.close();
      expect(await listing).toEqual(DENIED);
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
