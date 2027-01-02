import { entryKind, pointsToSamePath } from "../../adapters/fs/index.ts";
import { digestBytes } from "../../core/config/pointer.ts";
import { redactPathSecrets } from "../../contract/secrets.ts";
import {
  MAX_PROJECTS,
  MAX_SCAN_DEPTH,
  MAX_SOURCE_ENTRIES,
  MAX_SOURCE_FILE_BYTES,
  MEMORY_LAYOUTS,
  nodeMemoryAccess,
  type MigrateFileAccess,
} from "./migrate.ts";

type Kind = "instructions" | "skill" | "memory";
type Scope = "project" | "home";
type Limit = "max_files" | "max_depth" | "max_file_bytes" | "max_projects";
type Reason =
  | "credential_name"
  | "symlink_refused"
  | "not_regular_file"
  | "too_large"
  | "unreadable"
  | "traversal_failed";

const SOURCES: readonly [string, Kind, string, "f" | "d", "p" | "b"][] = [
  ["shared", "instructions", "AGENTS.md", "f", "p"],
  ["shared", "skill", ".agents/skills", "d", "b"],
  ["claude", "instructions", "CLAUDE.md", "f", "p"],
  ["claude", "instructions", ".claude/CLAUDE.md", "f", "b"],
  ["claude", "instructions", ".claude/AGENTS.md", "f", "b"],
  ["claude", "skill", ".claude/skills", "d", "b"],
  ["codex", "instructions", ".codex/AGENTS.md", "f", "b"],
  ["codex", "memory", ".codex/memories", "d", "b"],
  ["opencode", "instructions", ".config/opencode/AGENTS.md", "f", "b"],
  ["antigravity", "instructions", "GEMINI.md", "f", "p"],
  ["antigravity", "instructions", ".gemini/AGENTS.md", "f", "b"],
  ["antigravity", "instructions", ".gemini/GEMINI.md", "f", "b"],
  ["antigravity", "memory", ".gemini/memory.md", "f", "b"],
  ["antigravity", "memory", ".gemini/memory", "d", "b"],
  ["pi", "instructions", ".pi/agent/AGENTS.md", "f", "b"],
  ["hermes", "instructions", ".hermes/SOUL.md", "f", "b"],
];

const LIMIT_ORDER: readonly Limit[] = [
  "max_files",
  "max_depth",
  "max_file_bytes",
  "max_projects",
];
const CREDENTIAL_RE =
  /^\.env(?:\..+)?$|\.env$|(?:^|[._-])(?:auth|oauth|credentials?|tokens?|keys?|secrets?|id_rsa|id_ed25519)(?:$|[._-])|\.(?:pem|p12|pfx|key)$/i;

export const isCredentialFileName = (path: string): boolean =>
  CREDENTIAL_RE.test(path.slice(path.lastIndexOf("/") + 1));

function nodeImportAccess(root: string): MigrateFileAccess {
  return {
    ...nodeMemoryAccess(root),
    kind(path) {
      try {
        return entryKind(root, path, true);
      } catch (error) {
        if (entryKind(root, path, false) === "link") return "link";
        throw error;
      }
    },
  };
}

const reasonFor = (kind: string): Reason =>
  kind === "link" || kind === "symlink_refused"
    ? "symlink_refused"
    : kind === "traversal_failed"
      ? "traversal_failed"
      : "not_regular_file";

const tryGet = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

export function listImportCandidates(
  projectRoot: string,
  homeRoot: string,
  tools?: readonly string[],
  accessFor: (scope: Scope, root: string) => MigrateFileAccess = (_, root) =>
    nodeImportAccess(root),
) {
  const selected = tools ? new Set(tools) : undefined;
  const rows: {
    tool: string;
    kind: Kind;
    scope: Scope;
    path: string;
    size: number | null;
    reason?: Reason;
    digest?: string;
  }[] = [];
  const limits = new Set<Limit>();
  const canAdd = () =>
    rows.length < MAX_SOURCE_ENTRIES || (limits.add("max_files"), false);
  const probe = (files: MigrateFileAccess, path: string) => {
    if (path.split("/").length > MAX_SCAN_DEPTH)
      return (limits.add("max_depth"), "depth");
    try {
      return files.kind(path);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return /symlink|dangling/i.test(msg)
        ? "symlink_refused"
        : "traversal_failed";
    }
  };
  const scan = (
    scope: Scope,
    files: MigrateFileAccess,
    tool: string,
    kind: Kind,
  ) => {
    const push = (
      path: string,
      size: number | null,
      reason?: Reason,
      digest?: string,
    ) => {
      if (!canAdd()) return;
      rows.push({
        tool,
        kind,
        scope,
        path: redactPathSecrets(path),
        size,
        ...(reason ? { reason } : {}),
        ...(digest ? { digest } : {}),
      });
    };
    const visit = (
      path: string,
      mode: "f" | "d",
      known?: "file" | "directory",
    ): void => {
      if (!canAdd()) return;
      if (isCredentialFileName(path))
        return push(path, null, "credential_name");
      const entry = known ?? probe(files, path);
      if (entry === "missing" || entry === "depth") return;
      if (mode === "f") {
        if (entry !== "file") return push(path, null, reasonFor(entry));
        const size = tryGet(() => files.size(path));
        if (size === undefined) return push(path, null, "unreadable");
        if (size > MAX_SOURCE_FILE_BYTES)
          return (limits.add("max_file_bytes"), push(path, size, "too_large"));
        const bytes = tryGet(() => files.read(path, MAX_SOURCE_FILE_BYTES));
        return bytes
          ? push(path, bytes.byteLength, undefined, digestBytes(bytes))
          : push(path, size, "unreadable");
      }
      if (entry !== "directory") return push(path, null, reasonFor(entry));
      const listed = files.list(path, MAX_SOURCE_ENTRIES);
      if (listed.truncated) limits.add("max_files");
      if (listed.error !== undefined) push(path, null, "unreadable");
      for (const name of listed.names) {
        if (!canAdd()) return;
        const child = `${path}/${name}`;
        if (isCredentialFileName(child)) {
          push(child, null, "credential_name");
          continue;
        }
        const ck = probe(files, child);
        if (ck === "directory" || ck === "file")
          visit(child, ck === "file" ? "f" : "d", ck);
        else if (ck !== "missing" && ck !== "depth")
          push(child, null, reasonFor(ck));
      }
    };
    return { push, visit };
  };
  const scanScope = (scope: Scope, root: string) => {
    const files = accessFor(scope, root);
    for (const [tool, kind, path, mode, where] of SOURCES) {
      if (
        (where === "p" && scope !== "project") ||
        (selected && !selected.has(tool))
      )
        continue;
      scan(scope, files, tool, kind).visit(path, mode);
    }
    if (scope !== "home") return;
    for (const layout of MEMORY_LAYOUTS) {
      if (selected && !selected.has(layout.harness)) continue;
      const { push, visit } = scan(scope, files, layout.harness, "memory");
      const rk = probe(files, layout.projects);
      if (rk === "missing" || rk === "depth") continue;
      if (rk !== "directory") {
        push(layout.projects, null, reasonFor(rk));
        continue;
      }
      const projects = files.list(layout.projects, MAX_PROJECTS);
      if (projects.truncated) limits.add("max_projects");
      if (projects.error !== undefined)
        push(layout.projects, null, "unreadable");
      for (const project of projects.names) {
        if (!canAdd()) return;
        const dir = `${layout.projects}/${project}`;
        const pk = probe(files, dir);
        if (pk === "directory") visit(`${dir}/${layout.memory}`, "d");
        else if (pk !== "missing" && pk !== "depth" && pk !== "other")
          push(dir, null, reasonFor(pk));
      }
    }
  };
  scanScope("project", projectRoot);
  if (projectRoot !== homeRoot && !pointsToSamePath(projectRoot, homeRoot))
    scanScope("home", homeRoot);
  const counts = new Map<string, number>();
  for (const row of rows)
    if (row.digest) counts.set(row.digest, (counts.get(row.digest) ?? 0) + 1);
  const limitsReached = LIMIT_ORDER.filter((name) => limits.has(name));
  return {
    kind: "agent-config.import-list" as const,
    dryRun: true as const,
    items: rows
      .map(({ digest, ...item }) => ({
        ...item,
        duplicate: digest !== undefined && (counts.get(digest) ?? 0) > 1,
      }))
      .sort(
        (a, b) =>
          a.scope.localeCompare(b.scope) ||
          a.tool.localeCompare(b.tool) ||
          a.kind.localeCompare(b.kind) ||
          a.path.localeCompare(b.path),
      ),
    limits: {
      maxFiles: MAX_SOURCE_ENTRIES,
      maxDepth: MAX_SCAN_DEPTH,
      maxFileBytes: MAX_SOURCE_FILE_BYTES,
      maxProjects: MAX_PROJECTS,
    },
    limitsReached: limitsReached,
    truncated: limitsReached.length > 0,
  };
}
