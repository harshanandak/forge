export const CONTEXT_DOC_KINDS: readonly [
  "doc",
  "decision",
  "spec",
  "runbook",
  "memory",
] = ["doc", "decision", "spec", "runbook", "memory"];

export type ContextDocKind = (typeof CONTEXT_DOC_KINDS)[number];

export const CONTEXT_CLASSIFICATIONS: readonly [
  "public",
  "team",
  "internal",
  "secret-denied",
] = ["public", "team", "internal", "secret-denied"];

export type ContextClassification = (typeof CONTEXT_CLASSIFICATIONS)[number];

export const CONTEXT_ID_PATTERN: RegExp = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const DEFAULT_CONTEXT_EXCERPT_CHARS: number = 280;

export const DEFAULT_MAX_ORIENT_ENTRIES: number = 20;

export interface ContextDoc {
  readonly id: string;
  readonly kind: ContextDocKind;
  readonly title: string;
  readonly status: string;
  readonly classification: ContextClassification;
  readonly links: readonly string[];
  readonly updated: string;
  readonly path: string;
  readonly excerpt: string;
}

export interface ContextDiagnostic {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface ContextSource {
  readonly path: string;
  readonly text: string;
}

export interface ContextDocReader {
  list(directory: string): readonly string[];
  read(path: string, maxBytes?: number): string | undefined;
  isDirectory(path: string): boolean;
  isSymlink(path: string): boolean;
}

export interface ContextIndex {
  readonly docs: readonly ContextDoc[];
  readonly byId: ReadonlyMap<string, ContextDoc>;
  readonly byLink: ReadonlyMap<string, readonly ContextDoc[]>;
  readonly diagnostics: readonly ContextDiagnostic[];
}

export interface OrientOptions {
  readonly maxEntries?: number;
}

export interface OrientEntry {
  readonly uri: string;
  readonly id: string;
  readonly kind: ContextDocKind;
  readonly title: string;
  readonly status: string;
  readonly classification: ContextClassification;
  readonly updated: string;
  readonly path: string;
  readonly excerpt: string;
}

export interface OrientPacket {
  readonly issue: string;
  readonly entries: readonly OrientEntry[];
  readonly truncated: boolean;
}
