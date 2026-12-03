import { realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { command } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import { readBytes, readPath, withPinnedDirectory } from "./io.mjs";
import { absolutePath } from "./manifest.mjs";
import { scanEntries } from "./preflight.mjs";

const shellFiles = new Set([".bashrc", ".bash_logout", ".profile", ".zshrc"]);
const trusted = (stat, owner = process.getuid()) =>
  (stat.uid === 0 || stat.uid === owner) && (stat.mode & 0o022) === 0;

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
  let entry = readPath(path);
  const expected = resolve(path);
  if (entry && realpathSync.native(path) !== expected)
    throw new Error("Home path uses an alias");
  const owner = entry?.uid ?? process.getuid();
  for (let current = path; ; current = dirname(current)) {
    if (entry && (!entry.isDirectory() || !trusted(entry, owner)))
      throw new Error("Home path is untrusted");
    const parent = dirname(current);
    if (parent === current) return expected;
    entry = readPath(parent);
  }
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
          scanEntries(
            root,
            inspecting,
            findings,
            (entry) =>
              entry.isFile() &&
              shellFiles.has(entry.name) &&
              matchesSkeleton(root, entry.name, skeleton),
          );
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
