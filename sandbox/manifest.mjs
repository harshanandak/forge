import { isAbsolute } from "node:path";
import { decodeText, readPinnedBytes } from "./io.mjs";

const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const versionPattern =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const repoPattern =
  /^https:\/\/github\.com\/[A-Za-z0-9-]+\/(?!\.{1,2}\/?$)[A-Za-z0-9_.-]+\/?$/;

const integrityPattern = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/;
const closedObject = (value, keys) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const textMatches = (value, pattern) =>
  typeof value === "string" && pattern.test(value);
export const absolutePath = (value) =>
  typeof value === "string" &&
  isAbsolute(value) &&
  Array.from(value).every((character) => {
    const code = character.charCodeAt(0);
    return code > 31 && code !== 127;
  });

export function loadManifest(path) {
  let manifest;
  try {
    manifest = JSON.parse(decodeText(readPinnedBytes(path)));
  } catch {
    throw new Error("Cannot read or parse sandbox manifest");
  }
  if (
    !closedObject(manifest, [
      "schemaVersion",
      "id",
      "user",
      "forge",
      "launcher",
      "repo",
      "account",
      "skeletonDir",
    ])
  )
    throw new Error("Manifest must be a closed object");
  const {
    schemaVersion,
    id,
    user,
    forge,
    launcher,
    repo,
    account,
    skeletonDir,
  } = manifest;
  const names = launcher?.names;
  const valid =
    schemaVersion === "forge.sandbox/1" &&
    textMatches(id, namePattern) &&
    textMatches(user, /^[A-Za-z_][A-Za-z0-9_.-]*[$]?$/) &&
    absolutePath(skeletonDir) &&
    closedObject(forge, ["version", "integrity"]) &&
    textMatches(forge.version, versionPattern) &&
    textMatches(forge.integrity, integrityPattern) &&
    Buffer.from(forge.integrity.slice("sha512-".length), "base64").length ===
      64 &&
    closedObject(launcher, ["prefix", "bin", "names"]) &&
    absolutePath(launcher.prefix) &&
    absolutePath(launcher.bin) &&
    Array.isArray(names) &&
    names.length > 0 &&
    names.every((name) => textMatches(name, namePattern)) &&
    new Set(names).size === names.length &&
    closedObject(repo, [
      "url",
      "dir",
      "cloneAt",
      ...(Object.hasOwn(repo ?? {}, "commit") ? ["commit"] : []),
    ]) &&
    (!Object.hasOwn(repo, "commit") ||
      textMatches(repo.commit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)) &&
    textMatches(repo.url, repoPattern) &&
    absolutePath(repo.dir) &&
    (repo.cloneAt === "image" || repo.cloneAt === "boot") &&
    closedObject(account, ["login", "approvalFile"]) &&
    textMatches(account.login, /^[A-Za-z0-9-]+$/) &&
    absolutePath(account.approvalFile);
  if (!valid) throw new Error("Manifest fields are invalid");
  return manifest;
}
