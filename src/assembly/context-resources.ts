import { sep } from "node:path";
import {
  nodeProjectFileNoFollow,
  nodeProjectPathProbe,
} from "../adapters/fs/project-files.ts";
import {
  requireProject,
  requireWorkReads,
  type ContextDocReader,
  type ContextFrontmatter,
  type ContextIndex,
  type OrientPacket,
} from "../registration.ts";
import type { ContextResourceProvider } from "../ports/context-resources.ts";
import { spellingsOf } from "./issue-ids.ts";

export const CONTEXT_DOCS_ROOT = "docs/context";

export type IssueSpelling = (spelling: string) => Promise<string | undefined>;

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

export function createContextDocReader(
  projectRoot: string,
  options: { beforeOpen?: () => void } = {},
): ContextDocReader {
  const files = requireProject().createFolderFiles(projectRoot);
  const probe = nodeProjectPathProbe(projectRoot);
  const realRoot = probe.realRoot();
  const insideProjectRoot = (path: string): boolean => {
    if (realRoot === undefined) return false;
    const realTarget = probe.realPath(path);
    return realTarget !== undefined && insideRealRoot(realRoot, realTarget);
  };
  return {
    list: (directory) =>
      insideProjectRoot(directory) ? files.list(directory) : [],
    read: (path) => {
      if (!insideProjectRoot(path)) return undefined;
      const bytes = nodeProjectFileNoFollow(
        projectRoot,
        path,
        MAX_CONTEXT_DOC_BYTES,
        options,
      );
      if (bytes === undefined) return undefined;
      if (bytes.subarray(0, 8000).includes(0)) return undefined;
      return Buffer.from(bytes)
        .toString("utf8")
        .replace(/^\uFEFF/, "");
    },
    isDirectory: (path) => insideProjectRoot(path) && files.isDirectory(path),
    isSymlink: (path) =>
      !insideProjectRoot(path) || probe.isSymlink(path) !== false,
  };
}

export function liveContextDoc(
  reader: ContextDocReader,
  path: string,
): { readonly text: string; readonly parsed: ContextFrontmatter } | undefined {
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
  const parsed = requireWorkReads().context.parseContextFrontmatter(text);
  if (!parsed.ok || parsed.value.classification === "secret-denied") {
    return undefined;
  }
  return { text, parsed: parsed.value };
}

function liveOrientPacket(
  reader: ContextDocReader,
  root: string,
  target: string,
  accepted: readonly string[] = [target],
): OrientPacket {
  const index = requireWorkReads().context.scanContextDocs(reader, root, {
    maxFileBytes: MAX_CONTEXT_DOC_BYTES,
  });
  const liveLinked = new Map<string, (typeof index.docs)[number]>();
  for (const issue of new Set([target, ...accepted])) {
    for (const doc of index.byLink.get(issue) ?? []) {
      if (liveLinked.has(doc.id)) continue;
      const live = liveContextDoc(reader, `${root}/${doc.path}`);
      if (
        live !== undefined &&
        live.parsed.id === doc.id &&
        live.parsed.kind === doc.kind
      )
        liveLinked.set(doc.id, doc);
    }
  }
  const liveIndex: ContextIndex = {
    docs: index.docs,
    byId: index.byId,
    byLink: new Map([[target, [...liveLinked.values()]]]),
    diagnostics: index.diagnostics,
  };
  return requireWorkReads().context.buildOrientPacket(liveIndex, target);
}

export function buildProjectOrientPacket(
  projectRoot: string,
  target: string,
  accepted?: readonly string[],
): OrientPacket {
  return liveOrientPacket(
    createContextDocReader(projectRoot),
    CONTEXT_DOCS_ROOT,
    target,
    accepted ?? [target],
  );
}

async function acceptedSpellings(
  target: string,
  candidates: Iterable<string>,
  issueId: IssueSpelling,
): Promise<readonly string[]> {
  const current = await issueId(target).catch(() => undefined);
  const known =
    current === undefined || current === target ? [target] : [target, current];
  return (await spellingsOf(known, candidates, issueId)).ids;
}

export function createContextResources(
  reader: ContextDocReader,
  root: string = CONTEXT_DOCS_ROOT,
  issueId?: IssueSpelling,
): ContextResourceProvider {
  const scan = () =>
    requireWorkReads().context.scanContextDocs(reader, root, {
      maxFileBytes: MAX_CONTEXT_DOC_BYTES,
    });
  const liveDoc = (path: string) => liveContextDoc(reader, path);
  return {
    list() {
      const entries: { uri: string; name: string; mimeType: string }[] = [];
      for (const doc of scan().docs) {
        const live = liveDoc(`${root}/${doc.path}`);
        if (live === undefined) continue;
        if (live.parsed.id !== doc.id || live.parsed.kind !== doc.kind) {
          continue;
        }
        entries.push({
          uri: requireWorkReads().context.formatContextUri(
            live.parsed.kind,
            live.parsed.id,
          ),
          name: live.parsed.title,
          mimeType: "text/markdown",
        });
      }
      return Promise.resolve(entries);
    },
    read(uri) {
      if (uri.startsWith(ORIENT_PREFIX)) {
        const target = uri.slice(ORIENT_PREFIX.length);
        if (!ORIENT_TARGET_PATTERN.test(target)) {
          return Promise.resolve(undefined);
        }
        const accepted =
          issueId === undefined
            ? Promise.resolve([target])
            : acceptedSpellings(target, scan().byLink.keys(), issueId);
        return accepted.then((spellings) =>
          requireWorkReads().context.formatOrientPacket(
            liveOrientPacket(reader, root, target, spellings),
          ),
        );
      }
      const ref = requireWorkReads().context.parseContextUri(uri);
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
  issueId?: IssueSpelling,
): ContextResourceProvider {
  return createContextResources(
    createContextDocReader(projectRoot),
    CONTEXT_DOCS_ROOT,
    issueId,
  );
}
