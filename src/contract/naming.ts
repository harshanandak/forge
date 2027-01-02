// The one naming convention. Segments are kebab-case and keys lowerCamel; the separator names the
// surface: `.` in a Forge name, `_` on MCP, a space on the CLI, `/` after the publisher, `:` before
// an event's local name, `@` before a version, `#` before the verb in a permission key. Segments
// never contain `.` or `_`, so every mapping is bijective.
import type { BlockSource, ForgeError } from "../generated/types.ts";
import {
  validateBlockId,
  validateMcpToolName,
  validateNoun,
  validateOperationName,
  validatePropertyName,
  validatePublisher,
  validateVerb,
} from "../generated/validators.ts";

export const PACKAGE_NAME: string =
  "^(?:@[A-Za-z0-9][A-Za-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*$";

/** Nouns core owns. */
export const CORE_NOUNS: readonly string[] = [
  "block",
  "catalog",
  "config",
  "doctor",
  "host",
  "laws",
  "project",
  "skills",
  "state",
  "store",
  "template",
];

/** Nouns the generated surfaces reserve for themselves. */
export const SURFACE_NOUNS: readonly string[] = [
  "completion",
  "forge",
  "help",
  "hook",
  "mcp",
  "version",
  "x",
];

/** The catalog tools MCP always lists, whatever the budget. */
export const CATALOG_TOOL_NAMES: readonly string[] = [
  "catalog_list",
  "catalog_describe",
  "catalog_search",
  "catalog_call",
];

/** Global CLI flags no operation property may map to. */
export const RESERVED_FLAGS: readonly string[] = [
  "text",
  "json",
  "hook",
  "mcp",
  "dry-run",
  "format",
  "help",
  "input",
  "project",
  "quiet",
  "request-id",
  "version",
];

export interface ParsedOperation {
  readonly noun: string;
  readonly verb: string;
}

const PARSED_NAME_LIMIT = 4096;
const parsedNames = new Map<string, ParsedOperation | undefined>();

export function parseOperationName(op: string): ParsedOperation | undefined {
  if (parsedNames.has(op)) return parsedNames.get(op);
  let parsed: ParsedOperation | undefined;
  if (validateOperationName(op).ok) {
    const [noun = "", verb = ""] = op.split(".");
    parsed = Object.freeze({ noun, verb });
  }
  if (parsedNames.size < PARSED_NAME_LIMIT) parsedNames.set(op, parsed);
  return parsed;
}

export interface ParsedBlockId {
  readonly publisher: string;
  readonly name: string;
}

export function parseBlockId(id: string): ParsedBlockId | undefined {
  if (!validateBlockId(id).ok) return undefined;
  const slash = id.indexOf("/");
  return { publisher: id.slice(0, slash), name: id.slice(slash + 1) };
}

function skipsNounRules(publisher: string): boolean {
  const labels = publisher.split(".");
  return labels[0] === "forge" || labels[1] === "forge";
}

export function isReservedPublisher(publisher: string): boolean {
  return skipsNounRules(publisher) || publisher.endsWith(".forge");
}

export interface OfficialBlock {
  readonly id: string;
  readonly package: string;
  readonly version: string;
  readonly digest: string;
}

export const isOfficialBlockId = (id: string): boolean =>
  id.startsWith("forge/") && validateBlockId(id).ok;

function officialMismatch(
  blockId: string,
  pkg: string,
  digest: string,
  official: readonly OfficialBlock[],
): readonly string[] {
  let best: readonly string[] = ["block id", "package name", "digest"];
  for (const e of official) {
    const missing = [
      ...(e.id !== blockId ? ["block id"] : []),
      ...(e.package !== pkg ? ["package name"] : []),
      ...(e.digest !== digest ? ["digest"] : []),
    ];
    if (missing.length < best.length) best = missing;
  }
  return best;
}

export function reservedPublisherRefusal(
  blockId: string,
  source: BlockSource,
  official?: {
    readonly digest: string;
    readonly list: readonly OfficialBlock[];
  },
): ForgeError | undefined {
  if (
    !isReservedPublisher(blockId.split("/")[0]!) ||
    ("builtin" in source && source.builtin === blockId)
  )
    return undefined;
  let mismatch = "";
  if (
    official !== undefined &&
    "package" in source &&
    isOfficialBlockId(blockId)
  ) {
    const missing = officialMismatch(
      blockId,
      source.package,
      official.digest,
      official.list,
    );
    if (missing.length === 0) return undefined;
    mismatch = `; official package mismatch: ${missing.join(", ")}`;
  }
  return {
    code: "NAME_RESERVED",
    message: `the block id "${blockId}" uses a publisher reserved for Forge's shipped blocks; choose your own publisher${mismatch}`,
    retry: "never",
    repair:
      "change the publisher in the block's id, or use the shipped block as a builtin source",
  };
}

const MCP_NAME_LIMIT = 4096;
const mcpNames = new Map<string, string | undefined>();
const operationsFromMcpNames = new Map<string, string | undefined>();
const mcpNameKey = (name: string, prefix: string | undefined) =>
  `${name.length}:${name}${prefix === undefined ? "" : `\0${prefix.length}:${prefix}`}`;

/** MCP tool name for an operation: `noun_verb`, optionally behind a configured prefix. */
export function mcpToolName(op: string, prefix?: string): string | undefined {
  const key = mcpNameKey(op, prefix);
  if (mcpNames.has(key)) return mcpNames.get(key);
  let name: string | undefined;
  const parsed = parseOperationName(op);
  if (parsed !== undefined) {
    const base = `${parsed.noun}_${parsed.verb}`;
    if (validateMcpToolName(base).ok) {
      const converted = prefix === undefined ? base : `${prefix}_${base}`;
      name = converted.length <= 64 ? converted : undefined;
    }
  }
  if (mcpNames.size < MCP_NAME_LIMIT) mcpNames.set(key, name);
  return name;
}

/** The operation an MCP tool name projects, or undefined when it is not a projected name. */
export function operationFromMcpToolName(
  name: string,
  prefix?: string,
): string | undefined {
  const key = mcpNameKey(name, prefix);
  if (operationsFromMcpNames.has(key)) return operationsFromMcpNames.get(key);
  let base = name;
  let operation: string | undefined;
  if (prefix === undefined || name.startsWith(`${prefix}_`)) {
    if (prefix !== undefined) base = name.slice(prefix.length + 1);
    if (validateMcpToolName(base).ok) operation = base.replace("_", ".");
  }
  if (operationsFromMcpNames.size < MCP_NAME_LIMIT)
    operationsFromMcpNames.set(key, operation);
  return operation;
}

export function cliWords(
  op: string,
): readonly [string, ...string[]] | undefined {
  const [noun, verb, ...rest] = op.split(".");
  if (
    noun === undefined ||
    !validateNoun(noun).ok ||
    op.length > 43 ||
    (verb !== undefined && !validateOperationName(`${noun}.${verb}`).ok) ||
    rest.some((word) => !validateVerb(word).ok)
  )
    return undefined;
  return verb === undefined ? [noun] : [noun, verb, ...rest];
}

/** The CLI flag for an input property: `preRelease` maps to `pre-release`. */
export function flagName(property: string): string | undefined {
  if (!validatePropertyName(property).ok) return undefined;
  return property.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

const PARSER_FLAGS = ["text", "json", "dry-run", "help", "input"];

export function inputFlag(property: string): string | undefined {
  const flag = flagName(property);
  return flag === undefined || PARSER_FLAGS.includes(flag) ? undefined : flag;
}

/** The input property a CLI flag maps back to: `pre-release` maps to `preRelease`. */
export function propertyFromFlag(flag: string): string | undefined {
  const property = flag.replace(/-([a-z0-9])/g, (_m, c: string) =>
    c.toUpperCase(),
  );
  return flagName(property) === flag ? property : undefined;
}

/** `<blockId>.<noun>@<interface version>#<verb>`; renames never change it. */
export function permissionKey(
  blockId: string,
  noun: string,
  interfaceVersion: string,
  verb: string,
): string {
  return `${blockId}.${noun}@${interfaceVersion}#${verb}`;
}

/** `<blockId>:<noun>.<past-participle>@<major>`. */
export function eventType(
  blockId: string,
  noun: string,
  pastParticiple: string,
  major: number,
): string {
  return `${blockId}:${noun}.${pastParticiple}@${major}`;
}

export interface NounRules {
  /** Nouns of first-party blocks, reserved even when those blocks are not installed. */
  readonly firstPartyNouns: Iterable<string>;
}

/** Why a noun may not be declared by a block from this publisher, or undefined when it may. */
export function nounRefusal(
  noun: string,
  publisher: string,
  rules: NounRules,
): ForgeError | undefined {
  if (!validateNoun(noun).ok || !validatePublisher(publisher).ok) {
    return {
      code: "INPUT_INVALID",
      message: `the noun "${noun}" or the publisher "${publisher}" does not follow the naming grammar`,
      retry: "never",
    };
  }
  if (skipsNounRules(publisher)) return undefined;
  const reserved = new Set([
    ...CORE_NOUNS,
    ...SURFACE_NOUNS,
    ...rules.firstPartyNouns,
  ]);
  if (reserved.has(noun) || noun.startsWith("forge-")) {
    return {
      code: "NAME_RESERVED",
      message: `the noun "${noun}" is reserved`,
      retry: "never",
      repair: `pick another noun, or map it locally with rename: { ${noun}: <new-noun> }`,
    };
  }
  return undefined;
}

/**
 * Nouns that collide: the same noun twice, or one noun equal to another plus `-…`, so suggestions
 * and completion stay unambiguous. Install order never decides; both sides are reported.
 */
export function nounCollisions(nouns: readonly string[]): readonly string[][] {
  const collisions: string[][] = [];
  const sorted = [...nouns].sort();
  for (const [index, noun] of sorted.entries()) {
    for (const other of sorted.slice(index + 1)) {
      if (other === noun || other.startsWith(`${noun}-`)) {
        collisions.push([noun, other]);
      }
    }
  }
  return collisions;
}
