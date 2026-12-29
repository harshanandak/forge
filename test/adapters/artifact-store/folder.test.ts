import { test, expect, setDefaultTimeout } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  renameSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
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
  const root = mkdtempSync(join(realpathSync(tmpdir()), "forge-blob-"));
  return {
    root,
    store: folderArtifactStore(root),
    names: () => readdirSync(root),
    change: (key: string) => writeFileSync(join(root, key), "bad"),
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
test("Windows refuses every folder operation before creating the folder", async () => {
  const f = fixture();
  try {
    const store = folderArtifactStore(join(f.root, "absent"), "win32");
    const key = randomUUID();
    for (const run of [
      () => store.stat(key),
      () => store.batchStat([]),
      () => store.batchStat([key]),
      () => store.get(key, { maxBytes: 1 }),
      () => store.delete(key),
      () =>
        store.put(key, new Uint8Array([1]), {
          maxBytes: 1,
          expectedDigest: "wrong",
        }),
    ])
      await expect(run()).rejects.toThrow("BLOB_UNAVAILABLE");
    expect(f.names()).toEqual([]);
  } finally {
    f.close();
  }
});
if (process.platform !== "win32") conformance(fixture);
test("refuses linked folders and leaves the target intact", async () => {
  const f = fixture();
  try {
    const link = join(f.root, "redirect");
    symlinkSync(f.root, link, "junction");
    await expect(
      folderArtifactStore(link).get(randomUUID(), { maxBytes: 1 }),
    ).rejects.toThrow("BLOB_UNAVAILABLE");
    await expect(
      folderArtifactStore(join(link, "child")).stat(randomUUID()),
    ).rejects.toThrow("BLOB_UNAVAILABLE");
    expect(f.names()).toEqual(["redirect"]);
  } finally {
    f.close();
  }
});
test.skipIf(process.platform === "win32")(
  "operations leave abandoned and active stages alone",
  async () => {
    const f = fixture();
    try {
      const active = `.stage-${process.pid}-${randomUUID()}`;
      writeFileSync(join(f.root, active), "active");
      const dead = `.stage-2147483647-${randomUUID()}`;
      writeFileSync(join(f.root, dead), "dead");
      expect(await f.store.delete(randomUUID())).toBe(false);
      expect(f.names().sort()).toEqual([active, dead].sort());
      if (process.platform !== "win32")
        expect(statSync(f.root).mode & 0o077).toBe(0);
    } finally {
      f.close();
    }
  },
);
test("damaged entries fail stat, batch and reads", async () => {
  const f = fixture();
  try {
    const key = randomUUID();
    mkdirSync(join(f.root, key));
    await expect(f.store.stat(key)).rejects.toThrow("BLOB_UNAVAILABLE");
    await expect(f.store.batchStat([randomUUID(), key])).rejects.toThrow(
      "BLOB_UNAVAILABLE",
    );
    await expect(f.store.get(key, { maxBytes: 1 })).rejects.toThrow(
      "BLOB_UNAVAILABLE",
    );
  } finally {
    f.close();
  }
});
test.skipIf(process.platform === "win32")(
  "cleanup failure preserves first upload error",
  async () => {
    const f = fixture();
    try {
      async function* parts() {
        for (const name of f.names())
          renameSync(join(f.root, name), join(f.root, "moved"));
        yield Promise.resolve(new Uint8Array([1]));
      }
      await expect(
        f.store.put(randomUUID(), parts(), {
          maxBytes: 0,
          expectedDigest: "wrong",
        }),
      ).rejects.toThrow("BLOB_TOO_LARGE");
      expect(f.names()).toEqual(["moved"]);
    } finally {
      f.close();
    }
  },
);
test.skipIf(process.platform === "win32")(
  "missing reads leave the folder absent",
  async () => {
    const f = fixture();
    try {
      const store = folderArtifactStore(join(f.root, "absent"));
      const key = randomUUID();
      expect(await store.stat(key)).toBeUndefined();
      await expect(store.get(key, { maxBytes: 1 })).rejects.toThrow(
        "BLOB_MISSING",
      );
      expect(await store.delete(key)).toBe(false);
      expect(f.names()).toEqual([]);
    } finally {
      f.close();
    }
  },
);
test("external hardlinks cannot masquerade as stored bytes", async () => {
  const f = fixture();
  try {
    const key = randomUUID();
    const path = join(f.root, key);
    writeFileSync(path, "x", { mode: 0o600 });
    linkSync(path, join(f.root, "other"));
    await expect(f.store.stat(key)).rejects.toThrow("BLOB_UNAVAILABLE");
  } finally {
    f.close();
  }
});
test.skipIf(process.platform === "win32")(
  "public file and folder modes are refused",
  async () => {
    const f = fixture();
    try {
      const key = randomUUID();
      const path = join(f.root, key);
      writeFileSync(path, "x");
      chmodSync(path, 0o644);
      await expect(f.store.stat(key)).rejects.toThrow("BLOB_UNAVAILABLE");
      chmodSync(path, 0o600);
      chmodSync(f.root, 0o755);
      await expect(f.store.stat(key)).rejects.toThrow("BLOB_UNAVAILABLE");
    } finally {
      f.close();
    }
  },
);
