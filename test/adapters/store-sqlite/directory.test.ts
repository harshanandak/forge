import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restrictOwnedDirectory } from "../../../src/adapters/store-sqlite/index.ts";

test.skipIf(process.geteuid === undefined)(
  "directory mode repair preserves inode digits above 2^53",
  () => {
    const path = fs.mkdtempSync(join(tmpdir(), "forge-inode-"));
    const inode = 2n ** 53n + 1n;
    const { lstatSync, fstatSync } = fs;
    function numbered(stat: fs.Stats | fs.BigIntStats | undefined) {
      if (stat?.isDirectory())
        stat.ino = typeof stat.ino === "bigint" ? inode : Number(inode);
      return stat;
    }
    const named = spyOn(fs, "lstatSync").mockImplementation(((
      ...args: Parameters<typeof lstatSync>
    ) => numbered(lstatSync(...args))) as typeof lstatSync);
    const opened = spyOn(fs, "fstatSync").mockImplementation(((
      ...args: Parameters<typeof fstatSync>
    ) => numbered(fstatSync(...args))) as typeof fstatSync);
    try {
      fs.chmodSync(path, 0o750);
      const expected = fs.lstatSync(path, { bigint: true });
      expect(expected.ino).toBe(inode);
      restrictOwnedDirectory(path, expected, () => {});
      expect(lstatSync(path).mode & 0o777).toBe(0o700);
    } finally {
      opened.mockRestore();
      named.mockRestore();
      fs.rmdirSync(path);
    }
  },
  3000,
);
