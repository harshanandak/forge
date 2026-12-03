import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanFixtures, fixture, marker, sandboxUrl } from "./fixture.ts";

const linux = test.skipIf(process.platform !== "linux");
afterEach(cleanFixtures);

const load =
  'import {loadManifest} from "' +
  sandboxUrl +
  'manifest.mjs"; loadManifest(process.argv[1]);';
const scan =
  'import {loadManifest} from "' +
  sandboxUrl +
  'manifest.mjs"; import {scanState} from "' +
  sandboxUrl +
  'preflight.mjs"; const findings=[]; scanState(loadManifest(process.argv[1]), process.env, findings); console.log(JSON.stringify(findings));';

linux(
  "manifest rejects writable files, invalid fields and malformed UTF-8",
  () => {
    const { manifest, manifestPath, runNode } = fixture();
    const check = () =>
      runNode(["--input-type=module", "-e", load, manifestPath]).status;
    expect(check()).toBe(0);
    for (const mode of [0o664, 0o646]) {
      chmodSync(manifestPath, mode);
      expect(check()).toBe(1);
    }
    chmodSync(manifestPath, 0o644);
    for (const value of [
      {
        ...manifest,
        repo: { ...manifest.repo, url: "https://github.com.evil.test/forge" },
      },
      { ...manifest, repo: { ...manifest.repo, dir: "relative" } },
      { ...manifest, repo: { ...manifest.repo, cloneAt: "later" } },
      { ...manifest, forge: { ...manifest.forge, integrity: "sha256-test" } },
    ]) {
      writeFileSync(manifestPath, JSON.stringify(value));
      expect(check()).toBe(1);
    }
    writeFileSync(
      manifestPath,
      Buffer.from(JSON.stringify(manifest).replace("seal-test", "seal-~")).map(
        (byte) => (byte === 126 ? 255 : byte),
      ),
    );
    expect(check()).toBe(1);
  },
  30_000,
);

linux(
  "image scan refuses saved state and populated credential variables",
  () => {
    const { dir, repo, manifest, manifestPath, runNode } = fixture();
    const check = (env: Record<string, string>) => {
      const result = runNode(
        ["--input-type=module", "-e", scan, manifestPath],
        env,
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain(marker);
      return (JSON.parse(result.stdout) as { path: string }[]).map(
        ({ path }) => path,
      );
    };
    expect(check({ FORGE_DEVICE_ID: "", GH_TOKEN: "" })).toEqual([]);
    const xdg = join(dir, "xdg");
    const gh = join(dir, "gh");
    const device = join(dir, "device");
    const approval = join(dir, "approval.json");
    mkdirSync(join(xdg, "gh"), { recursive: true });
    mkdirSync(gh);
    mkdirSync(device);
    mkdirSync(repo);
    mkdirSync(join(repo, ".forge-sandbox"));
    symlinkSync("missing-target", join(repo, ".env"));
    for (const path of [
      join(gh, "hosts.yml"),
      join(xdg, "gh", "hosts.yml"),
      approval,
      manifest.account.approvalFile,
    ])
      writeFileSync(path, marker);
    const paths = check({
      XDG_CONFIG_HOME: dir + "/missing/../xdg",
      GH_CONFIG_DIR: dir + "/missing/../gh",
      FORGE_DEVICE_ROOT: dir + "/missing/../device",
      FORGE_SANDBOX_APPROVAL_FILE: approval,
      FORGE_DEVICE_ID: marker,
      GH_TOKEN: marker,
      GIT_AUTHOR_EMAIL: marker,
    });
    for (const path of [
      "[checkout]/.env",
      "[checkout]/.forge-sandbox",
      "[approval file]",
      "[approval override]",
      "[xdg config]/gh",
      "[gh config]/hosts.yml",
      "[device root]",
      "FORGE_DEVICE_ID",
      "GH_TOKEN",
      "GIT_AUTHOR_EMAIL",
    ])
      expect(paths).toContain(path);
  },
  30_000,
);
