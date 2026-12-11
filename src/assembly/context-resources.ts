import { lstatSync } from "node:fs";
import { join } from "node:path";
import { createFolderFiles } from "../blocks/project/index.ts";
import {
  buildOrientPacket,
  formatContextUri,
  formatOrientPacket,
  parseContextFrontmatter,
  parseContextUri,
  scanContextDocs,
  type ContextDocReader,
} from "../blocks/work/context-docs/index.ts";
import type { ContextResourceProvider } from "../ports/context-resources.ts";

export const CONTEXT_DOCS_ROOT = "docs/context";

const ORIENT_PREFIX = "forge-context://orient/";
const ORIENT_TARGET_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_CONTEXT_DOC_BYTES = 1_048_576;

export function createContextDocReader(projectRoot: string): ContextDocReader {
  const files = createFolderFiles(projectRoot);
  return {
    list: (directory) => files.list(directory),
    read: (path) => files.read(path),
    isDirectory: (path) => files.isDirectory(path),
    isSymlink(path) {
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
  const liveDocText = (path: string): string | undefined => {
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
    return text;
  };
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
        return Promise.resolve(
          formatOrientPacket(buildOrientPacket(scan(), target)),
        );
      }
      const ref = parseContextUri(uri);
      if (ref === undefined) return Promise.resolve(undefined);
      const doc = scan().byId.get(ref.id);
      if (doc === undefined || doc.kind !== ref.kind)
        return Promise.resolve(undefined);
      const text = liveDocText(`${root}/${doc.path}`);
      if (text === undefined) return Promise.resolve(undefined);
      const parsed = parseContextFrontmatter(text);
      if (
        !parsed.ok ||
        parsed.value.classification === "secret-denied" ||
        parsed.value.id !== ref.id ||
        parsed.value.kind !== ref.kind
      ) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve(text);
    },
  };
}

export function createProjectContextResources(
  projectRoot: string,
): ContextResourceProvider {
  return createContextResources(createContextDocReader(projectRoot));
}
