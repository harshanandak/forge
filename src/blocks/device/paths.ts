const unsafe =
  /[\p{Zl}\p{Zp}\p{Noncharacter_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}:/\\]/u;
const sensitive =
  /^(?:\.|(?:_netrc|fish_history)$|id_(?:rsa|dsa|ecdsa|ed25519))|\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars(?:\.json)?|tfstate(?:\.backup)?)$|(?:^|[^\p{L}\p{N}])(?:credentials?|secrets?|passwords?|tokens?)(?:$|[^\p{L}\p{N}])/iu;
export function plainChildName(name: unknown): name is string {
  return component(name) && !sensitive.test(name);
}
function component(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    encoder.encode(name).length <= 255 &&
    name.normalize("NFC") === name &&
    !unsafe.test(name) &&
    !/[. ]$/.test(name)
  );
}
const encoder = new TextEncoder();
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
    path.slice(1).split("/").every(component)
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
