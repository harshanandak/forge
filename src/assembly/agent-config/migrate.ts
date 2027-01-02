import {
  type BoundedDirectoryEntries,
  entryKind,
  listBoundedEntries,
  nodeConfigFiles,
  resolveIn,
} from "../../adapters/fs/index.ts";
import { entryIdentity } from "../../adapters/fs/durable-io.ts";
import { redactPathSecrets, scanText } from "../../contract/secrets.ts";

export const MAX_SCAN_DEPTH = 5;
export const MAX_PROJECTS = 128;
export const MAX_SOURCE_ENTRIES = 128;
export const MAX_SOURCE_FILE_BYTES = 65_536;

export const MEMORY_LAYOUTS = [
  {
    harness: "claude",
    projects: ".claude/projects",
    memory: "memory",
    suffix: ".md",
  },
] as const;

export interface MigrateSourceAudit {
  readonly harness: string;
  readonly path: string;
  readonly entries: number;
  readonly bytes: number;
  readonly secretHits: number;
  readonly skipped: number;
  readonly state: "complete" | "incomplete";
  readonly reason?: "traversal_failed";
}

export interface MigrateAudit {
  readonly kind: "agent-config.migrate-audit";
  readonly dryRun: true;
  readonly sources: readonly MigrateSourceAudit[];
  readonly notices: readonly {
    readonly code: "MANUAL_STEP";
    readonly harness: string;
    readonly path: string;
    readonly instruction: string;
  }[];
  readonly truncated: boolean;
}

type MigrateEntryKind = ReturnType<typeof entryKind>;

export interface MigrateFileAccess {
  kind(path: string): MigrateEntryKind;
  list(path: string, limit: number): BoundedDirectoryEntries;
  size(path: string): number | undefined;
  read(path: string, maxBytes: number): Uint8Array | undefined;
}

function fileSize(home: string, path: string): number | undefined {
  try {
    const held = entryIdentity(resolveIn(home, path, "refuse-all"));
    return held?.isFile() ? Number(held.size) : undefined;
  } catch {
    return undefined;
  }
}

export function nodeMemoryAccess(home: string): MigrateFileAccess {
  const files = nodeConfigFiles(home, { strict: true });
  return {
    kind: (path) => entryKind(home, path, true),
    list: (path, limit) => listBoundedEntries(home, path, limit),
    size: (path) => fileSize(home, path),
    read: (path, maxBytes) => files.read(path, maxBytes),
  };
}

function kindAt(
  files: MigrateFileAccess,
  path: string,
): MigrateEntryKind | "failed" {
  if (path.split("/").length > MAX_SCAN_DEPTH) return "missing" as const;
  try {
    return files.kind(path);
  } catch {
    return "failed";
  }
}

function decode(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function incompleteSource(harness: string, path: string): MigrateSourceAudit {
  return {
    harness,
    path: redactPathSecrets(path),
    entries: 0,
    bytes: 0,
    secretHits: 0,
    skipped: 0,
    state: "incomplete",
  };
}

export function auditHarnessMemory(
  home: string,
  harnesses?: readonly string[],
  files: MigrateFileAccess = nodeMemoryAccess(home),
): MigrateAudit {
  const selected = new Set(
    harnesses ?? MEMORY_LAYOUTS.map(({ harness }) => harness),
  );
  const sources: MigrateSourceAudit[] = [];
  const notices: MigrateAudit["notices"][number][] = [];
  let truncated = false;

  for (const layout of MEMORY_LAYOUTS) {
    if (!selected.has(layout.harness)) continue;
    const isDirectory = (path: string) => {
      const kind = kindAt(files, path);
      if (kind === "failed")
        sources.push({
          ...incompleteSource(layout.harness, path),
          reason: "traversal_failed",
        });
      return kind === "directory";
    };
    if (!isDirectory(layout.projects)) continue;
    const projects = files.list(layout.projects, MAX_PROJECTS);
    truncated ||= projects.truncated;
    if (projects.error !== undefined)
      sources.push(incompleteSource(layout.harness, layout.projects));
    for (const project of projects.names) {
      const projectPath = `${layout.projects}/${project}`;
      if (!isDirectory(projectPath)) continue;
      const memoryPath = `${projectPath}/${layout.memory}`;
      if (!isDirectory(memoryPath)) continue;
      const listed = files.list(memoryPath, MAX_SOURCE_ENTRIES);
      truncated ||= listed.truncated;
      const source = {
        harness: layout.harness,
        path: redactPathSecrets(memoryPath),
        entries: 0,
        bytes: 0,
        secretHits: 0,
        skipped: 0,
        state:
          listed.error === undefined && !listed.truncated
            ? ("complete" as const)
            : ("incomplete" as const),
      };
      let traversalFailed = false;
      for (const name of listed.names) {
        if (!name.endsWith(layout.suffix)) continue;
        const path = `${memoryPath}/${name}`;
        const kind = kindAt(files, path);
        if (kind !== "file") {
          traversalFailed ||= kind === "failed";
          source.skipped += 1;
          continue;
        }
        const size = files.size(path);
        if (size === undefined) {
          source.skipped += 1;
          continue;
        }
        source.bytes += size;
        if (size > MAX_SOURCE_FILE_BYTES) {
          source.skipped += 1;
          continue;
        }
        let bytes: Uint8Array | undefined;
        try {
          bytes = files.read(path, MAX_SOURCE_FILE_BYTES);
        } catch {
          bytes = undefined;
        }
        const text = bytes === undefined ? undefined : decode(bytes);
        if (text === undefined) {
          source.skipped += 1;
          continue;
        }
        source.entries += 1;
        const hits = scanText(path, text, true).length;
        source.secretHits += hits;
        if (hits > 0)
          notices.push({
            code: "MANUAL_STEP",
            harness: layout.harness,
            path: redactPathSecrets(path),
            instruction:
              "Redact or rotate the possible secret in this memory entry manually before importing it.",
          });
      }
      sources.push(
        traversalFailed
          ? { ...source, state: "incomplete", reason: "traversal_failed" }
          : source,
      );
    }
  }
  sources.sort((left, right) => left.path.localeCompare(right.path));
  return {
    kind: "agent-config.migrate-audit",
    dryRun: true,
    sources,
    notices,
    truncated,
  };
}
