import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { command } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import {
  readBytes,
  readPath,
  trusted,
  trustedPath,
  withPinnedDirectory,
} from "./io.mjs";
import { absolutePath } from "./manifest.mjs";
import { scanEntries } from "./preflight.mjs";

export const scratchPattern =
  /^forge-sandbox-seal-([1-9]\d{0,8})-[a-zA-Z0-9]{6}$/;
const shellFiles = new Set([".bashrc", ".bash_logout", ".profile", ".zshrc"]);

export function sandboxUser(user) {
  const passwd = command("getent", ["passwd", user]);
  const fields = passwd.stdout?.trimEnd().split(":") ?? [];
  if (
    passwd.status !== 0 ||
    fields.length !== 7 ||
    fields[0] !== user ||
    !absolutePath(fields[5]) ||
    !/^\d+$/.test(fields[2]) ||
    !/^\d+$/.test(fields[3])
  )
    return null;
  return { home: fields[5], uid: Number(fields[2]), gid: Number(fields[3]) };
}

function canonicalHome(path) {
  if (!absolutePath(path)) throw new Error("Home path is invalid");
  const entry = readPath(path);
  const expected = resolve(path);
  if (entry && realpathSync.native(path) !== expected)
    throw new Error("Home path uses an alias");
  if ((entry && !entry.isDirectory()) || !trustedPath(path, entry))
    throw new Error("Home path is untrusted");
  return expected;
}

function outsideHomes(directory, homes) {
  if (!absolutePath(directory)) return false;
  const path = resolve(directory);
  return !homes.some(
    (home) =>
      path === home || path.startsWith(home.endsWith(sep) ? home : home + sep),
  );
}

function matchesSkeleton(home, name, skeleton) {
  try {
    return readBytes(join(skeleton, name), trusted).equals(
      readBytes(join(home, name)),
    );
  } catch {
    return false;
  }
}

export function scanHomes(invokingHome, manifestHome, findings, skeletonDir) {
  let inspecting = "[home]";
  try {
    const home = canonicalHome(invokingHome);
    inspecting = "[manifest home]";
    const otherHome = canonicalHome(manifestHome);
    const homes = [...new Set([home, otherHome])];
    inspecting = "[skeleton]";
    if (!outsideHomes(skeletonDir, homes)) {
      recordFinding(findings, "sandbox:skeleton", inspecting);
      return;
    }
    withPinnedDirectory(
      skeletonDir,
      (skeleton) => {
        for (const [index, root] of homes.entries()) {
          inspecting = index === 0 ? "[home]" : "[manifest home]";
          if (!readPath(root)) continue;
          scanEntries(root, inspecting, findings, (entry) => {
            if (
              index === 0 &&
              entry.isDirectory() &&
              scratchPattern.test(entry.name) &&
              !readPath(join(root, entry.name, ".seal-owner"))
            ) {
              const path = `[home]/${entry.name}`;
              const hint = "remove by hand once no seal is running";
              recordFinding(findings, "sandbox:state", `${path} (${hint})`);
              return true;
            }
            return (
              entry.isFile() &&
              shellFiles.has(entry.name) &&
              matchesSkeleton(root, entry.name, skeleton)
            );
          });
        }
        inspecting = "[skeleton]";
      },
      trusted,
    );
  } catch {
    const kind =
      inspecting === "[skeleton]"
        ? "sandbox:skeleton"
        : "sandbox:state-uninspectable";
    recordFinding(findings, kind, inspecting);
  }
}
