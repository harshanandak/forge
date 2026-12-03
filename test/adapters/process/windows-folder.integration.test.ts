import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsPrivateFiles } from "../../../src/adapters/process/windows-acl.ts";

setDefaultTimeout(30_000);

test.skipIf(process.platform !== "win32")(
  "native inspection blocks rename until its directory handle closes",
  () => {
    const work = mkdtempSync(join(tmpdir(), "forge-native-folder-"));
    const folder = join(work, "folder");
    const moved = join(work, "moved");
    mkdirSync(folder);
    try {
      const held = windowsPrivateFiles().inspectDirectory!(folder);
      try {
        expect(() => renameSync(folder, moved)).toThrow();
      } finally {
        held.close();
      }
      renameSync(folder, moved);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  },
);
