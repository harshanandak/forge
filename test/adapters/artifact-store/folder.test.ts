import { test, expect, setDefaultTimeout } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { folderArtifactStore } from "../../../src/adapters/fs/artifact-fs/index.ts";
import { conformance } from "./suite.ts";

setDefaultTimeout(30_000);
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "forge-blob-"));
  return {
    root,
    store: folderArtifactStore(root),
    names: () => readdirSync(root),
    change: (key: string) => writeFileSync(join(root, key), "changed"),
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
conformance(fixture);
test("refuses linked folders and leaves the target intact", async () => {
  const f = fixture();
  try {
    const link = join(f.root, "redirect");
    symlinkSync(f.root, link, "junction");
    await expect(folderArtifactStore(link).get(randomUUID())).rejects.toThrow(
      "BLOB_UNAVAILABLE",
    );
    expect(f.names()).toEqual(["redirect"]);
  } finally {
    f.close();
  }
});
test("recovery removes abandoned stages and preserves active stages", async () => {
  const f = fixture();
  try {
    const active = `.stage-${process.pid}-${randomUUID()}`;
    writeFileSync(join(f.root, active), "active");
    writeFileSync(join(f.root, `.stage-2147483647-${randomUUID()}`), "dead");
    expect(await f.store.delete(randomUUID())).toBe(false);
    expect(f.names()).toEqual([active]);
    if (process.platform !== "win32")
      expect(statSync(f.root).mode & 0o077).toBe(0);
  } finally {
    f.close();
  }
});
