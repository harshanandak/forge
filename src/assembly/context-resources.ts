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
        return false;
      }
    },
  };
}

export function createContextResources(
  reader: ContextDocReader,
  root: string = CONTEXT_DOCS_ROOT,
): ContextResourceProvider {
  const scan = () => scanContextDocs(reader, root);
  return {
    async list() {
      return scan().docs.map((doc) => ({
        uri: formatContextUri(doc.kind, doc.id),
        name: doc.title,
        mimeType: "text/markdown",
      }));
    },
    async read(uri) {
      if (uri.startsWith(ORIENT_PREFIX)) {
        const target = uri.slice(ORIENT_PREFIX.length);
        if (
          target === "" ||
          target.includes("/") ||
          target.includes("?") ||
          target.includes("#")
        ) {
          return undefined;
        }
        return formatOrientPacket(buildOrientPacket(scan(), target));
      }
      const ref = parseContextUri(uri);
      if (ref === undefined) return undefined;
      const doc = scan().byId.get(ref.id);
      if (doc === undefined || doc.kind !== ref.kind) return undefined;
      const text = reader.read(`${root}/${doc.path}`);
      if (text === undefined) return undefined;
      if (new TextEncoder().encode(text).byteLength > MAX_CONTEXT_DOC_BYTES) {
        return undefined;
      }
      const parsed = parseContextFrontmatter(text);
      if (
        !parsed.ok ||
        parsed.value.classification === "secret-denied" ||
        parsed.value.id !== ref.id ||
        parsed.value.kind !== ref.kind
      ) {
        return undefined;
      }
      return text;
    },
  };
}

export function createProjectContextResources(
  projectRoot: string,
): ContextResourceProvider {
  return createContextResources(createContextDocReader(projectRoot));
}
