import { createHash } from "node:crypto";
import { entryKind, pointsToSamePath } from "../../adapters/fs/index.ts";
import { digestBytes } from "../../core/config/pointer.ts";
import { redactPathSecrets } from "../../contract/secrets.ts";
import {
  MAX_PROJECTS,
  MAX_SOURCE_FILE_BYTES,
  MEMORY_LAYOUTS,
  nodeMemoryAccess,
  type MigrateFileAccess,
} from "./migrate.ts";

export const MAX_SCAN_DEPTH = 8;
export const MAX_SOURCE_ITEMS = 256;
export const MAX_TOTAL_ITEMS = 1024;
export const MAX_SKILL_FILES = 128;
export const MAX_READ_BYTES = 16_777_216;

type Kind = "instructions" | "skill" | "memory";
type Scope = "project" | "home";
type Limit =
  | "max_files"
  | "max_total_files"
  | "max_skill_files"
  | "max_depth"
  | "max_file_bytes"
  | "max_read_bytes"
  | "max_projects";
type Reason =
  | "credential_name"
  | "symlink_refused"
  | "not_regular_file"
  | "too_large"
  | "unreadable"
  | "traversal_failed";
type Source = { tool: string; kind: Kind; scope: Scope };
type LimitHit = Source & { limit: Limit };
type Row = Source & {
  path: string;
  size: number | null;
  files?: number;
  skipped?: number;
  reason?: Reason;
  digest?: string;
};
type SkillPart = [rel: string, size: number, digest: string];
type Listed = ReturnType<MigrateFileAccess["list"]>;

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

const CREDENTIAL_RE =
  /^\.env(?:\..+)?$|\.env$|(?:^|[._-])(?:auth|oauth|credentials?|tokens?|keys?|secrets?|id_rsa|id_ed25519)(?:$|[._-])|\.(?:pem|p12|pfx|key)$/i;

export const isCredentialFileName = (path: string): boolean =>
  CREDENTIAL_RE.test(path.slice(path.lastIndexOf("/") + 1));

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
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
const skillDigest = (parts: SkillPart[]): string => {
  const hash = createHash("sha256").update("skill\0");
  for (const [rel, size, digest] of parts.sort((a, b) => cmp(a[0], b[0])))
    hash.update(`${rel.length}:${rel}\0${size}\0${digest}\n`);
  return `s:${hash.digest("hex")}`;
};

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

export function listImportCandidates(
  projectRoot: string,
  homeRoot: string,
  tools?: readonly string[],
  accessFor: (scope: Scope, root: string) => MigrateFileAccess = (_, root) =>
    nodeImportAccess(root),
) {
  const selected = tools ? new Set(tools) : undefined;
  const rows: Row[] = [];
  const sourceCounts = new Map<string, number>();
  const hits = new Map<string, LimitHit>();
  let readBytes = 0;

  const probe = (
    files: MigrateFileAccess,
    path: string,
    hit: (limit: Limit) => void,
  ) => {
    if (path.split("/").length > MAX_SCAN_DEPTH)
      return (hit("max_depth"), "depth");
    try {
      return files.kind(path);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return /symlink|dangling/i.test(msg)
        ? "symlink_refused"
        : "traversal_failed";
    }
  };

  const readFile = (
    files: MigrateFileAccess,
    path: string,
    hit: (limit: Limit) => void,
  ): { size: number | null; reason?: Reason; digest?: string } => {
    const size = tryGet(() => files.size(path));
    if (size === undefined) return { size: null, reason: "unreadable" };
    if (size > MAX_SOURCE_FILE_BYTES)
      return (hit("max_file_bytes"), { size, reason: "too_large" });
    const allowed = Math.min(MAX_SOURCE_FILE_BYTES, MAX_READ_BYTES - readBytes);
    if (size > allowed) return (hit("max_read_bytes"), { size });
    const bytes = tryGet(() => files.read(path, allowed));
    readBytes += bytes ? bytes.byteLength : size;
    return bytes
      ? { size: bytes.byteLength, digest: digestBytes(bytes) }
      : { size, reason: "unreadable" };
  };

  const scan = (
    scope: Scope,
    files: MigrateFileAccess,
    tool: string,
    kind: Kind,
  ) => {
    const sourceKey = `${scope}:${tool}:${kind}`;
    const hit = (limit: Limit) =>
      hits.set(`${limit}:${sourceKey}`, { limit, tool, kind, scope });
    const remaining = () =>
      MAX_SOURCE_ITEMS - (sourceCounts.get(sourceKey) ?? 0);
    const canAdd = () =>
      remaining() <= 0
        ? (hit("max_files"), false)
        : rows.length < MAX_TOTAL_ITEMS || (hit("max_total_files"), false);
    const push = (path: string, item: Omit<Row, keyof Source | "path">) => {
      if (!canAdd()) return;
      sourceCounts.set(sourceKey, (sourceCounts.get(sourceKey) ?? 0) + 1);
      rows.push({ tool, kind, scope, path: redactPathSecrets(path), ...item });
    };

    const readSkill = (dir: string, first: Listed) => {
      let fileCount = 0;
      let totalSize = 0;
      let skipped = 0;
      let seen = 0;
      let digestOk = !first.truncated && first.error === undefined;
      let reason: Reason | undefined;
      const parts: SkillPart[] = [];
      const skip = (why: Reason) => {
        skipped += 1;
        reason ??= why;
        digestOk = false;
      };
      if (first.error !== undefined) skip("unreadable");
      if (first.truncated) hit("max_skill_files");
      const stack: [string, readonly string[]][] = [[dir, first.names]];
      while (stack.length > 0) {
        const [sub, names] = stack.pop()!;
        for (const name of names) {
          if (seen >= MAX_SKILL_FILES) {
            hit("max_skill_files");
            digestOk = false;
            stack.length = 0;
            break;
          }
          seen += 1;
          const full = `${sub}/${name}`;
          if (isCredentialFileName(full)) {
            skip("credential_name");
            continue;
          }
          const entry = probe(files, full, hit);
          if (entry === "missing") continue;
          if (entry === "depth") {
            digestOk = false;
            continue;
          }
          if (entry === "directory") {
            const left = MAX_SKILL_FILES - seen;
            const next = files.list(full, Math.max(1, left));
            if (next.error !== undefined) skip("unreadable");
            if (next.truncated || (left === 0 && next.names.length > 0)) {
              hit("max_skill_files");
              digestOk = false;
            }
            if (left > 0) stack.push([full, next.names]);
          } else if (entry !== "file") {
            skip(reasonFor(entry));
          } else {
            const file = readFile(files, full, hit);
            if (file.size === null) skip(file.reason ?? "unreadable");
            else {
              fileCount += 1;
              totalSize += file.size;
              if (file.reason) skip(file.reason);
              else if (file.digest)
                parts.push([
                  full.slice(dir.length + 1),
                  file.size,
                  file.digest,
                ]);
              else digestOk = false;
            }
          }
        }
      }
      push(dir, {
        size: totalSize,
        files: fileCount,
        ...(skipped > 0 ? { skipped, ...(reason ? { reason } : {}) } : {}),
        ...(digestOk ? { digest: skillDigest(parts) } : {}),
      });
    };

    const visit = (
      path: string,
      mode: "f" | "d",
      known?: string,
      isRoot?: boolean,
    ) => {
      if (!canAdd()) return;
      if (isCredentialFileName(path))
        return push(path, { size: null, reason: "credential_name" });
      const entry = known ?? probe(files, path, hit);
      if (entry === "missing" || entry === "depth") return;
      if (mode === "f") {
        if (entry !== "file")
          return push(path, { size: null, reason: reasonFor(entry) });
        const file = readFile(files, path, hit);
        return push(path, {
          size: file.size,
          ...(file.reason ? { reason: file.reason } : {}),
          ...(file.digest ? { digest: `f:${file.digest}` } : {}),
        });
      }
      if (entry !== "directory")
        return push(path, { size: null, reason: reasonFor(entry) });
      const inSkill = kind === "skill" && !isRoot;
      const listed = files.list(path, inSkill ? MAX_SKILL_FILES : remaining());
      if (inSkill && listed.names.includes("SKILL.md"))
        return readSkill(path, listed);
      if (listed.truncated) hit(inSkill ? "max_skill_files" : "max_files");
      if (listed.error !== undefined)
        push(path, { size: null, reason: "unreadable" });
      for (const name of listed.names) {
        if (!canAdd()) return;
        const child = `${path}/${name}`;
        if (isCredentialFileName(child)) {
          push(child, { size: null, reason: "credential_name" });
          continue;
        }
        const childKind = probe(files, child, hit);
        if (childKind === "directory" || childKind === "file")
          visit(child, childKind === "file" ? "f" : "d", childKind);
        else if (childKind !== "missing" && childKind !== "depth")
          push(child, { size: null, reason: reasonFor(childKind) });
      }
    };
    return { canAdd, hit, push, visit };
  };

  const scanScope = (scope: Scope, root: string) => {
    const files = accessFor(scope, root);
    for (const [tool, kind, path, mode, where] of SOURCES) {
      if (
        (where === "p" && scope !== "project") ||
        (selected && !selected.has(tool))
      )
        continue;
      scan(scope, files, tool, kind).visit(path, mode, undefined, true);
    }
    if (scope !== "home") return;
    for (const layout of MEMORY_LAYOUTS) {
      if (selected && !selected.has(layout.harness)) continue;
      const target = scan(scope, files, layout.harness, "memory");
      const rootKind = probe(files, layout.projects, target.hit);
      if (rootKind === "missing" || rootKind === "depth") continue;
      if (rootKind !== "directory") {
        target.push(layout.projects, {
          size: null,
          reason: reasonFor(rootKind),
        });
        continue;
      }
      const projects = files.list(layout.projects, MAX_PROJECTS);
      if (projects.truncated) target.hit("max_projects");
      if (projects.error !== undefined)
        target.push(layout.projects, { size: null, reason: "unreadable" });
      for (const project of projects.names) {
        if (!target.canAdd()) break;
        const dir = `${layout.projects}/${project}`;
        const projectKind = probe(files, dir, target.hit);
        if (projectKind === "directory")
          target.visit(`${dir}/${layout.memory}`, "d", undefined, true);
        else if (
          projectKind !== "missing" &&
          projectKind !== "depth" &&
          projectKind !== "other"
        )
          target.push(dir, { size: null, reason: reasonFor(projectKind) });
      }
    }
  };

  scanScope("project", projectRoot);
  if (projectRoot !== homeRoot && !pointsToSamePath(projectRoot, homeRoot))
    scanScope("home", homeRoot);

  const digestCounts = new Map<string, number>();
  for (const row of rows)
    if (row.digest)
      digestCounts.set(row.digest, (digestCounts.get(row.digest) ?? 0) + 1);
  const bySource = (a: Source, b: Source) =>
    cmp(a.scope, b.scope) || cmp(a.tool, b.tool) || cmp(a.kind, b.kind);
  const limitsReached = [...hits.values()].sort(
    (a, b) => cmp(a.limit, b.limit) || bySource(a, b),
  );
  return {
    kind: "agent-config.import-list" as const,
    dryRun: true as const,
    items: rows
      .map(({ digest, ...item }) => ({
        ...item,
        duplicate: digest !== undefined && (digestCounts.get(digest) ?? 0) > 1,
      }))
      .sort((a, b) => bySource(a, b) || cmp(a.path, b.path)),
    limits: {
      maxFiles: MAX_SOURCE_ITEMS,
      maxTotalFiles: MAX_TOTAL_ITEMS,
      maxSkillFiles: MAX_SKILL_FILES,
      maxDepth: MAX_SCAN_DEPTH,
      maxFileBytes: MAX_SOURCE_FILE_BYTES,
      maxReadBytes: MAX_READ_BYTES,
      maxProjects: MAX_PROJECTS,
    },
    limitsReached: limitsReached,
    truncated: limitsReached.length > 0,
  };
}
