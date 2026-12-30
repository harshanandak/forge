import { plainChildName, pathComponent } from "../../contract/file-names.ts";
interface FolderEvidence {
  readonly home: string;
  readonly protectedRoots: readonly string[];
  readonly resolvedPath: string;
  readonly filesystem: string;
}
function absolute(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.startsWith("/") &&
    path.slice(1).split("/").every(pathComponent)
  );
}
function within(path: string, root: string) {
  return path === root || path.startsWith(root + "/");
}
export function eligibleFolder(
  path: string,
  evidence: Partial<FolderEvidence> | null | undefined,
): boolean {
  if (!evidence) return false;
  const { home, protectedRoots, resolvedPath, filesystem } = evidence;
  if (
    filesystem !== "local" ||
    resolvedPath !== path ||
    !absolute(home) ||
    home.includes("/.") ||
    (home !== "/root" && !home.includes("/", 1)) ||
    !absolute(path) ||
    !path.startsWith(home + "/") ||
    !path
      .slice(home.length + 1)
      .split("/")
      .every(plainChildName) ||
    !Array.isArray(protectedRoots) ||
    !protectedRoots.length
  )
    return false;
  const folder = path.toLowerCase().toUpperCase().normalize("NFC");
  for (const value of protectedRoots) {
    if (!absolute(value)) return false;
    const root = value.toLowerCase().toUpperCase().normalize("NFC");
    if (within(folder, root) || within(root, folder)) return false;
  }
  return true;
}
