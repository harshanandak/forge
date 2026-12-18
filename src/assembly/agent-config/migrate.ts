import { lstatSync, opendirSync } from "node:fs";
import {
  entryKind,
  nodeConfigFiles,
  resolveIn,
} from "../../adapters/fs/index.ts";
import { scanText } from "../../blocks/agent-config/secrets.ts";

const MAX_SCAN_DEPTH = 5;
const MAX_PROJECTS = 128;
const MAX_SOURCE_ENTRIES = 128;
const MAX_SOURCE_FILE_BYTES = 65_536;

const MEMORY_LAYOUTS = [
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

function kindAt(home: string, path: string) {
  if (path.split("/").length > MAX_SCAN_DEPTH) return "missing" as const;
  try {
    return entryKind(home, path, true);
  } catch {
    return "missing" as const;
  }
}

function fileSize(home: string, path: string): number | undefined {
  try {
    return lstatSync(resolveIn(home, path, "refuse-all")).size;
  } catch {
    return undefined;
  }
}

function listBounded(
  home: string,
  path: string,
  limit: number,
): { readonly names: readonly string[]; readonly truncated: boolean } {
  try {
    const opened = opendirSync(resolveIn(home, path, "refuse-all"));
    const names: string[] = [];
    let truncated = false;
    try {
      for (;;) {
        const item = opened.readSync();
        if (item === null) break;
        if (names.length === limit) {
          truncated = true;
          break;
        }
        names.push(item.name);
      }
    } finally {
      opened.closeSync();
    }
    return { names: names.sort(), truncated };
  } catch {
    return { names: [], truncated: false };
  }
}

function decode(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function auditHarnessMemory(
  home: string,
  harnesses?: readonly string[],
): MigrateAudit {
  const selected = new Set(
    harnesses ?? MEMORY_LAYOUTS.map(({ harness }) => harness),
  );
  const files = nodeConfigFiles(home, { strict: true });
  const sources: MigrateSourceAudit[] = [];
  const notices: MigrateAudit["notices"][number][] = [];
  let truncated = false;

  for (const layout of MEMORY_LAYOUTS) {
    if (!selected.has(layout.harness)) continue;
    if (kindAt(home, layout.projects) !== "directory") continue;
    const projects = listBounded(home, layout.projects, MAX_PROJECTS);
    truncated ||= projects.truncated;
    for (const project of projects.names) {
      const projectPath = `${layout.projects}/${project}`;
      if (kindAt(home, projectPath) !== "directory") continue;
      const memoryPath = `${projectPath}/${layout.memory}`;
      if (kindAt(home, memoryPath) !== "directory") continue;
      const listed = listBounded(home, memoryPath, MAX_SOURCE_ENTRIES);
      truncated ||= listed.truncated;
      const source = {
        harness: layout.harness,
        path: memoryPath,
        entries: 0,
        bytes: 0,
        secretHits: 0,
        skipped: 0,
      };
      for (const name of listed.names) {
        if (!name.endsWith(layout.suffix)) continue;
        const path = `${memoryPath}/${name}`;
        if (kindAt(home, path) !== "file") {
          source.skipped += 1;
          continue;
        }
        const size = fileSize(home, path);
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
            path,
            instruction:
              "Redact or rotate the possible secret in this memory entry manually before importing it.",
          });
      }
      sources.push(source);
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
