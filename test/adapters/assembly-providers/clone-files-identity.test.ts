import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCloneFilesLease,
  lockDirectory,
  trackedFileIdentities,
} from "../../../src/adapters/fs/clone-files.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";

test("lock release distinguishes adjacent 64-bit identities and matches identical ones", () => {
  const owned = 2n ** 60n;
  expect(Number(owned)).toBe(Number(owned + 1n));
  for (const difference of [0n, 1n]) {
    const root = fs.realpathSync.native(
      fs.mkdtempSync(join(tmpdir(), "forge-file-identity-")),
    );
    const path = join(root, "HEAD.lock");
    const lstat = fs.lstatSync;
    const fstat = fs.fstatSync;
    const candidate = spyOn(fs, "lstatSync").mockImplementation(((
      file,
      options,
    ) => {
      const info = lstat(file, options);
      if (file === path && info !== undefined)
        Object.defineProperty(info, "ino", {
          value: options?.bigint
            ? owned + difference
            : Number(owned + difference),
        });
      return info;
    }) as typeof fs.lstatSync);
    const descriptor = spyOn(fs, "fstatSync").mockImplementation(((
      fd,
      options,
    ) => {
      const info = fstat(fd, options);
      Object.defineProperty(info, "ino", {
        value: options?.bigint ? owned : Number(owned),
      });
      return info;
    }) as typeof fs.fstatSync);
    const sync = spyOn(fs, "fsyncSync").mockImplementation(() => {});
    const lease = createCloneFilesLease({
      projectRoot: root,
      gitDirectory: root,
      commonDirectory: root,
      read: true,
      write: true,
      signal: new AbortController().signal,
    });
    try {
      const held = lease.service.lock(["HEAD.lock"]);
      const nonce = fs.readFileSync(path, "utf8");
      held.release();
      expect(fs.existsSync(path)).toBe(difference !== 0n);
      if (difference !== 0n) expect(fs.readFileSync(path, "utf8")).toBe(nonce);
    } finally {
      lease.close();
      candidate.mockRestore();
      descriptor.mockRestore();
      sync.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}, 1000);

for (const timestamp of ["mtimeNs", "ctimeNs"] as const) {
  test(`reads reject a same-size rewrite within one millisecond detected by ${timestamp}`, () => {
    const root = fs.realpathSync.native(
      fs.mkdtempSync(join(tmpdir(), "forge-file-timestamps-")),
    );
    const path = join(root, "config");
    fs.writeFileSync(path, "AAAA");
    const lease = createCloneFilesLease({
      projectRoot: root,
      gitDirectory: root,
      commonDirectory: root,
      read: true,
      write: false,
      signal: new AbortController().signal,
    });
    const fstat = fs.fstatSync;
    const read = fs.readSync;
    let rewritten = false;
    const chunks: string[] = [];
    const descriptor = spyOn(fs, "fstatSync").mockImplementation(((
      fd,
      options,
    ) => {
      const info = fstat(fd, options);
      Object.defineProperties(info, {
        mtimeMs: { value: 1000n },
        ctimeMs: { value: 1000n },
        mtimeNs: { value: 1_000_100_000n },
        ctimeNs: { value: 1_000_100_000n },
        [timestamp]: {
          value: rewritten ? 1_000_200_000n : 1_000_100_000n,
        },
      });
      return info;
    }) as typeof fs.fstatSync);
    const reader = spyOn(fs, "readSync").mockImplementation(((
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
    ) => {
      const count = read(fd, buffer, offset, Math.min(2, length), position);
      chunks.push(buffer.subarray(offset, offset + count).toString());
      if (!rewritten) {
        fs.writeFileSync(path, "BBBB");
        rewritten = true;
      }
      return count;
    }) as typeof fs.readSync);
    try {
      expect(() => lease.service.read("config", 4)).toThrow(/INPUT_CONFLICT/);
      expect(chunks.join("")).toBe("AABB");
      expect(fs.readFileSync(path, "utf8")).toBe("BBBB");
    } finally {
      reader.mockRestore();
      descriptor.mockRestore();
      lease.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 1000);
}

for (const [state, code, gone, expected] of [
  ["a lock folder removed before it is read", "ENOENT", true, "INPUT_CONFLICT"],
  ["a lock folder being deleted", "EPERM", true, "INPUT_CONFLICT"],
  ["a present but unreadable lock folder", "EPERM", false, "EPERM"],
] as const)
  test(`${state} reports ${expected}`, () => {
    const base = fs.mkdtempSync(join(tmpdir(), "forge-lock-vanish-"));
    const target = join(base, "lock");
    fs.mkdirSync(target);
    const read = spyOn(fs, "readdirSync").mockImplementation(() => {
      if (gone) fs.rmdirSync(target);
      throw Object.assign(new Error(code), { code });
    });
    try {
      let caught: unknown;
      try {
        lockDirectory(target);
      } catch (error) {
        caught = error;
      }
      expect(read).toHaveBeenCalledTimes(1);
      expect(
        caught instanceof ForgeFailure
          ? caught.error.code
          : (caught as NodeJS.ErrnoException | undefined)?.code,
      ).toBe(expected);
    } finally {
      read.mockRestore();
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 5_000);

test("a tracked file below a folder replaced by a file counts as missing", () => {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "forge-replaced-folder-")),
  );
  try {
    fs.writeFileSync(join(root, "src"), "now a file");
    expect(
      trackedFileIdentities(
        {
          projectRoot: root,
          gitDirectory: root,
          commonDirectory: root,
          read: true,
          write: false,
          signal: new AbortController().signal,
        },
        ["src/main.ts", "gone.ts"],
      ),
    ).toEqual({ "src/main.ts": "missing", "gone.ts": "missing" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 5_000);
