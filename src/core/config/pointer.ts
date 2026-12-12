// JSON Pointer (RFC 6901) helpers over plain JSON trees, plus the short dotted form people type:
// `check.commands.test` addresses `/blocks/check/config/commands/test`. A dotted key segment needs
// the pointer form, so dots in real keys are never split.
import { createHash } from "node:crypto";

export type JsonObject = { [key: string]: unknown };

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parsePointer(pointer: string): string[] | undefined {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) return undefined;
  const segments: string[] = [];
  for (const raw of pointer.slice(1).split("/")) {
    if (/~(?![01])/.test(raw)) return undefined;
    segments.push(raw.replaceAll("~1", "/").replaceAll("~0", "~"));
  }
  return segments;
}

export function formatPointer(segments: readonly string[]): string {
  return segments
    .map((s) => `/${s.replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");
}

/** A pointer, or `<instance>.<key>...` meaning that instance's config. */
export function toPointer(path: string): string[] | undefined {
  if (path.startsWith("/")) return parsePointer(path);
  const parts = path.split(".");
  if (parts.length < 2 || parts.some((p) => p === "")) return undefined;
  const [instance, ...keys] = parts as [string, ...string[]];
  return ["blocks", instance, "config", ...keys];
}

export function getIn(root: unknown, segments: readonly string[]): unknown {
  let node = root;
  for (const segment of segments) {
    if (!isObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

export function hasIn(root: unknown, segments: readonly string[]): boolean {
  let node = root;
  for (const segment of segments) {
    if (!isObject(node) || !Object.hasOwn(node, segment)) return false;
    node = node[segment];
  }
  return true;
}

/** Set a value, creating objects on the way; a non-object on the way is replaced. */
export function setIn(
  root: JsonObject,
  segments: readonly string[],
  value: unknown,
): void {
  let node = root;
  for (const segment of segments.slice(0, -1)) {
    const next = node[segment];
    if (isObject(next)) {
      node = next;
    } else {
      const created: JsonObject = {};
      defineKey(node, segment, created);
      node = created;
    }
  }
  const leaf = segments.at(-1);
  if (leaf !== undefined) defineKey(node, leaf, value);
}

function defineKey(node: JsonObject, key: string, value: unknown): void {
  Object.defineProperty(node, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Remove a key and prune objects the removal left empty, up to (not including) `keepDepth`. */
export function removeIn(
  root: JsonObject,
  segments: readonly string[],
  keepDepth = 0,
): boolean {
  const chain: JsonObject[] = [root];
  let node = root;
  for (const segment of segments.slice(0, -1)) {
    const next = node[segment];
    if (!isObject(next)) return false;
    node = next;
    chain.push(node);
  }
  const leaf = segments.at(-1);
  if (leaf === undefined || !Object.hasOwn(node, leaf)) return false;
  delete node[leaf];
  for (let depth = chain.length - 1; depth > keepDepth; depth -= 1) {
    const child = chain[depth];
    const parent = chain[depth - 1];
    const key = segments[depth - 1];
    if (child === undefined || parent === undefined || key === undefined) break;
    if (Object.keys(child).length > 0) break;
    delete parent[key];
  }
  return true;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Leaves of a JSON tree: scalars, arrays and empty objects, each with its pointer segments.
 * `atomic(segments)` marks objects to keep whole.
 */
export function leaves(
  root: unknown,
  atomic: (segments: readonly string[]) => boolean = () => false,
  prefix: readonly string[] = [],
): Array<{ segments: string[]; value: unknown }> {
  const branch =
    isObject(root) && Object.keys(root).length > 0 && !atomic(prefix);
  if (!branch) {
    const emptyRoot = prefix.length === 0 && isObject(root);
    return emptyRoot ? [] : [{ segments: [...prefix], value: root }];
  }
  const found: Array<{ segments: string[]; value: unknown }> = [];
  for (const [key, child] of Object.entries(root)) {
    found.push(...leaves(child, atomic, [...prefix, key]));
  }
  return found;
}

function writeCanonicalJson(
  value: unknown,
  write: (piece: string) => void,
): void {
  if (Array.isArray(value)) {
    write("[");
    for (const [index, child] of value.entries()) {
      if (index > 0) write(",");
      writeCanonicalJson(child, write);
    }
    write("]");
    return;
  }
  if (isObject(value)) {
    write("{");
    const keys = Object.keys(value).sort();
    for (const [index, key] of keys.entries()) {
      if (index > 0) write(",");
      write(JSON.stringify(key));
      write(":");
      writeCanonicalJson(value[key], write);
    }
    write("}");
    return;
  }
  write(JSON.stringify(value) ?? "null");
}

/** JSON with object keys sorted, so equal values have equal text. */
export function canonicalJson(value: unknown): string {
  const pieces: string[] = [];
  writeCanonicalJson(value, (piece) => pieces.push(piece));
  return pieces.join("");
}

export function matchesCanonicalJson(value: unknown, text: string): boolean {
  let at = 0;
  let matches = true;
  writeCanonicalJson(value, (piece) => {
    if (!matches) return;
    if (!text.startsWith(piece, at)) matches = false;
    else at += piece.length;
  });
  return matches && at === text.length;
}

export function digestBytes(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function canonicalJsonBytes(value: unknown): number {
  let bytes = 0;
  writeCanonicalJson(value, (piece) => {
    bytes += Buffer.byteLength(piece);
  });
  return bytes;
}

export function canonicalJsonStats(value: unknown): {
  bytes: number;
  digest: string;
} {
  const hash = createHash("sha256");
  let bytes = 0;
  writeCanonicalJson(value, (piece) => {
    bytes += Buffer.byteLength(piece);
    hash.update(piece);
  });
  return { bytes, digest: `sha256:${hash.digest("hex")}` };
}

export function digestValues(values: Iterable<unknown>): string {
  const hash = createHash("sha256");
  hash.update("[");
  let index = 0;
  for (const value of values) {
    if (index > 0) hash.update(",");
    writeCanonicalJson(value, (piece) => hash.update(piece));
    index += 1;
  }
  hash.update("]");
  return `sha256:${hash.digest("hex")}`;
}

export function digestValue(value: unknown): string {
  const hash = createHash("sha256");
  writeCanonicalJson(value, (piece) => hash.update(piece));
  return `sha256:${hash.digest("hex")}`;
}

export function isPrefix(
  prefix: readonly string[],
  segments: readonly string[],
): boolean {
  return (
    prefix.length <= segments.length &&
    prefix.every((s, i) => segments[i] === s)
  );
}
