import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
export const marker = "synthetic-seal-test-marker";
export const sandboxUrl = new URL("../../sandbox/", import.meta.url).href;

export function cleanFixtures() {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true });
}

export function fixture(
  parent = process.getuid?.() === 0 ? "/home" : userInfo().homedir,
) {
  const executable = Bun.which("node");
  if (!executable) throw new Error("The sandbox fixture requires Node");
  const node: string = executable;
  const dir = mkdtempSync(join(parent, "forge-seal-"));
  roots.push(dir);
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  const skeleton = join(dir, "skeleton");
  const manifestPath = join(dir, "manifest.json");
  const env = { PATH: process.env.PATH, HOME: home };
  const repoManifest: {
    url: string;
    dir: string;
    cloneAt: string;
    commit?: string;
  } = {
    url: "https://github.com/harshanandak/forge.git",
    dir: repo,
    cloneAt: "boot",
  };
  const manifest = {
    schemaVersion: "forge.sandbox/1",
    id: "seal-test",
    user: "nobody",
    skeletonDir: skeleton,
    forge: {
      version: "0.0.12",
      integrity: "sha512-" + Buffer.alloc(64, 255).toString("base64"),
    },
    launcher: {
      prefix: join(dir, "forge"),
      bin,
      names: ["forge", "forge-next"],
    },
    repo: repoManifest,
    account: {
      login: "harshanandak",
      approvalFile: join(home, "approval.json"),
    },
  };
  mkdirSync(home);
  mkdirSync(bin);
  mkdirSync(skeleton);
  writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o644 });

  function runNode(args: string[], moreEnv: Record<string, string> = {}) {
    return spawnSync(node, args, {
      cwd: dir,
      env: { ...env, ...moreEnv },
      encoding: "utf8",
      timeout: 5_000,
    });
  }
  return {
    dir,
    home,
    repo,
    bin,
    skeleton,
    manifestPath,
    manifest,
    env,
    node,
    runNode,
  };
}
