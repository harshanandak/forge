const reserved =
  /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
const unsafe =
  /[\p{Zl}\p{Zp}\p{Noncharacter_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}<>:"/\\|?*]/u;
export function plainChildName(name: unknown): name is string {
  return (
    portable(name) &&
    !sensitive.has(name.toLowerCase()) &&
    !/^\.env\./i.test(name)
  );
}
function portable(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    encoder.encode(name).length <= 255 &&
    !/^[^. ]{1,6}~[0-9]+(?:\.|$)/.test(name) &&
    name.normalize("NFC") === name &&
    !unsafe.test(name) &&
    !/[. ]$/.test(name) &&
    !reserved.test(name)
  );
}
const encoder = new TextEncoder();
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
  ".env",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnpmrc",
  ".netrc",
  "_netrc",
  ".gitconfig",
  ".git-credentials",
  ".bash_history",
  ".zsh_history",
  ".sh_history",
  ".history",
  "fish_history",
  ".pypirc",
  ".bunfig.toml",
]);
interface FolderEvidence {
  readonly home: string;
  readonly protectedRoots: readonly string[];
  readonly resolvedPath: string;
  readonly filesystem: string;
}
function canonical(path: unknown, component = portable) {
  if (typeof path !== "string") return;
  const windows = /^[a-z]:\\/i.test(path);
  if (!windows && !path.startsWith("/")) return;
  const parts = path.slice(windows ? 3 : 1).split(windows ? "\\" : "/");
  if (!parts.every(component)) return;
  return path.replaceAll("\\", "/").toLowerCase();
}
function within(path: string, root: string) {
  return path === root || path.startsWith(root + "/");
}
export function eligibleFolder(
  path: string,
  evidence: Partial<FolderEvidence> | null | undefined,
): boolean {
  if (
    !evidence ||
    evidence.filesystem !== "local" ||
    evidence.resolvedPath !== path ||
    !Array.isArray(evidence.protectedRoots) ||
    evidence.protectedRoots.length === 0
  )
    return false;
  const folder = canonical(path, plainChildName);
  const home = canonical(evidence.home);
  if (
    !folder ||
    !home ||
    within(home, folder) ||
    folder.startsWith("/") !== home.startsWith("/") ||
    restricted(folder, home)
  )
    return false;
  for (const value of evidence.protectedRoots) {
    if (typeof value !== "string") return false;
    const root = canonical(value);
    if (
      !root ||
      root.startsWith("/") !== folder.startsWith("/") ||
      within(folder, root) ||
      within(root, folder)
    )
      return false;
  }
  return true;
}

function restricted(folder: string, home: string) {
  const posix = folder.startsWith("/");
  const local = posix ? folder : folder.slice(2);
  if (
    posix
      ? /^\/(etc|proc|sys|dev|root|run|boot|var|usr|bin|sbin|lib|system|library|private)(\/|$)/.test(
          local,
        )
      : /^\/(windows|program files( \(x86\))?|programdata)(\/|$)/.test(local)
  )
    return true;
  if (within(folder, home))
    return (
      within(folder, home + "/appdata") || within(folder, home + "/library")
    );
  return within(local, "/users") || (posix && within(local, "/home"));
}
