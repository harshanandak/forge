import { expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  existsSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  announceWait,
  waiting,
} from "../../../src/adapters/store-sqlite/file-ops.ts";

for (const kind of [
  "old",
  "future",
  "young",
  "folder",
  "hardlink",
  "symlink",
]) {
  if (kind === "symlink" && process.platform === "win32") continue;
  test(`waiting writer handles a ${kind} marker`, () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-marker-"));
    const signal = join(dir, "marker");
    const target = join(dir, "target");
    try {
      writeFileSync(target, "saved");
      if (kind === "folder") mkdirSync(signal);
      else if (kind === "symlink") symlinkSync(target, signal);
      else if (kind === "hardlink") linkSync(target, signal);
      else writeFileSync(signal, "saved");
      if (kind !== "young" && kind !== "symlink")
        utimesSync(
          signal,
          1,
          kind === "future" ? new Date(Date.now() + 60000) : 1,
        );
      const withdraw = announceWait(signal);
      try {
        expect(waiting(signal)).toBe(["young", "old", "future"].includes(kind));
        if (kind === "old" || kind === "future") {
          expect(readFileSync(signal, "utf8")).toBe("");
          renameSync(signal, join(dir, "previous"));
          writeFileSync(signal, "saved");
        }
      } finally {
        withdraw();
      }
      if (kind === "folder") expect(lstatSync(signal).isDirectory()).toBe(true);
      else expect(readFileSync(signal, "utf8")).toBe("saved");
      expect(readFileSync(target, "utf8")).toBe("saved");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 5000);
}

test("two contenders observing the same stale marker leave the winner's fresh marker intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-marker-"));
  const signal = join(dir, "marker");
  try {
    writeFileSync(signal, "old");
    utimesSync(signal, 1, 1);
    let withdrawWinner: (() => void) | undefined;
    const withdrawLoser = announceWait(signal, () => {
      withdrawWinner = announceWait(signal);
    });
    withdrawLoser();
    expect(waiting(signal)).toBe(true);
    withdrawWinner?.();
    expect(existsSync(signal)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 5000);
