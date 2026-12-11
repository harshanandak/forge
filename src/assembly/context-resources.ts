import { lstatSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { createFolderFiles } from "../blocks/project/index.ts";
import {
  buildOrientPacket,
  formatContextUri,
  formatOrientPacket,
  parseContextFrontmatter,
  parseContextUri,
  scanContextDocs,
  type ContextDocReader,
  type ContextIndex,
} from "../blocks/work/context-docs/index.ts";
import type { ContextResourceProvider } from "../ports/context-resources.ts";

export const CONTEXT_DOCS_ROOT = "docs/context";

const ORIENT_PREFIX = "forge-context://orient/";
const ORIENT_TARGET_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_CONTEXT_DOC_BYTES = 1_048_576;

function foldedPath(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function insideRealRoot(realRoot: string, realTarget: string): boolean {
  const foldedRoot = foldedPath(realRoot);
  const trimmedRoot = foldedRoot.replace(/[/\\]+$/, "");
  const root = trimmedRoot === "" ? foldedRoot : trimmedRoot;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const target = foldedPath(realTarget);
  return target === root || target.startsWith(prefix);
}

export function createContextDocReader(projectRoot: string): ContextDocReader {
  const files = createFolderFiles(projectRoot);
  let realRoot: string | undefined;
  try {
    realRoot = realpathSync(projectRoot);
  } catch {
    realRoot = undefined;
  }
  const insideProjectRoot = (path: string): boolean => {
    if (realRoot === undefined) return false;
    let realTarget: string;
    try {
      realTarget = realpathSync(join(projectRoot, path));
    } catch {
      return false;
    }
    return insideRealRoot(realRoot, realTarget);
  };
  return {
    list: (directory) =>
      insideProjectRoot(directory) ? files.list(directory) : [],
    read: (path) => (insideProjectRoot(path) ? files.read(path) : undefined),
    isDirectory: (path) => insideProjectRoot(path) && files.isDirectory(path),
    isSymlink(path) {
      if (!insideProjectRoot(path)) return true;
      try {
        return lstatSync(join(projectRoot, path)).isSymbolicLink();
      } catch {
        return true;
      }
    },
  };
}

export function createContextResources(
  reader: ContextDocReader,
  root: string = CONTEXT_DOCS_ROOT,
): ContextResourceProvider {
  const scan = () =>
    scanContextDocs(reader, root, { maxFileBytes: MAX_CONTEXT_DOC_BYTES });
  const liveDoc = (path: string) => {
    try {
      if (reader.isSymlink(path)) return undefined;
    } catch {
      return undefined;
    }
    const text = reader.read(path);
    if (text === undefined) return undefined;
    if (new TextEncoder().encode(text).byteLength > MAX_CONTEXT_DOC_BYTES) {
      return undefined;
    }
    const parsed = parseContextFrontmatter(text);
    if (!parsed.ok || parsed.value.classification === "secret-denied") {
      return undefined;
    }
    return { text, parsed: parsed.value };
  };
  const liveDocText = (path: string): string | undefined => liveDoc(path)?.text;
  return {
    list() {
      return Promise.resolve(
        scan()
          .docs.filter(
            (doc) => liveDocText(`${root}/${doc.path}`) !== undefined,
          )
          .map((doc) => ({
            uri: formatContextUri(doc.kind, doc.id),
            name: doc.title,
            mimeType: "text/markdown",
          })),
      );
    },
    read(uri) {
      if (uri.startsWith(ORIENT_PREFIX)) {
        const target = uri.slice(ORIENT_PREFIX.length);
        if (!ORIENT_TARGET_PATTERN.test(target)) {
          return Promise.resolve(undefined);
        }
        const index = scan();
        const liveLinked = (index.byLink.get(target) ?? []).filter((doc) => {
          const live = liveDoc(`${root}/${doc.path}`);
          return (
            live !== undefined &&
            live.parsed.id === doc.id &&
            live.parsed.kind === doc.kind
          );
        });
        const liveIndex: ContextIndex = {
          docs: index.docs,
          byId: index.byId,
          byLink: new Map([[target, liveLinked]]),
          diagnostics: index.diagnostics,
        };
        return Promise.resolve(
          formatOrientPacket(buildOrientPacket(liveIndex, target)),
        );
      }
      const ref = parseContextUri(uri);
      if (ref === undefined) return Promise.resolve(undefined);
      const doc = scan().byId.get(ref.id);
      if (doc === undefined || doc.kind !== ref.kind)
        return Promise.resolve(undefined);
      const live = liveDoc(`${root}/${doc.path}`);
      if (
        live === undefined ||
        live.parsed.id !== ref.id ||
        live.parsed.kind !== ref.kind
      ) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(live.text);
    },
  };
}

export function createProjectContextResources(
  projectRoot: string,
): ContextResourceProvider {
  return createContextResources(createContextDocReader(projectRoot));
}
