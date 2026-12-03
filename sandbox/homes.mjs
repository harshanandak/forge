import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { command } from "./command.mjs";
import { recordFinding } from "./findings.mjs";
import { readBytes, readPath, readPinnedBytes } from "./io.mjs";
import { absolutePath } from "./manifest.mjs";
import { scanEntries } from "./preflight.mjs";

const shellFiles = new Set([".bashrc", ".bash_logout", ".profile", ".zshrc"]);
const trusted = (stat) =>
  stat &&
  (stat.uid === 0 || stat.uid === process.getuid()) &&
  (stat.mode & 0o022) === 0;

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
  return readPath(path) ? realpathSync.native(path) : resolve(path);
}

function trustedSkeleton(directory, homes) {
  if (!absolutePath(directory)) return null;
  const stat = readPath(directory);
  if (!stat?.isDirectory() || !trusted(stat)) return null;
  const canonical = realpathSync.native(directory);
  if (
    canonical !== resolve(directory) ||
    homes.some(
      (home) =>
        canonical === home ||
        canonical.startsWith(home.endsWith(sep) ? home : home + sep),
    )
  )
    return null;
  return canonical;
}

function matchesSkeleton(home, name, skeleton) {
  try {
    const reference = join(skeleton, name);
    const stat = readPath(reference);
    return (
      stat?.isFile() &&
      trusted(stat) &&
      readPinnedBytes(reference).equals(readBytes(join(home, name)))
    );
  } catch {
    return false;
  }
}

export function scanHomes(invokingHome, manifestHome, findings, skeletonDir) {
  const homes = [...new Set([invokingHome, manifestHome].map(canonicalHome))];
  const skeleton = trustedSkeleton(skeletonDir, homes);
  if (!skeleton) {
    recordFinding(findings, "sandbox:skeleton", "[skeleton]");
    return;
  }
  for (const [index, home] of homes.entries())
    scanEntries(
      home,
      index === 0 ? "[home]" : "[manifest home]",
      findings,
      (entry) =>
        entry.isFile() &&
        shellFiles.has(entry.name) &&
        matchesSkeleton(home, entry.name, skeleton),
    );
}
