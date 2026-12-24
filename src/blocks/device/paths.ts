const reserved =
  /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
const unsafe =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}<>:"/\\|?*]/u;
export function plainChildName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.normalize("NFC") === name &&
    !unsafe.test(name) &&
    !/[. ]$/.test(name) &&
    !reserved.test(name)
  );
}
const sensitive = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".forge",
  ".azure",
  ".kube",
  ".docker",
  ".config",
  ".credentials",
  ".git",
]);
interface FolderEvidence {
  readonly home: string;
  readonly protectedRoots: readonly string[];
  readonly resolvedPath: string;
  readonly filesystem: string;
}
function canonical(path: string) {
  if (typeof path !== "string") return;
  const windows = /^[a-z]:\\/i.test(path);
  if (!windows && !path.startsWith("/")) return;
  const parts = path.slice(windows ? 3 : 1).split(windows ? "\\" : "/");
  if (!parts.every(plainChildName)) return;
  return path.replaceAll("\\", "/").toLowerCase();
}
function within(path: string, root: string) {
  return path === root || path.startsWith(root + "/");
}
export function eligibleFolder(
  path: string,
  evidence: FolderEvidence,
): boolean {
  if (
    evidence.filesystem !== "local" ||
    evidence.resolvedPath !== path ||
    !Array.isArray(evidence.protectedRoots)
  )
    return false;
  const folder = canonical(path);
  const home = canonical(evidence.home);
  if (
    !folder ||
    !home ||
    within(home, folder) ||
    folder.split("/").some((part) => sensitive.has(part))
  )
    return false;
  for (const value of evidence.protectedRoots) {
    if (typeof value !== "string") return false;
    const root = canonical(value);
    if (!root || within(folder, root) || within(root, folder)) return false;
  }
  return true;
}
