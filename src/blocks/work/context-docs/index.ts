import { excerptFromBody, parseContextFrontmatter } from "./frontmatter.ts";
import {
  DEFAULT_CONTEXT_EXCERPT_CHARS,
  DEFAULT_MAX_ORIENT_ENTRIES,
  type ContextDiagnostic,
  type ContextDoc,
  type ContextDocKind,
  type ContextDocReader,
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

function boundedOption(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

function stripLineBreaks(text: string): string {
  return text.replace(/\r\n|\r|\n/g, " ");
}

function escapeMarkdownLinkText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\r\n|\r|\n/g, " ");
}

export function buildContextIndex(
  sources: readonly ContextSource[],
  options: BuildContextOptions = {},
): ContextIndex {
  return indexSorted(
    [...sources].sort((a, b) => compareStrings(a.path, b.path)),
    options,
  );
}

function indexSorted(
  sorted: Iterable<ContextSource>,
  options: BuildContextOptions,
): ContextIndex {
  const maxExcerptChars =
    options.maxExcerptChars ?? DEFAULT_CONTEXT_EXCERPT_CHARS;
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
  reader: ContextDocReader,
  root: string,
  options: ScanContextOptions = {},
): ContextIndex {
  const maxDepth = boundedOption(options.maxDepth, DEFAULT_MAX_DEPTH);
  const maxFiles = boundedOption(options.maxFiles, DEFAULT_MAX_FILES);
  const maxFileBytes = boundedOption(
    options.maxFileBytes,
    DEFAULT_MAX_FILE_BYTES,
  );
  const paths: string[] = [];
  const scanDiagnostics: ContextDiagnostic[] = [];
  const base = /^(?:[A-Za-z]:)?\/+$/.test(root)
    ? root.replace(/\/+$/, "/")
    : root.replace(/\/+$/, "") || ".";
  const prefix = base.endsWith("/") ? base : base + "/";
  const encoder = new TextEncoder();
  let limitNoted = false;
  let visitedEntries = 0;
  let traversalStopped = false;
  const noteScanLimit = (): void => {
    traversalStopped = true;
    if (limitNoted) return;
    limitNoted = true;
    scanDiagnostics.push({
      path: base,
      code: "scan-limit",
      message: `scan stopped after ${maxFiles} files`,
    });
  };
  const walk = (directory: string, depth: number): void => {
    if (traversalStopped) return;
    let names: readonly string[];
    try {
      names = reader.list(directory);
    } catch (error) {
      scanDiagnostics.push({
        path: directory,
        code: "unreadable",
        message: `cannot list directory ${directory}: ${errorText(error)}`,
      });
      return;
    }
    const ordered = names
      .slice(0, maxFiles - visitedEntries + 1)
      .sort(compareStrings);
    for (const name of ordered) {
      if (traversalStopped) return;
      if (visitedEntries >= maxFiles) {
        noteScanLimit();
        return;
      }
      visitedEntries += 1;
      const child = directory === base ? prefix + name : directory + "/" + name;
      const path = child.slice(prefix.length);
      let symlinked: boolean;
      try {
        symlinked = reader.isSymlink(child);
      } catch (error) {
        scanDiagnostics.push({
          path,
          code: "unreadable",
          message: `cannot inspect entry ${child}: ${errorText(error)}`,
        });
        continue;
      }
      if (symlinked) {
        scanDiagnostics.push({
          path,
          code: "unreadable",
          message: `symlinked entry is not followed: ${child}`,
        });
        continue;
      }
      let directoryEntry: boolean;
      try {
        directoryEntry = reader.isDirectory(child);
      } catch (error) {
        scanDiagnostics.push({
          path,
          code: "unreadable",
          message: `cannot inspect entry ${child}: ${errorText(error)}`,
        });
        continue;
      }
      if (directoryEntry) {
        if (depth < maxDepth) {
          if (visitedEntries >= maxFiles) noteScanLimit();
          else walk(child, depth + 1);
        }
        continue;
      }
      if (!name.toLowerCase().endsWith(".md")) continue;
      paths.push(path);
    }
  };
  walk(base, 0);
  function* sources(): Generator<ContextSource> {
    for (const path of paths.sort(compareStrings)) {
      let text: string | undefined;
      try {
        text = reader.read(prefix + path, maxFileBytes);
      } catch (error) {
        scanDiagnostics.push({
          path,
          code: "unreadable",
          message: `cannot read file: ${errorText(error)}`,
        });
        continue;
      }
      if (text === undefined) {
        scanDiagnostics.push({
          path,
          code: "unreadable",
          message:
            "cannot read file (missing, unreadable, binary or over the reader cap)",
        });
        continue;
      }
      if (
        text.length > maxFileBytes ||
        encoder.encode(text).length > maxFileBytes
      ) {
        scanDiagnostics.push({
          path,
          code: "too-large",
          message: `file exceeds ${maxFileBytes} bytes and is skipped`,
        });
        continue;
      }
      yield { path, text };
    }
  }
  const index = indexSorted(sources(), options);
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
  const maxEntries = boundedOption(
    options.maxEntries,
    DEFAULT_MAX_ORIENT_ENTRIES,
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
  return {
    issue: stripLineBreaks(issue),
    entries,
    truncated: linked.length > sliced.length,
  };
}

export function formatOrientPacket(packet: OrientPacket): string {
  const lines: string[] = [
    `# Orient packet for ${stripLineBreaks(packet.issue)}`,
    "",
  ];
  if (packet.entries.length === 0 && !packet.truncated) {
    lines.push("No linked context docs are indexed for this item.", "");
  }
  for (const [kind, heading] of KIND_GROUPS) {
    const group = packet.entries.filter((entry) => entry.kind === kind);
    if (group.length === 0) continue;
    lines.push(`## ${heading}`, "");
    for (const entry of group) {
      const detail = entry.excerpt === "" ? "" : `: ${entry.excerpt}`;
      lines.push(
        `- [${escapeMarkdownLinkText(entry.title)}](${entry.uri}) — ${entry.status}, updated ${entry.updated}${detail}`,
      );
    }
    lines.push("");
  }
  if (packet.truncated) {
    lines.push(`_Truncated to ${packet.entries.length} entries._`, "");
  }
  return lines.join("\n");
}
