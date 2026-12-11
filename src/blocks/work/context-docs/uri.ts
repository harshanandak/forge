import {
  CONTEXT_DOC_KINDS,
  CONTEXT_ID_PATTERN,
  type ContextDocKind,
} from "./types.ts";

export interface ContextUriRef {
  readonly kind: ContextDocKind;
  readonly id: string;
}

const URI_PREFIX = "forge-context://";

export function formatContextUri(kind: ContextDocKind, id: string): string {
  if (!(CONTEXT_DOC_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`invalid context doc kind: ${kind}`);
  }
  if (!CONTEXT_ID_PATTERN.test(id)) {
    throw new Error(`invalid context doc id: ${id}`);
  }
  return `${URI_PREFIX}${kind}/${id}`;
}

export function parseContextUri(uri: string): ContextUriRef | undefined {
  if (!uri.startsWith(URI_PREFIX)) return undefined;
  if (uri.includes("?") || uri.includes("#")) return undefined;
  const rest = uri.slice(URI_PREFIX.length);
  const parts = rest.split("/");
  if (parts.length !== 2) return undefined;
  const kind = parts[0] ?? "";
  const id = parts[1] ?? "";
  if (!(CONTEXT_DOC_KINDS as readonly string[]).includes(kind)) {
    return undefined;
  }
  if (!CONTEXT_ID_PATTERN.test(id)) return undefined;
  return { kind: kind as ContextDocKind, id };
}
