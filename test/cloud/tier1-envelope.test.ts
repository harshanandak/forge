import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindStorageRowCipher,
  openBody,
  openBodyRows,
  ROW_ENCRYPTION_OVERHEAD,
  type RowCipher,
  sealBody,
} from "../../cloud/src/v3-rows.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { browserStorage } from "./browser-storage.fixture.ts";

const timeout = 30_000;
const root = join(import.meta.dir, "../..");
const workerd = join(root, "cloud/node_modules/workerd/bin/workerd");
const workerdAvailable =
  process.platform === "linux" &&
  spawnSync(workerd, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
  }).status === 0;

const newCipher = (version = 1): RowCipher => ({
  project: "a",
  scope: "do-a",
  version,
  key: randomBytes(32),
});

function setup() {
  const sqlite = new Database(":memory:");
  const { storage } = browserStorage(sqlite);
  return { sqlite, storage, db: writableStore(storage) };
}

function codeOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
  return undefined;
}

test(
  "an unbound store keeps plaintext and a bound store seals and reopens a row",
  () => {
    const { db, storage } = setup();
    const text = `canary-${randomBytes(8).toString("hex")}`;
    expect(sealBody(db, "page", "page:0", text)).toBe(text);
    bindStorageRowCipher(storage, newCipher());
    const sealed = sealBody(db, "page", "page:0", text);
    expect(sealed).toBeInstanceOf(Uint8Array);
    if (!(sealed instanceof Uint8Array)) throw new Error("not sealed");
    expect(sealed.byteLength).toBe(
      ROW_ENCRYPTION_OVERHEAD + Buffer.byteLength(text),
    );
    expect(sealed[0]).toBe(1);
    expect(Buffer.from(sealed).includes(text)).toBe(false);
    expect(openBody(db, "page", "page:0", sealed)).toBe(text);
    expect(openBody(writableStore(storage), "page", "page:0", sealed)).toBe(
      text,
    );
  },
  timeout,
);

test(
  "a flipped byte, a swapped row, another binding or a missing cipher fails closed",
  () => {
    const { db, storage } = setup();
    const cipher = newCipher();
    bindStorageRowCipher(storage, cipher);
    const first = sealBody(db, "page", "page:0", "first");
    const second = sealBody(db, "page", "page:1", "second");
    expect(first).toBeInstanceOf(Uint8Array);
    if (!(first instanceof Uint8Array)) throw new Error("not sealed");
    const flipped = first.slice();
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1;
    expect(codeOf(() => openBody(db, "page", "page:0", flipped))).toBe(
      "UNAVAILABLE",
    );
    expect(codeOf(() => openBody(db, "page", "page:0", second))).toBe(
      "UNAVAILABLE",
    );
    expect(codeOf(() => openBody(db, "commit", "1", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, project: "b" });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, scope: "do-b" });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "UNAVAILABLE",
    );
    bindStorageRowCipher(storage, { ...cipher, version: 2 });
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "KMS_UNAVAILABLE",
    );
    bindStorageRowCipher(storage, undefined);
    expect(codeOf(() => openBody(db, "page", "page:0", first))).toBe(
      "KMS_UNAVAILABLE",
    );
  },
  timeout,
);

test(
  "openBodyRows opens sealed rows, passes plaintext through and preserves null",
  () => {
    const { db, storage } = setup();
    bindStorageRowCipher(storage, newCipher());
    const sealed = sealBody(db, "commit", "1", "sealed");
    const rows = openBodyRows(
      db,
      "commit",
      [
        { sequence: 1, body: sealed },
        { sequence: 2, body: "plain" },
        { sequence: 3, body: null },
      ],
      (row) => String(row.sequence),
    );
    expect(rows.map((row) => row.body)).toEqual(["sealed", "plain", null]);
    expect(rows.map((row) => row.sequence)).toEqual([1, 2, 3]);
  },
  timeout,
);

test.skipIf(!workerdAvailable)(
  "AES-GCM and hkdfSync from node:crypto round trip inside workerd",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-tier1-workerd-"));
    try {
      const source = `import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
export default {
  async test() {
    const ikm = randomBytes(32);
    const salt = randomBytes(32);
    const info = new TextEncoder().encode("forge/tier1/test");
    const key = new Uint8Array(hkdfSync("sha256", ikm, salt, info, 32));
    const iv = randomBytes(12);
    const aad = new TextEncoder().encode("forge/tier1/aad");
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const plaintext = new TextEncoder().encode("workerd round trip");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(cipher.getAuthTag());
    const opened = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    if (new TextDecoder().decode(opened) !== "workerd round trip") throw new Error("round trip failed");
  }
}
`;
      const config = `{
  "name": "forge-tier1-crypto-test",
  "main": "crypto-test.mjs",
  "compatibility_date": "2026-10-01",
  "compatibility_flags": ["nodejs_compat"],
  "no_bundle": true
}
`;
      writeFileSync(join(dir, "crypto-test.mjs"), source);
      writeFileSync(join(dir, "wrangler.json"), config);
      const run = spawnSync(workerd, ["test", join(dir, "wrangler.json")], {
        cwd: dir,
        encoding: "utf8",
      });
      const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
      if (run.status !== 0) throw new Error(output);
      expect(output).toContain("[ PASS ]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout,
);
