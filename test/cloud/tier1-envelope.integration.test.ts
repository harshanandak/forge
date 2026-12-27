import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const timeout = 30_000;
const root = join(import.meta.dir, "../..");
const workerd = join(root, "cloud/node_modules/workerd/bin/workerd");
const workerdAvailable =
  process.platform === "linux" &&
  spawnSync(workerd, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
  }).status === 0;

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
  "compatibility_flags": ["nodejs_compat", "enable_request_signal"],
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
