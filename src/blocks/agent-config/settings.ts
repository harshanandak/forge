import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import {
  DEFAULT_PARSE_LIMITS,
  parseUntrustedJson,
} from "../../contract/untrusted.ts";
import type { ConfigCodecPort } from "../../ports/config-codec.ts";

export const TOML_BLOCK_START = "# BEGIN forge agent-config";
export const TOML_BLOCK_END = "# END forge agent-config";

export type BlockMatch =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | {
      readonly kind: "found";
      readonly from: number;
      readonly to: number;
      readonly block: string;
    };

export const isPlainObject = (
  value: unknown,
): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function findManagedBlock(
  text: string,
  start: string,
  end: string,
): BlockMatch {
  const from = text.indexOf(start);
  const firstEnd = text.indexOf(end);
  if (from < 0 && firstEnd < 0) return { kind: "absent" };
  if (from < 0 || firstEnd < from) return { kind: "invalid" };
  const afterStart = from + start.length;
  const matchedEnd = text.indexOf(end, afterStart);
  if (
    matchedEnd < 0 ||
    text.indexOf(start, afterStart) >= 0 ||
    text.indexOf(end, matchedEnd + end.length) >= 0
  )
    return { kind: "invalid" };
  const to = matchedEnd + end.length;
  return { kind: "found", from, to, block: `${text.slice(from, to)}\n` };
}

export function spliceManagedBlock(
  existing: string | undefined,
  nextBlock: string,
  found: Extract<BlockMatch, { readonly kind: "found" }> | undefined,
): string {
  const body = nextBlock.trimEnd();
  if (!existing) return `${body}\n`;
  if (found)
    return `${existing.slice(0, found.from)}${body}${existing.slice(found.to)}`;
  return `${existing}${existing.endsWith("\n") ? "\n" : "\n\n"}${body}\n`;
}

const tomlKey = (name: string) =>
  /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);

function tomlScalar(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value))
    return `[${value.map((item) => tomlScalar(item)).join(", ")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${tomlKey(key)} = ${tomlScalar(item)}`);
  return `{ ${entries.join(", ")} }`;
}

export function renderTomlServers(
  servers: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): string {
  const blocks = Object.entries(servers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, entry]) => {
      const lines = Object.entries(entry)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${tomlKey(key)} = ${tomlScalar(value)}`);
      return `[mcp_servers.${tomlKey(name)}]\n${lines.join("\n")}`;
    });
  return `${TOML_BLOCK_START}\n${blocks.join("\n\n")}\n${TOML_BLOCK_END}\n`;
}

export function parseSettingsDoc(
  text: string | undefined,
  isYaml: boolean,
  codec: ConfigCodecPort,
): Record<string, unknown> | undefined {
  if (text === undefined || text.trim() === "") return {};
  if (isYaml) {
    const decoded = codec.decode(text, DEFAULT_PARSE_LIMITS);
    return decoded.ok && isPlainObject(decoded.value)
      ? decoded.value
      : undefined;
  }
  if (!parseUntrustedJson(text).ok) return undefined;
  try {
    const value = parseJsonWithUniqueNames(text);
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function readNestedKey(
  root: Record<string, unknown>,
  key: readonly string[],
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  let cursor: unknown = root;
  for (let i = 0; i < key.length; i++) {
    const part = key[i]!;
    if (!isPlainObject(cursor)) return { ok: false };
    cursor = cursor[part];
    if (cursor === undefined) return { ok: true, value: undefined };
    if (i < key.length - 1 && !isPlainObject(cursor)) return { ok: false };
  }
  return { ok: true, value: cursor };
}

export function writeNestedKey(
  root: Record<string, unknown>,
  key: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const [head, ...rest] = key;
  if (head === undefined) return root;
  if (rest.length === 0) return { ...root, [head]: value };
  const child = root[head];
  return {
    ...root,
    [head]: writeNestedKey(isPlainObject(child) ? child : {}, rest, value),
  };
}

export function formatSettingsDoc(
  doc: Record<string, unknown>,
  text: string | undefined,
  isYaml: boolean,
  key: readonly string[],
  value: unknown,
  codec: ConfigCodecPort,
): string {
  if (!isYaml) return `${JSON.stringify(doc, null, 2)}\n`;
  if (text !== undefined && text.trim() !== "" && codec.edit)
    return codec.edit(text, [{ path: key, value }]).text;
  return codec.encode(doc);
}
