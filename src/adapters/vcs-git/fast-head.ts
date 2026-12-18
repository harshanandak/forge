export type RefLocation = "git" | "common";

export interface FastRefStore {
  hasEntry(location: RefLocation, segments: readonly string[]): boolean;
  readFile(
    location: RefLocation,
    segments: readonly string[],
    maxBytes?: number,
  ): string | undefined;
  isCommit(oid: string): boolean;
}

const PACKED_REFS_LIMIT_BYTES = 2 * 1024 * 1024;
const OID_SHA1 = /^[0-9a-f]{40}$/;
const SYMREF = /^ref:[ \t]+(refs\/\S+)$/;
const SIMPLE_REF_NAME = /^[A-Za-z0-9._/-]+$/;
const HEX_ONLY = /^[0-9a-f]{4,64}$/i;
const PRIVATE_REF_PREFIXES = [
  "refs/worktree/",
  "refs/bisect/",
  "refs/rewritten/",
];

function refLocation(ref: string): RefLocation {
  return PRIVATE_REF_PREFIXES.some((prefix) => ref.startsWith(prefix))
    ? "git"
    : "common";
}

function refSegments(name: string): readonly string[] | undefined {
  if (
    !SIMPLE_REF_NAME.test(name) ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.includes("//") ||
    name.includes("..") ||
    name.endsWith(".lock")
  )
    return undefined;
  const parts = name.split("/");
  if (
    parts.some(
      (part) =>
        part === "" ||
        part.startsWith(".") ||
        part.endsWith(".") ||
        part.endsWith(".lock"),
    )
  )
    return undefined;
  return parts;
}

function readPackedRefs(store: FastRefStore): Map<string, string> | undefined {
  if (!store.hasEntry("common", ["packed-refs"])) return new Map();
  const text = store.readFile(
    "common",
    ["packed-refs"],
    PACKED_REFS_LIMIT_BYTES,
  );
  if (text === undefined) return undefined;
  const map = new Map<string, string>();
  for (const row of text.split(/\r?\n/)) {
    if (row === "" || row.startsWith("#") || row.startsWith("^")) continue;
    const space = row.indexOf(" ");
    if (space !== 40) continue;
    const oid = row.slice(0, 40);
    const ref = row.slice(41);
    if (!OID_SHA1.test(oid) || ref === "") continue;
    map.set(ref, oid);
  }
  return map;
}

function resolveCommitRef(
  store: FastRefStore,
  target: string,
  depth = 0,
): string | undefined {
  if (depth > 4 || !target.startsWith("refs/heads/")) return undefined;
  const parts = refSegments(target);
  if (parts === undefined) return undefined;
  if (store.hasEntry("common", parts)) {
    const line = store.readFile("common", parts)?.trim();
    if (line === undefined) return undefined;
    if (OID_SHA1.test(line)) return store.isCommit(line) ? line : undefined;
    const sym = SYMREF.exec(line);
    return sym === null
      ? undefined
      : resolveCommitRef(store, sym[1]!, depth + 1);
  }
  const packed = readPackedRefs(store);
  const oid = packed?.get(target);
  return oid !== undefined && store.isCommit(oid) ? oid : undefined;
}

function followSymbolicRef(
  store: FastRefStore,
  initial: string,
): string | undefined {
  let target = initial;
  for (let depth = 0; depth <= 4; depth += 1) {
    const parts = refSegments(target);
    if (parts === undefined) return undefined;
    const location = refLocation(target);
    if (!store.hasEntry(location, parts)) return target;
    const line = store.readFile(location, parts)?.trim();
    if (line === undefined) return undefined;
    if (OID_SHA1.test(line)) return target;
    const next = SYMREF.exec(line);
    if (next === null) return undefined;
    target = next[1]!;
  }
  return undefined;
}

export function fastCurrentBranch(
  store: FastRefStore,
): { readonly found: boolean; readonly branch?: string } | undefined {
  const head = store.readFile("git", ["HEAD"])?.trim();
  if (head === undefined) return undefined;
  if (OID_SHA1.test(head)) return { found: true };
  const sym = SYMREF.exec(head);
  if (sym === null) return undefined;
  const resolved = followSymbolicRef(store, sym[1]!);
  if (resolved === undefined || !resolved.startsWith("refs/heads/"))
    return undefined;
  return { found: true, branch: resolved.slice("refs/heads/".length) };
}

export function fastDefaultBranch(
  store: FastRefStore,
  remote: string,
):
  | { readonly kind: "branch"; readonly branch: string }
  | { readonly kind: "missing" }
  | undefined {
  const parts = refSegments(remote);
  if (parts === undefined) return undefined;
  const refParts = ["refs", "remotes", ...parts, "HEAD"];
  if (store.hasEntry("common", refParts)) {
    const head = store.readFile("common", refParts)?.trim();
    if (head === undefined) return undefined;
    const sym = SYMREF.exec(head);
    if (sym === null) return undefined;
    const resolved = followSymbolicRef(store, sym[1]!);
    if (resolved === undefined) return undefined;
    const prefix = `refs/remotes/${remote}/`;
    const branch = resolved.startsWith(prefix)
      ? resolved.slice(prefix.length)
      : resolved;
    return { kind: "branch", branch };
  }
  if (!store.hasEntry("common", ["packed-refs"])) return { kind: "missing" };
  const text = store.readFile(
    "common",
    ["packed-refs"],
    PACKED_REFS_LIMIT_BYTES,
  );
  if (text === undefined || text.includes(`refs/remotes/${remote}/HEAD`))
    return undefined;
  return { kind: "missing" };
}

export function fastRevision(
  store: FastRefStore,
  ref: string,
): string | undefined {
  if (ref === "HEAD") {
    const head = store.readFile("git", ["HEAD"])?.trim();
    if (head === undefined) return undefined;
    if (OID_SHA1.test(head)) return store.isCommit(head) ? head : undefined;
    const sym = SYMREF.exec(head);
    return sym === null ? undefined : resolveCommitRef(store, sym[1]!);
  }
  if (ref.startsWith("refs/heads/")) return resolveCommitRef(store, ref);
  if (ref.startsWith("main-worktree/") || HEX_ONLY.test(ref)) return undefined;
  const parts = refSegments(ref);
  if (parts === undefined || (parts.length === 1 && /HEAD$/.test(ref)))
    return undefined;
  const packed = readPackedRefs(store);
  if (packed === undefined) return undefined;
  const candidates = [
    parts,
    ["refs", ...parts],
    ["refs", "tags", ...parts],
    ["refs", "remotes", ...parts],
    ["refs", "remotes", ...parts, "HEAD"],
  ];
  for (const candidate of candidates) {
    if (store.hasEntry("git", candidate) || store.hasEntry("common", candidate))
      return undefined;
    if (packed.has(candidate.join("/"))) return undefined;
  }
  return resolveCommitRef(store, `refs/heads/${ref}`);
}
