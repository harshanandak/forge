import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { excerptFromBody, parseContextFrontmatter } from "./frontmatter.ts";
import {
  DEFAULT_CONTEXT_EXCERPT_CHARS,
  DEFAULT_MAX_ORIENT_ENTRIES,
  type ContextDiagnostic,
  type ContextDoc,
  type ContextDocKind,
  type ContextIndex,
  type ContextSource,
  type OrientEntry,
  type OrientOptions,
  type OrientPacket,
} from "./types.ts";
import { formatContextUri } from "./uri.ts";

export * from "./frontmatter.ts";
export * from "./types.ts";
export * from "./uri.ts";

export interface BuildContextOptions {
  readonly maxExcerptChars?: number;
}

export interface ScanContextOptions {
  readonly maxDepth?: number;
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxExcerptChars?: number;
}

const DEFAULT_MAX_DEPTH: number = 4;
const DEFAULT_MAX_FILES: number = 5000;
const DEFAULT_MAX_FILE_BYTES: number = 1_048_576;

const KIND_RANK: Readonly<Record<ContextDocKind, number>> = {
  decision: 0,
  runbook: 1,
  spec: 2,
  doc: 3,
  memory: 4,
};

const KIND_GROUPS: readonly (readonly [ContextDocKind, string])[] = [
  ["decision", "Decisions"],
  ["runbook", "Runbooks"],
  ["spec", "Specs"],
  ["doc", "Docs"],
  ["memory", "Memory"],
];

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function buildContextIndex(
  sources: readonly ContextSource[],
  options: BuildContextOptions = {},
): ContextIndex {
  const maxExcerptChars =
    options.maxExcerptChars ?? DEFAULT_CONTEXT_EXCERPT_CHARS;
  const sorted = [...sources].sort((a, b) => compareStrings(a.path, b.path));
  const byId = new Map<string, ContextDoc>();
  const docs: ContextDoc[] = [];
  const diagnostics: ContextDiagnostic[] = [];
  for (const source of sorted) {
    const parsed = parseContextFrontmatter(source.text);
    if (!parsed.ok) {
      diagnostics.push({
        path: source.path,
        code: parsed.code,
        message: parsed.message,
      });
      continue;
    }
    const value = parsed.value;
    if (value.classification === "secret-denied") {
      diagnostics.push({
        path: source.path,
        code: "secret-denied",
        message: `doc "${value.id}" is secret-denied and excluded from the index`,
      });
      continue;
    }
    const existing = byId.get(value.id);
    if (existing !== undefined) {
      diagnostics.push({
        path: source.path,
        code: "duplicate-id",
        message: `duplicate doc id "${value.id}"; kept ${existing.path}, skipped ${source.path}`,
      });
      continue;
    }
    const doc: ContextDoc = {
      id: value.id,
      kind: value.kind,
      title: value.title,
      status: value.status,
      classification: value.classification,
      links: value.links,
      updated: value.updated,
      path: source.path,
      excerpt: excerptFromBody(value.body, maxExcerptChars),
    };
    byId.set(doc.id, doc);
    docs.push(doc);
  }
  docs.sort(
    (a, b) => compareStrings(a.id, b.id) || compareStrings(a.path, b.path),
  );
  const byLink = new Map<string, ContextDoc[]>();
  for (const doc of docs) {
    for (const link of doc.links) {
      const bucket = byLink.get(link);
      if (bucket === undefined) byLink.set(link, [doc]);
      else bucket.push(doc);
    }
  }
  return { docs, byId, byLink, diagnostics };
}

export function scanContextDocs(
  root: string,
  options: ScanContextOptions = {},
): ContextIndex {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const sources: ContextSource[] = [];
  const scanDiagnostics: ContextDiagnostic[] = [];
  let limitNoted = false;
  const walk = (directory: string, relative: string, depth: number): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      scanDiagnostics.push({
        path: relative === "" ? root : relative,
        code: "unreadable",
        message: `cannot list directory ${relative === "" ? root : relative}: ${errorText(error)}`,
      });
      return;
    }
    const ordered = [...entries].sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of ordered) {
      const entryPath =
        relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          walk(join(directory, entry.name), entryPath, depth + 1);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.toLowerCase().endsWith(".md")) continue;
      if (sources.length >= maxFiles) {
        if (!limitNoted) {
          limitNoted = true;
          scanDiagnostics.push({
            path: root,
            code: "scan-limit",
            message: `scan stopped after ${maxFiles} files`,
          });
        }
        continue;
      }
      const absolute = join(directory, entry.name);
      try {
        if (statSync(absolute).size > maxFileBytes) {
          scanDiagnostics.push({
            path: entryPath,
            code: "too-large",
            message: `file exceeds ${maxFileBytes} bytes and is skipped`,
          });
          continue;
        }
        sources.push({ path: entryPath, text: readFileSync(absolute, "utf8") });
      } catch (error) {
        scanDiagnostics.push({
          path: entryPath,
          code: "unreadable",
          message: `cannot read file: ${errorText(error)}`,
        });
      }
    }
  };
  walk(root, "", 0);
  const index =
    options.maxExcerptChars === undefined
      ? buildContextIndex(sources)
      : buildContextIndex(sources, {
          maxExcerptChars: options.maxExcerptChars,
        });
  if (scanDiagnostics.length === 0) return index;
  return {
    docs: index.docs,
    byId: index.byId,
    byLink: index.byLink,
    diagnostics: [...scanDiagnostics, ...index.diagnostics],
  };
}

export function buildOrientPacket(
  index: ContextIndex,
  issue: string,
  options: OrientOptions = {},
): OrientPacket {
  const maxEntries = Math.max(
    0,
    Math.floor(options.maxEntries ?? DEFAULT_MAX_ORIENT_ENTRIES),
  );
  const linked = [...(index.byLink.get(issue) ?? [])];
  linked.sort(
    (a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      compareStrings(a.id, b.id) ||
      compareStrings(a.path, b.path),
  );
  const sliced = linked.slice(0, maxEntries);
  const entries: OrientEntry[] = sliced.map((doc) => ({
    uri: formatContextUri(doc.kind, doc.id),
    id: doc.id,
    kind: doc.kind,
    title: doc.title,
    status: doc.status,
    classification: doc.classification,
    updated: doc.updated,
    path: doc.path,
    excerpt: doc.excerpt,
  }));
  return { issue, entries, truncated: linked.length > sliced.length };
}

export function formatOrientPacket(packet: OrientPacket): string {
  const lines: string[] = [`# Orient packet for ${packet.issue}`, ""];
  if (packet.entries.length === 0) {
    lines.push("No linked context docs are indexed for this item.", "");
  }
  for (const [kind, heading] of KIND_GROUPS) {
    const group = packet.entries.filter((entry) => entry.kind === kind);
    if (group.length === 0) continue;
    lines.push(`## ${heading}`, "");
    for (const entry of group) {
      const detail = entry.excerpt === "" ? "" : `: ${entry.excerpt}`;
      lines.push(
        `- [${entry.title}](${entry.uri}) — ${entry.status}, updated ${entry.updated}${detail}`,
      );
    }
    lines.push("");
  }
  if (packet.truncated) {
    lines.push(`_Truncated to ${packet.entries.length} entries._`, "");
  }
  return lines.join("\n");
}
