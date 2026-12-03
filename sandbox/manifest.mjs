import { isAbsolute } from "node:path";
import { readText } from "./io.mjs";

const namePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const versionPattern =
  /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const repoPattern =
  /^https:\/\/github\.com\/[A-Za-z0-9-]+\/(?!\.{1,2}\/?$)[A-Za-z0-9_.-]+\/?$/;

const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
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
  const manifest = JSON.parse(readText(path, true));
  if (!object(manifest)) throw new Error("Manifest must be an object");
  const { schemaVersion, id, user, forge, launcher, repo, account } = manifest;
  const names = launcher?.names;
  const valid =
    schemaVersion === "forge.sandbox/1" &&
    textMatches(id, namePattern) &&
    textMatches(user, /^[A-Za-z_][A-Za-z0-9_.-]*[$]?$/) &&
    object(forge) &&
    textMatches(forge.version, versionPattern) &&
    textMatches(forge.integrity, /^sha512-.+$/) &&
    object(launcher) &&
    absolutePath(launcher.prefix) &&
    absolutePath(launcher.bin) &&
    Array.isArray(names) &&
    names.length > 0 &&
    names.every((name) => textMatches(name, namePattern)) &&
    new Set(names).size === names.length &&
    object(repo) &&
    textMatches(repo.url, repoPattern) &&
    absolutePath(repo.dir) &&
    (repo.cloneAt === "image" || repo.cloneAt === "boot") &&
    object(account) &&
    textMatches(account.login, /^[A-Za-z0-9-]+$/) &&
    absolutePath(account.approvalFile);
  if (!valid) throw new Error("Manifest fields are invalid");
  return manifest;
}
